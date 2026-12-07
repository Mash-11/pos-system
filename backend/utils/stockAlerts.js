const db = require('../config/db');
const { notify, escHtml, isConfigured } = require('./notify');

// Low-stock alerts and reorder suggestions.
// A product alerts once when it drops to its threshold (or runs out), then stays
// quiet until it is restocked above the threshold. Suggestions use the last
// 30 days of sales, so they follow how fast each item actually sells.

const DEFAULT_THRESHOLD = () => Math.max(0, parseInt(process.env.LOW_STOCK_THRESHOLD, 10) || 5);
const LOOKBACK_DAYS = 30;

function suggestion(p, coverDays) {
    const threshold = p.low_stock_threshold === null || p.low_stock_threshold === undefined
        ? DEFAULT_THRESHOLD() : Number(p.low_stock_threshold);
    const sold = Number(p.sold_30d) || 0;
    const avgDaily = sold / LOOKBACK_DAYS;
    const qty = Number(p.quantity) || 0;
    const daysLeft = avgDaily > 0 ? qty / avgDaily : null;
    // Enough for the cover period plus the safety threshold, minus what is on the shelf.
    const target = Math.ceil(avgDaily * coverDays + threshold);
    const suggested = Math.max(0, target - qty);
    let status = 'ok';
    if (qty <= 0) status = 'out';
    else if (qty <= threshold) status = 'low';
    else if (daysLeft !== null && daysLeft < coverDays) status = 'soon';
    return {
        product_id: p.product_id,
        product_name: p.product_name,
        category: p.category,
        quantity: qty,
        threshold,
        price: Number(p.price) || 0,
        sold_30d: sold,
        avg_daily: Math.round(avgDaily * 100) / 100,
        days_left: daysLeft === null ? null : Math.round(daysLeft * 10) / 10,
        suggested_order: status === 'ok' ? 0 : Math.max(suggested, status === 'out' || status === 'low' ? threshold + 1 - qty : 0),
        status
    };
}

async function loadProducts(conn, productIds) {
    const where = productIds ? 'WHERE p.product_id IN (?)' : '';
    const [rows] = await conn.query(
        `SELECT p.product_id, p.product_name, p.category, p.price, p.quantity, p.low_stock_threshold,
                p.low_alert_sent_at, COALESCE(s.sold, 0) AS sold_30d
         FROM Products p
         LEFT JOIN (
             SELECT si.product_id, SUM(si.quantity) AS sold
             FROM Sales_Items si JOIN Sales sa ON sa.sale_id = si.sale_id
             WHERE sa.date >= NOW() - INTERVAL ${LOOKBACK_DAYS} DAY
             GROUP BY si.product_id
         ) s ON s.product_id = p.product_id
         ${where}
         ORDER BY p.product_name`,
        productIds ? [productIds] : []
    );
    return rows;
}

async function reorderList(coverDays = 14) {
    const rows = await loadProducts(db, null);
    return rows.map(r => suggestion(r, coverDays));
}

// Call after any stock change (sale, website order, adjustment, edit, refund).
// Awaited by callers, but never throws.
async function checkLowStock(productIds) {
    try {
        // Without Telegram set up there is nobody to tell, so do not mark anything as alerted.
        if (!isConfigured()) return;
        const ids = Array.from(new Set((productIds || []).map(Number).filter(Boolean)));
        if (!ids.length) return;
        const rows = await loadProducts(db, ids);
        const toAlert = [];
        const toReset = [];
        for (const r of rows) {
            const s = suggestion(r, 14);
            if (s.quantity <= s.threshold) {
                if (!r.low_alert_sent_at) toAlert.push(s);
            } else if (r.low_alert_sent_at) {
                toReset.push(r.product_id);
            }
        }
        if (toReset.length) {
            await db.query('UPDATE Products SET low_alert_sent_at = NULL WHERE product_id IN (?)', [toReset]);
        }
        if (!toAlert.length) return;
        // Mark first so two simultaneous sales do not both alert.
        const [result] = await db.query(
            'UPDATE Products SET low_alert_sent_at = NOW() WHERE product_id IN (?) AND low_alert_sent_at IS NULL',
            [toAlert.map(s => s.product_id)]
        );
        if (!result.affectedRows) return;
        const lines = toAlert.map(s => {
            const state = s.quantity <= 0 ? 'OUT OF STOCK' : `${s.quantity} left`;
            const pace = s.avg_daily > 0 ? `, sells about ${s.avg_daily}/day` : '';
            return `• <b>${escHtml(s.product_name)}</b>: ${state}${pace}. Suggested reorder: <b>${s.suggested_order}</b>`;
        });
        await notify(`<b>Low stock alert</b>\n${lines.join('\n')}\n\nFull list: POS → Inventory → Reorder suggestions`);
    } catch (err) {
        console.error('[STOCK ALERT]', err.message);
    }
}

module.exports = { checkLowStock, reorderList };
