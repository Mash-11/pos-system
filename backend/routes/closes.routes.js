const express = require('express');
const router  = express.Router();
const db      = require('../config/db');
const { notify, escHtml, money } = require('../utils/notify');

// End-of-day close (cash up).
// A close covers every sale and refund not yet counted in an earlier close (for the
// very first close: since midnight). Each one is tagged with the close that counted
// it (Sales.close_id / Refunds.close_id), so nothing is counted twice or missed:
// going by clock time lost offline sales sent in after a close (they keep the time
// they were rung up) and sales in the same second as the close.
// Expected cash = opening float + cash sales - cash refunds. The cashier enters what is
// actually in the drawer and any difference is stored and sent to Telegram.

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

async function periodStart(conn) {
    const [[last]] = await conn.query('SELECT closed_at FROM Day_Closes ORDER BY closed_at DESC, close_id DESC LIMIT 1');
    if (last) return { start: last.closed_at, first: false };
    const [[row]] = await conn.query('SELECT CAST(CURDATE() AS DATETIME) AS start');
    return { start: row.start, first: true };
}

let _hasCloseTags = null;
async function hasCloseTags(conn) {
    if (_hasCloseTags) return true;
    const [rows] = await conn.query(
        `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'close_id' AND TABLE_NAME IN ('Sales', 'Refunds')`);
    _hasCloseTags = Number(rows[0].n) === 2;
    return _hasCloseTags;
}

// Row filters for "what this close covers". closeId given: the rows already tagged
// with that close. Otherwise: the rows still open (preview of the next close).
async function periodFilter(conn, start, first, closeId) {
    if (!(await hasCloseTags(conn))) {
        // Schema not upgraded yet: fall back to clock time.
        return { sale: ['s.date > ?', [start]], refund: ['created_at > ?', [start]] };
    }
    if (closeId) return { sale: ['s.close_id = ?', [closeId]], refund: ['close_id = ?', [closeId]] };
    if (first) {
        return { sale: ['s.close_id IS NULL AND s.date > ?', [start]], refund: ['close_id IS NULL AND created_at > ?', [start]] };
    }
    return { sale: ['s.close_id IS NULL', []], refund: ['close_id IS NULL', []] };
}

async function summarise(conn, openingFloat, closeId = null, period = null) {
    const { start, first } = period || await periodStart(conn);
    const f = await periodFilter(conn, start, first, closeId);
    const [sales] = await conn.query(
        `SELECT COALESCE(s.payment_method, 'unknown') AS method, COUNT(*) AS count, COALESCE(SUM(s.total_amount), 0) AS total
         FROM Sales s WHERE ${f.sale[0]} GROUP BY COALESCE(s.payment_method, 'unknown')`, f.sale[1]);
    const [refunds] = await conn.query(
        `SELECT COALESCE(method, 'unknown') AS method, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
         FROM Refunds WHERE ${f.refund[0]} GROUP BY COALESCE(method, 'unknown')`, f.refund[1]);
    const [cashiers] = await conn.query(
        `SELECT COALESCE(u.username, 'Website') AS username, COUNT(*) AS count, COALESCE(SUM(s.total_amount), 0) AS total
         FROM Sales s LEFT JOIN Users u ON u.user_id = s.user_id
         WHERE ${f.sale[0]} GROUP BY COALESCE(u.username, 'Website') ORDER BY total DESC`, f.sale[1]);
    const [[nowRow]] = await conn.query('SELECT NOW() AS now');

    const sale = m => sales.filter(r => r.method === m).reduce((t, r) => t + Number(r.total), 0);
    const ref  = m => refunds.filter(r => r.method === m).reduce((t, r) => t + Number(r.total), 0);
    const gross = sales.reduce((t, r) => t + Number(r.total), 0);
    const refundsTotal = refunds.reduce((t, r) => t + Number(r.total), 0);
    const cashSales = sale('cash');
    const cashRefunds = ref('cash');
    const float = round2(Math.max(0, Number(openingFloat) || 0));

    return {
        period_start: start,
        period_end: nowRow.now,
        first_close: first,
        sales_count: sales.reduce((t, r) => t + Number(r.count), 0),
        refunds_count: refunds.reduce((t, r) => t + Number(r.count), 0),
        gross_total: round2(gross),
        refunds_total: round2(refundsTotal),
        net_total: round2(gross - refundsTotal),
        opening_float: float,
        cash_sales: round2(cashSales),
        cash_refunds: round2(cashRefunds),
        expected_cash: round2(float + cashSales - cashRefunds),
        card_total: round2(sale('card') - ref('card')),
        mobile_total: round2(sale('mobile') - ref('mobile')),
        web_total: round2(sale('web_paystack') - ref('web_paystack')),
        by_method: sales.map(r => ({ method: r.method, count: Number(r.count), total: round2(r.total) })),
        cashiers: cashiers.map(r => ({ username: r.username, count: Number(r.count), total: round2(r.total) }))
    };
}

// GET /api/closes/current?opening_float=200 — what the drawer should hold right now
router.get('/current', async (req, res) => {
    try {
        res.json(await summarise(db, req.query.opening_float));
    } catch (err) {
        console.error('closes/current:', err.message);
        res.status(500).json({ message: 'Could not work out the day close.' });
    }
});

// POST /api/closes { opening_float, counted_cash, notes }
router.post('/', async (req, res) => {
    const counted = Number(req.body.counted_cash);
    if (!Number.isFinite(counted) || counted < 0) {
        return res.status(400).json({ message: 'Enter the cash counted in the drawer.' });
    }
    const notes = String(req.body.notes || '').trim().slice(0, 1000) || null;
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        // Serialise closes so two devices cannot close the same period twice.
        await conn.query('SELECT close_id FROM Day_Closes ORDER BY close_id DESC LIMIT 1 FOR UPDATE');
        const { start, first } = await periodStart(conn);
        const [[nowRow]] = await conn.query('SELECT NOW() AS now');
        // Create the close first, then claim the open sales and refunds for it.
        // A row can only be claimed once, so two devices closing at the same
        // moment can never count the same sale twice.
        const [r] = await conn.query(
            `INSERT INTO Day_Closes (user_id, period_start, closed_at, counted_cash, notes) VALUES (?, ?, ?, ?, ?)`,
            [req.user.user_id, start, nowRow.now, round2(counted), notes]
        );
        const closeId = r.insertId;
        let tagged = null;
        if (await hasCloseTags(conn)) {
            tagged = closeId;
            if (first) {
                // First ever close covers today only; older sales are marked as before closes began.
                await conn.query('UPDATE Sales SET close_id = 0 WHERE close_id IS NULL AND date <= ?', [start]);
                await conn.query('UPDATE Refunds SET close_id = 0 WHERE close_id IS NULL AND created_at <= ?', [start]);
            }
            await conn.query('UPDATE Sales SET close_id = ? WHERE close_id IS NULL', [closeId]);
            await conn.query('UPDATE Refunds SET close_id = ? WHERE close_id IS NULL', [closeId]);
        }
        const s = await summarise(conn, req.body.opening_float, tagged, { start, first });
        s.period_start = start;
        s.period_end = nowRow.now;
        const difference = round2(counted - s.expected_cash);
        await conn.query(
            `UPDATE Day_Closes SET opening_float = ?, cash_sales = ?, cash_refunds = ?, expected_cash = ?, difference = ?,
                card_total = ?, mobile_total = ?, web_total = ?, gross_total = ?, refunds_total = ?, sales_count = ?
             WHERE close_id = ?`,
            [s.opening_float, s.cash_sales, s.cash_refunds, s.expected_cash, difference,
             s.card_total, s.mobile_total, s.web_total, s.gross_total, s.refunds_total, s.sales_count, closeId]
        );
        await conn.commit();

        const verdict = Math.abs(difference) < 0.01 ? 'Drawer balanced'
            : difference < 0 ? `SHORT by ${money(-difference)}` : `OVER by ${money(difference)}`;
        await notify(
            `<b>Day closed</b> by ${escHtml(req.user.username || 'staff')}\n` +
            `Sales: ${s.sales_count} · ${money(s.gross_total)}` + (s.refunds_total ? ` · refunds ${money(s.refunds_total)}` : '') + '\n' +
            `Cash expected ${money(s.expected_cash)}, counted ${money(counted)}\n<b>${verdict}</b>\n` +
            `Card ${money(s.card_total)} · Mobile money ${money(s.mobile_total)} · Website ${money(s.web_total)}` +
            (notes ? `\nNote: ${escHtml(notes)}` : '')
        );

        res.json({ close_id: r.insertId, ...s, counted_cash: round2(counted), difference, verdict });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error('closes POST:', err);
        res.status(500).json({ message: 'Could not save the day close.' });
    } finally {
        conn.release();
    }
});

// GET /api/closes?limit=60 — close history (managers and admins)
router.get('/', async (req, res) => {
    if (!['admin', 'manager'].includes(req.user.role)) {
        return res.status(403).json({ message: 'Only a manager or admin can see past closes.' });
    }
    try {
        const limit = Math.min(365, Math.max(1, parseInt(req.query.limit, 10) || 60));
        const [rows] = await db.query(
            `SELECT d.*, u.username FROM Day_Closes d LEFT JOIN Users u ON u.user_id = d.user_id
             ORDER BY d.closed_at DESC, d.close_id DESC LIMIT ?`, [limit]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
