const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

function csvEscape(value) {
    if (value === null || value === undefined) return '';
    let text = String(value);

    if (/^[=+\-@]/.test(text)) {
        text = `'${text}`;
    }

    if (/^\d{10,}$/.test(text)) {
        text = `="${text}"`;
    }

    return /[",\r\n]/.test(text)
        ? `"${text.replace(/"/g, '""')}"`
        : text;
}

function addSection(lines, title, headers, rows, mapper) {
    lines.push('');
    lines.push(title);
    lines.push(headers.map(csvEscape).join(','));

    if (!rows || rows.length === 0) {
        lines.push(headers.map((header, index) => index === 0 ? 'No data' : '').map(csvEscape).join(','));
        return;
    }

    rows.forEach((row, index) => {
        lines.push(mapper(row, index).map(csvEscape).join(','));
    });
}

async function safeQuery(sql, params = []) {
    try {
        const [rows] = await db.query(sql, params);
        return { rows, error: null };
    } catch (err) {
        console.error('[REPORT EXPORT SECTION ERROR]', err.message);
        return { rows: [], error: err.message };
    }
}

function dateStamp() {
    return new Date().toISOString().slice(0, 10);
}

const MAX_EXPORT_DAYS = 90;
const MAX_EXPORT_ROWS = 5000;

// GET /api/reports/site-stats — lightweight endpoint for the website's stat counters.
// Returns total products sold (all-time), total unique customers, and total categories
// in a single response with CDN caching. This replaces the old N+1 approach where the
// website fetched every sale and then each sale's detail individually.
router.get('/site-stats', async (req, res) => {
    try {
        // Aggressive CDN cache: serve stale for up to 10 minutes — stat counters
        // don't need to be real-time and this is the most frequently hit endpoint.
        res.set('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=1200');

        const [[totals]] = await db.query(
            `SELECT
                COALESCE(SUM(si.quantity), 0) AS products_sold,
                COUNT(DISTINCT s.sale_id)     AS total_sales
             FROM Sales s
             JOIN Sales_Items si ON si.sale_id = s.sale_id`
        );

        const [[catCount]] = await db.query(
            `SELECT COUNT(DISTINCT COALESCE(category, 'Uncategorised')) AS categories
             FROM Products
             WHERE product_name NOT LIKE '[ARCHIVED]%'`
        );

        res.json({
            products: Number(totals.products_sold) || 0,
            customers: Number(totals.total_sales) || 0,
            categories: Number(catCount.categories) || 0
        });
    } catch (err) {
        console.error('[REPORTS site-stats]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/reorder?cover=14 — what to reorder, based on the last 30 days of sales
router.get('/reorder', async (req, res) => {
    try {
        const cover = Math.min(90, Math.max(1, parseInt(req.query.cover, 10) || 14));
        const list = await require('../utils/stockAlerts').reorderList(cover);
        const rank = { out: 0, low: 1, soon: 2, ok: 3 };
        res.json({
            cover_days: cover,
            items: list
                .filter(i => !/^\[ARCHIVED\]/.test(i.product_name || ''))
                .sort((a, b) => rank[a.status] - rank[b.status] || (a.days_left ?? 1e9) - (b.days_left ?? 1e9))
        });
    } catch (err) {
        console.error('[REPORTS reorder]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/overview — everything the dashboard tiles need, in one call.
router.get('/overview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const threshold = Number(process.env.LOW_STOCK_THRESHOLD || 5);
        const [[today]] = await db.query(
            `SELECT COALESCE(SUM(total_amount),0) revenue, COUNT(*) sales,
                    COALESCE(SUM(website_order_id IS NOT NULL),0) web_orders
             FROM Sales WHERE date >= CURDATE()`
        );
        const [[stock]] = await db.query(
            `SELECT COALESCE(SUM(quantity <= 0),0) out_of_stock, COALESCE(SUM(quantity > 0 AND quantity <= ?),0) low_stock
             FROM Products WHERE product_name NOT LIKE '[ARCHIVED]%'`, [threshold]
        );
        const [[customers]] = await db.query('SELECT COUNT(*) total FROM Customers');
        const refundsToday = await safeQuery('SELECT COALESCE(SUM(amount),0) total FROM Refunds WHERE created_at >= CURDATE()');
        const review = await safeQuery("SELECT COUNT(*) n FROM Web_Orders WHERE status = 'Needs Review'");
        res.json({
            today_revenue: Math.round(((Number(today.revenue) || 0) - (Number(refundsToday.rows[0]?.total) || 0)) * 100) / 100,
            today_refunds: Number(refundsToday.rows[0]?.total) || 0,
            today_sales: Number(today.sales) || 0,
            today_web_orders: Number(today.web_orders) || 0,
            low_stock: Number(stock.low_stock) || 0,
            out_of_stock: Number(stock.out_of_stock) || 0,
            customers: Number(customers.total) || 0,
            web_orders_needing_review: Number(review.rows[0]?.n) || 0
        });
    } catch (err) {
        console.error('[REPORTS overview]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/summary
router.get('/summary', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [[summary]] = await db.query(
            `SELECT
                COALESCE(SUM(total_amount), 0)   AS total_revenue,
                COUNT(*)                          AS total_sales,
                COALESCE(AVG(total_amount), 0)   AS avg_sale
             FROM Sales
             WHERE date >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
            [days]
        );
        const [[items]] = await db.query(
            `SELECT COALESCE(SUM(si.quantity), 0) AS items_sold
             FROM Sales_Items si
             JOIN Sales s ON si.sale_id = s.sale_id
             WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
            [days]
        );
        res.json({ ...summary, ...items });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/daily
// One row per day for the last N days (days with no sales are 0), oldest first.
// GROUP BY lists every selected expression so it also runs under MySQL's
// ONLY_FULL_GROUP_BY mode (the default on MySQL 8 / Aiven).
router.get('/daily', async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 366);
    try {
        const [rows] = await db.query(
            `SELECT DATE_FORMAT(date, '%Y-%m-%d') AS d,
                    COALESCE(SUM(total_amount), 0) AS revenue,
                    COUNT(*) AS sales
             FROM Sales
             WHERE date >= CURDATE() - INTERVAL ? DAY
             GROUP BY DATE_FORMAT(date, '%Y-%m-%d')
             ORDER BY d ASC`,
            [days - 1]
        );
        const refunds = await safeQuery(
            `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS d, COALESCE(SUM(amount), 0) AS total
             FROM Refunds WHERE created_at >= CURDATE() - INTERVAL ? DAY
             GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d')`, [days - 1]);
        const refundsByDay = new Map(refunds.rows.map(r => [r.d, Number(r.total)]));
        const byDay = new Map(rows.map(r => [r.d, r]));
        const out = [];
        const today = new Date();
        for (let i = days - 1; i >= 0; i--) {
            const dt = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
            const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
            const r = byDay.get(key);
            out.push({
                date: key,
                day: dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' }),
                revenue: Math.round(((r ? Number(r.revenue) : 0) - (refundsByDay.get(key) || 0)) * 100) / 100,
                sales: r ? Number(r.sales) : 0
            });
        }
        res.json(out);
    } catch (err) {
        console.error('reports/daily:', err.message);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/top-products
router.get('/top-products', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                p.product_name,
                SUM(si.quantity)              AS total_qty,
                SUM(si.quantity * si.price)   AS total_revenue
             FROM Sales_Items si
             JOIN Products p ON si.product_id = p.product_id
             JOIN Sales s    ON si.sale_id    = s.sale_id
             WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY si.product_id, p.product_name
             ORDER BY total_qty DESC
             LIMIT 10`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/payments
router.get('/payments', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                payment_method AS method,
                COUNT(*)        AS count
             FROM Sales
             WHERE date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY payment_method`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/cashiers
router.get('/cashiers', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                u.username,
                COUNT(s.sale_id)              AS total_transactions,
                COALESCE(SUM(s.total_amount), 0) AS total_revenue,
                COALESCE(AVG(s.total_amount), 0) AS avg_sale
             FROM Sales s
             JOIN Users u ON s.user_id = u.user_id
             WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY s.user_id, u.username
             ORDER BY total_revenue DESC`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/categories
router.get('/categories', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                COALESCE(p.category, 'Uncategorised') AS category,
                SUM(si.quantity)                       AS total_qty,
                SUM(si.quantity * si.price)            AS total_revenue
             FROM Sales_Items si
             JOIN Products p ON si.product_id = p.product_id
             JOIN Sales s    ON si.sale_id    = s.sale_id
             WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY p.category
             ORDER BY total_revenue DESC`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/peak-hours
router.get('/peak-hours', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                HOUR(date)              AS hour,
                COUNT(*)                AS total_sales,
                COALESCE(SUM(total_amount), 0) AS revenue
             FROM Sales
             WHERE date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY HOUR(date)
             ORDER BY hour ASC`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/reports/payments-revenue - payment method breakdown with revenue
router.get('/payments-revenue', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                payment_method            AS method,
                COUNT(*)                  AS count,
                COALESCE(SUM(total_amount), 0) AS revenue
             FROM Sales
             WHERE date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY payment_method
             ORDER BY revenue DESC`,
            [days]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// ── Detailed report ────────────────────────────────────────────────────────
// GET /api/reports/detailed?from=YYYY-MM-DD&to=YYYY-MM-DD
// One request returns every section the Reports page shows and exports,
// plus the same figures for the previous period of equal length so the
// page can show growth. Replaces ~10 separate requests from the page.

const MAX_DETAIL_DAYS = 366;
const DAY_MS = 86400000;

function parseDay(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
}

function ymd(date) {
    return date.toISOString().slice(0, 10);
}

function resolveRange(query) {
    const today = parseDay(new Date().toISOString().slice(0, 10));
    let to = parseDay(query.to) || today;
    let from = parseDay(query.from);
    if (!from) {
        const days = Math.min(MAX_DETAIL_DAYS, Math.max(1, parseInt(query.days, 10) || 30));
        from = new Date(to.getTime() - (days - 1) * DAY_MS);
    }
    if (from > to) [from, to] = [to, from];
    if ((to - from) / DAY_MS + 1 > MAX_DETAIL_DAYS) from = new Date(to.getTime() - (MAX_DETAIL_DAYS - 1) * DAY_MS);
    const days = Math.round((to - from) / DAY_MS) + 1;
    const prevTo = new Date(from.getTime() - DAY_MS);
    const prevFrom = new Date(prevTo.getTime() - (days - 1) * DAY_MS);
    return {
        from: ymd(from), to: ymd(to), days,
        start: `${ymd(from)} 00:00:00`, end: `${ymd(to)} 23:59:59`,
        prevFrom: ymd(prevFrom), prevTo: ymd(prevTo),
        prevStart: `${ymd(prevFrom)} 00:00:00`, prevEnd: `${ymd(prevTo)} 23:59:59`
    };
}

const num = v => Number(v) || 0;
const money = v => Math.round(num(v) * 100) / 100;

router.get('/detailed', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const r = resolveRange(req.query);
    const W = 's.date BETWEEN ? AND ?';
    const P = [r.start, r.end];

    try {
        const [
            summary, prevSummary, itemsSold, prevItems, daily, hourly, weekday,
            products, categories, payments, cashiers, channels, topCustomers,
            customerMix, inventory, slowMovers, movements, webOrders, transactions
        ] = await Promise.all([
            safeQuery(`SELECT COALESCE(SUM(s.total_amount),0) revenue, COUNT(*) transactions,
                        COALESCE(AVG(s.total_amount),0) avg_sale, COALESCE(MAX(s.total_amount),0) largest,
                        COALESCE(MIN(s.total_amount),0) smallest,
                        COALESCE(SUM(s.discount_amount),0) discounts,
                        COUNT(DISTINCT s.customer_id) customers,
                        COALESCE(SUM(CASE WHEN s.website_order_id IS NOT NULL THEN s.total_amount END),0) web_revenue,
                        COALESCE(SUM(s.website_order_id IS NOT NULL),0) web_orders
                       FROM Sales s WHERE ${W}`, P),
            safeQuery(`SELECT COALESCE(SUM(s.total_amount),0) revenue, COUNT(*) transactions,
                        COALESCE(AVG(s.total_amount),0) avg_sale, COUNT(DISTINCT s.customer_id) customers,
                        COALESCE(SUM(s.discount_amount),0) discounts
                       FROM Sales s WHERE ${W}`, [r.prevStart, r.prevEnd]),
            safeQuery(`SELECT COALESCE(SUM(si.quantity),0) items FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id WHERE ${W}`, P),
            safeQuery(`SELECT COALESCE(SUM(si.quantity),0) items FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id WHERE ${W}`, [r.prevStart, r.prevEnd]),
            safeQuery(`SELECT DATE_FORMAT(s.date,'%Y-%m-%d') day, COUNT(*) transactions,
                        COALESCE(SUM(s.total_amount),0) revenue,
                        COALESCE(SUM(CASE WHEN s.website_order_id IS NOT NULL THEN s.total_amount END),0) web_revenue,
                        COALESCE(SUM(s.discount_amount),0) discounts
                       FROM Sales s WHERE ${W} GROUP BY DATE(s.date), DATE_FORMAT(s.date,'%Y-%m-%d') ORDER BY day`, P),
            safeQuery(`SELECT HOUR(s.date) hour, COUNT(*) transactions, COALESCE(SUM(s.total_amount),0) revenue
                       FROM Sales s WHERE ${W} GROUP BY HOUR(s.date) ORDER BY hour`, P),
            safeQuery(`SELECT DAYOFWEEK(s.date) weekday, COUNT(*) transactions, COALESCE(SUM(s.total_amount),0) revenue
                       FROM Sales s WHERE ${W} GROUP BY DAYOFWEEK(s.date) ORDER BY weekday`, P),
            safeQuery(`SELECT p.product_id, p.product_name, COALESCE(p.category,'Uncategorised') category,
                        SUM(si.quantity) units, COALESCE(SUM(si.quantity*si.price),0) revenue,
                        COALESCE(AVG(si.price),0) avg_price, COUNT(DISTINCT si.sale_id) transactions,
                        MAX(p.quantity) stock_left
                       FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id
                       JOIN Products p ON p.product_id = si.product_id
                       WHERE ${W} GROUP BY p.product_id, p.product_name, p.category
                       ORDER BY revenue DESC LIMIT 500`, P),
            safeQuery(`SELECT COALESCE(p.category,'Uncategorised') category, SUM(si.quantity) units,
                        COALESCE(SUM(si.quantity*si.price),0) revenue, COUNT(DISTINCT si.sale_id) transactions
                       FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id
                       JOIN Products p ON p.product_id = si.product_id
                       WHERE ${W} GROUP BY COALESCE(p.category,'Uncategorised') ORDER BY revenue DESC`, P),
            safeQuery(`SELECT COALESCE(s.payment_method,'unknown') method, COUNT(*) transactions,
                        COALESCE(SUM(s.total_amount),0) revenue
                       FROM Sales s WHERE ${W} GROUP BY COALESCE(s.payment_method,'unknown') ORDER BY revenue DESC`, P),
            safeQuery(`SELECT COALESCE(u.username, CASE WHEN s.website_order_id IS NOT NULL THEN 'Website' ELSE 'Unknown' END) cashier,
                        COUNT(*) transactions, COALESCE(SUM(s.total_amount),0) revenue,
                        COALESCE(AVG(s.total_amount),0) avg_sale, COALESCE(SUM(s.discount_amount),0) discounts
                       FROM Sales s LEFT JOIN Users u ON u.user_id = s.user_id
                       WHERE ${W} GROUP BY 1 ORDER BY revenue DESC`, P),
            safeQuery(`SELECT CASE WHEN s.website_order_id IS NOT NULL THEN 'Website' ELSE 'In-store' END channel,
                        COUNT(*) orders, COALESCE(SUM(s.total_amount),0) revenue, COALESCE(AVG(s.total_amount),0) avg_sale
                       FROM Sales s WHERE ${W} GROUP BY 1 ORDER BY revenue DESC`, P),
            safeQuery(`SELECT c.customer_id, c.name, COALESCE(c.phone,'') phone, COALESCE(c.email,'') email,
                        COUNT(*) orders, COALESCE(SUM(s.total_amount),0) spent,
                        DATE_FORMAT(MAX(s.date),'%Y-%m-%d %H:%i') last_purchase, COALESCE(c.loyalty_points,0) points
                       FROM Sales s JOIN Customers c ON c.customer_id = s.customer_id
                       WHERE ${W} GROUP BY c.customer_id, c.name, c.phone, c.email, c.loyalty_points
                       ORDER BY spent DESC LIMIT 50`, P),
            safeQuery(`SELECT
                        SUM(first_purchase >= ?) new_customers,
                        SUM(first_purchase < ?)  returning_customers
                       FROM (SELECT s.customer_id, (SELECT MIN(s2.date) FROM Sales s2 WHERE s2.customer_id = s.customer_id) first_purchase
                             FROM Sales s WHERE ${W} AND s.customer_id IS NOT NULL GROUP BY s.customer_id) x`,
                      [r.start, r.start, ...P]),
            safeQuery(`SELECT p.product_id, p.product_name, COALESCE(p.category,'Uncategorised') category, p.price, p.quantity,
                        (p.price*p.quantity) stock_value, COALESCE(sold.units,0) units_sold
                       FROM Products p
                       LEFT JOIN (SELECT si.product_id, SUM(si.quantity) units FROM Sales_Items si
                                  JOIN Sales s ON s.sale_id = si.sale_id WHERE ${W} GROUP BY si.product_id) sold
                              ON sold.product_id = p.product_id
                       WHERE p.product_name NOT LIKE '[ARCHIVED]%'
                       ORDER BY p.quantity ASC, p.product_name ASC`, P),
            safeQuery(`SELECT p.product_id, p.product_name, COALESCE(p.category,'Uncategorised') category, p.quantity, p.price,
                        DATE_FORMAT((SELECT MAX(s.date) FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id WHERE si.product_id = p.product_id),'%Y-%m-%d') last_sold
                       FROM Products p
                       WHERE p.quantity > 0 AND p.product_name NOT LIKE '[ARCHIVED]%'
                         AND NOT EXISTS (SELECT 1 FROM Sales_Items si JOIN Sales s ON s.sale_id = si.sale_id
                                         WHERE si.product_id = p.product_id AND ${W})
                       ORDER BY p.quantity * p.price DESC LIMIT 200`, P),
            safeQuery(`SELECT DATE_FORMAT(i.date,'%Y-%m-%d %H:%i') date, COALESCE(p.product_name,'Deleted product') product_name,
                        i.adjustment, COALESCE(i.reason,'') reason
                       FROM Inventory i LEFT JOIN Products p ON p.product_id = i.product_id
                       WHERE i.date BETWEEN ? AND ? ORDER BY i.date DESC LIMIT 1000`, P),
            safeQuery(`SELECT wo.website_order_id, DATE_FORMAT(wo.created_at,'%Y-%m-%d %H:%i') created_at, wo.customer_name,
                        COALESCE(wo.customer_phone,'') customer_phone, COALESCE(wo.customer_email,'') customer_email,
                        wo.status, wo.total_amount, COALESCE(wo.payment_ref,'') payment_ref, COALESCE(wo.sync_notes,'') sync_notes
                       FROM Web_Orders wo WHERE wo.created_at BETWEEN ? AND ? ORDER BY wo.created_at DESC LIMIT 1000`, P),
            safeQuery(`SELECT s.sale_id, DATE_FORMAT(s.date,'%Y-%m-%d %H:%i') date,
                        COALESCE(u.username, CASE WHEN s.website_order_id IS NOT NULL THEN 'Website' ELSE '' END) cashier,
                        COALESCE(c.name,'') customer, COALESCE(s.payment_method,'') method,
                        CASE WHEN s.website_order_id IS NOT NULL THEN 'Website' ELSE 'In-store' END channel,
                        COALESCE(s.discount_amount,0) discount, s.total_amount total,
                        (SELECT COALESCE(SUM(si.quantity),0) FROM Sales_Items si WHERE si.sale_id = s.sale_id) items
                       FROM Sales s LEFT JOIN Users u ON u.user_id = s.user_id
                       LEFT JOIN Customers c ON c.customer_id = s.customer_id
                       WHERE ${W} ORDER BY s.date DESC LIMIT 2000`, P)
        ]);

        // The discount column may not exist on very old databases; retry without it.
        let sum = summary.rows[0];
        if (!sum) {
            const fallback = await safeQuery(`SELECT COALESCE(SUM(s.total_amount),0) revenue, COUNT(*) transactions,
                COALESCE(AVG(s.total_amount),0) avg_sale, COALESCE(MAX(s.total_amount),0) largest,
                COALESCE(MIN(s.total_amount),0) smallest, 0 discounts, COUNT(DISTINCT s.customer_id) customers,
                COALESCE(SUM(CASE WHEN s.website_order_id IS NOT NULL THEN s.total_amount END),0) web_revenue,
                COALESCE(SUM(s.website_order_id IS NOT NULL),0) web_orders FROM Sales s WHERE ${W}`, P);
            sum = fallback.rows[0] || {};
        }
        const prev = prevSummary.rows[0] || {};
        const totalRevenue = num(sum.revenue);
        const lowThreshold = Number(process.env.LOW_STOCK_THRESHOLD || 5);

        const inventoryRows = inventory.rows.map(row => {
            const perDay = num(row.units_sold) / r.days;
            return {
                product_id: row.product_id,
                product_name: row.product_name,
                category: row.category,
                price: money(row.price),
                quantity: num(row.quantity),
                stock_value: money(row.stock_value),
                units_sold: num(row.units_sold),
                daily_velocity: Math.round(perDay * 100) / 100,
                days_cover: perDay > 0 ? Math.floor(num(row.quantity) / perDay) : null,
                status: num(row.quantity) <= 0 ? 'Out of stock' : num(row.quantity) <= lowThreshold ? 'Low stock' : 'In stock'
            };
        });

        const pct = (part, whole) => (whole ? Math.round(part / whole * 1000) / 10 : 0);
        const growth = (now, before) => (num(before) ? Math.round((num(now) - num(before)) / num(before) * 1000) / 10 : null);

        const mix = customerMix.rows[0] || {};
        const refundRows = await safeQuery(
            `SELECT COUNT(*) n, COALESCE(SUM(amount),0) total, COALESCE(SUM(type = 'void'),0) voids
             FROM Refunds WHERE created_at BETWEEN ? AND ?`, P);
        const refundSum = refundRows.rows[0] || {};
        const response = {
            generated_at: new Date().toISOString(),
            range: { from: r.from, to: r.to, days: r.days, previous_from: r.prevFrom, previous_to: r.prevTo },
            summary: {
                revenue: money(sum.revenue),
                transactions: num(sum.transactions),
                avg_sale: money(sum.avg_sale),
                items_sold: num(itemsSold.rows[0]?.items),
                largest_sale: money(sum.largest),
                smallest_sale: money(sum.smallest),
                discounts: money(sum.discounts),
                customers: num(sum.customers),
                new_customers: num(mix.new_customers),
                returning_customers: num(mix.returning_customers),
                website_revenue: money(sum.web_revenue),
                website_orders: num(sum.web_orders),
                instore_revenue: money(totalRevenue - num(sum.web_revenue)),
                instore_orders: num(sum.transactions) - num(sum.web_orders),
                avg_daily_revenue: money(totalRevenue / r.days),
                stock_value: money(inventoryRows.reduce((a, row) => a + row.stock_value, 0)),
                low_stock_count: inventoryRows.filter(row => row.status === 'Low stock').length,
                out_of_stock_count: inventoryRows.filter(row => row.status === 'Out of stock').length,
                refunds: money(refundSum.total),
                refunds_count: num(refundSum.n),
                voids_count: num(refundSum.voids),
                net_revenue: money(num(sum.revenue) - num(refundSum.total))
            },
            previous: {
                revenue: money(prev.revenue),
                transactions: num(prev.transactions),
                avg_sale: money(prev.avg_sale),
                items_sold: num(prevItems.rows[0]?.items),
                customers: num(prev.customers)
            },
            growth: {
                revenue: growth(sum.revenue, prev.revenue),
                transactions: growth(sum.transactions, prev.transactions),
                avg_sale: growth(sum.avg_sale, prev.avg_sale),
                items_sold: growth(itemsSold.rows[0]?.items, prevItems.rows[0]?.items),
                customers: growth(sum.customers, prev.customers)
            },
            daily: daily.rows.map(d => ({ date: d.day, transactions: num(d.transactions), revenue: money(d.revenue), website_revenue: money(d.web_revenue), instore_revenue: money(num(d.revenue) - num(d.web_revenue)), discounts: money(d.discounts) })),
            hourly: hourly.rows.map(h => ({ hour: num(h.hour), transactions: num(h.transactions), revenue: money(h.revenue) })),
            weekday: weekday.rows.map(w => ({ weekday: num(w.weekday), transactions: num(w.transactions), revenue: money(w.revenue) })),
            products: products.rows.map(p => {
                const perDay = num(p.units) / r.days;
                return {
                    product_id: p.product_id, product_name: p.product_name, category: p.category,
                    units: num(p.units), revenue: money(p.revenue), avg_price: money(p.avg_price),
                    transactions: num(p.transactions), share: pct(num(p.revenue), totalRevenue),
                    stock_left: num(p.stock_left), days_cover: perDay > 0 ? Math.floor(num(p.stock_left) / perDay) : null
                };
            }),
            categories: categories.rows.map(c => ({ category: c.category, units: num(c.units), revenue: money(c.revenue), transactions: num(c.transactions), share: pct(num(c.revenue), totalRevenue) })),
            payments: payments.rows.map(p => ({ method: p.method, transactions: num(p.transactions), revenue: money(p.revenue), share: pct(num(p.revenue), totalRevenue) })),
            cashiers: cashiers.rows.map(c => ({ cashier: c.cashier, transactions: num(c.transactions), revenue: money(c.revenue), avg_sale: money(c.avg_sale), discounts: money(c.discounts), share: pct(num(c.revenue), totalRevenue) })),
            channels: channels.rows.map(c => ({ channel: c.channel, orders: num(c.orders), revenue: money(c.revenue), avg_sale: money(c.avg_sale), share: pct(num(c.revenue), totalRevenue) })),
            top_customers: topCustomers.rows.map(c => ({ name: c.name, phone: c.phone, email: c.email, orders: num(c.orders), spent: money(c.spent), last_purchase: c.last_purchase, points: num(c.points) })),
            inventory: inventoryRows,
            slow_movers: slowMovers.rows.map(p => ({ product_name: p.product_name, category: p.category, quantity: num(p.quantity), stock_value: money(num(p.quantity) * num(p.price)), last_sold: p.last_sold || 'Never' })),
            stock_movements: movements.rows.map(m => ({ date: m.date, product_name: m.product_name, adjustment: num(m.adjustment), reason: m.reason })),
            web_orders: webOrders.rows.map(w => ({ ...w, total_amount: money(w.total_amount) })),
            transactions: transactions.rows.map(t => ({ ...t, discount: money(t.discount), total: money(t.total), items: num(t.items) })),
            warnings: [summary, daily, products, categories, payments, cashiers, channels, topCustomers, customerMix, inventory, slowMovers, movements, webOrders, transactions]
                .map(x => x.error).filter(Boolean)
        };

        res.json(response);
    } catch (err) {
        console.error('[REPORTS detailed]', err);
        res.status(500).json({ message: 'Could not build the report.' });
    }
});

// GET /api/reports/export - detailed multi-section CSV for analysis.
// Never cache this: it runs 11 aggregate queries and streams a large CSV,
// so a CDN hit would force the server to regenerate it on every request.
router.get('/export', async (req, res) => {
    res.set('Cache-Control', 'no-store, must-revalidate');
    const days = Math.min(MAX_EXPORT_DAYS, Math.max(1, parseInt(req.query.days, 10) || 30));
    const generatedAt = new Date();
    const fromLabel = `${days} day${days === 1 ? '' : 's'}`;

    try {
        const [
            summary,
            daily,
            topProducts,
            categories,
            payments,
            cashiers,
            transactions,
            lineItems,
            inventory,
            stockMoves,
            webOrders
        ] = await Promise.all([
            safeQuery(
                `SELECT
                    COALESCE(SUM(s.total_amount), 0) AS total_revenue,
                    COUNT(*) AS total_transactions,
                    COALESCE(AVG(s.total_amount), 0) AS avg_transaction,
                    COALESCE(MIN(s.total_amount), 0) AS smallest_transaction,
                    COALESCE(MAX(s.total_amount), 0) AS largest_transaction,
                    COALESCE(SUM(p.amount_paid), 0) AS total_collected,
                    COALESCE(SUM(p.change_given), 0) AS total_change_given
                 FROM Sales s
                 LEFT JOIN Payments p ON p.sale_id = s.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
                [days]
            ),
            safeQuery(
                `SELECT
                    DATE_FORMAT(s.date, '%Y-%m-%d') AS sale_date,
                    COUNT(s.sale_id) AS transactions,
                    COALESCE(SUM(s.total_amount), 0) AS revenue,
                    COALESCE(AVG(s.total_amount), 0) AS avg_transaction,
                    COALESCE(SUM(items.items_sold), 0) AS items_sold
                 FROM Sales s
                 LEFT JOIN (
                    SELECT sale_id, SUM(quantity) AS items_sold
                    FROM Sales_Items
                    GROUP BY sale_id
                 ) items ON items.sale_id = s.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY DATE(s.date)
                 ORDER BY DATE(s.date) ASC`,
                [days]
            ),
            safeQuery(
                `SELECT
                    p.product_id,
                    p.product_name,
                    COALESCE(p.category, 'Uncategorised') AS category,
                    SUM(si.quantity) AS units_sold,
                    COALESCE(SUM(si.quantity * si.price), 0) AS revenue,
                    COALESCE(AVG(si.price), 0) AS avg_unit_price,
                    COUNT(DISTINCT si.sale_id) AS transaction_count
                 FROM Sales_Items si
                 JOIN Products p ON p.product_id = si.product_id
                 JOIN Sales s ON s.sale_id = si.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY p.product_id, p.product_name, p.category
                 ORDER BY units_sold DESC, revenue DESC`,
                [days]
            ),
            safeQuery(
                `SELECT
                    COALESCE(p.category, 'Uncategorised') AS category,
                    SUM(si.quantity) AS units_sold,
                    COALESCE(SUM(si.quantity * si.price), 0) AS revenue,
                    COUNT(DISTINCT s.sale_id) AS transaction_count
                 FROM Sales_Items si
                 JOIN Products p ON p.product_id = si.product_id
                 JOIN Sales s ON s.sale_id = si.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY COALESCE(p.category, 'Uncategorised')
                 ORDER BY revenue DESC`,
                [days]
            ),
            safeQuery(
                `SELECT
                    COALESCE(s.payment_method, p.method, 'unknown') AS method,
                    COUNT(DISTINCT s.sale_id) AS transactions,
                    COALESCE(SUM(s.total_amount), 0) AS revenue,
                    COALESCE(SUM(p.amount_paid), 0) AS amount_paid,
                    COALESCE(SUM(p.change_given), 0) AS change_given
                 FROM Sales s
                 LEFT JOIN Payments p ON p.sale_id = s.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY COALESCE(s.payment_method, p.method, 'unknown')
                 ORDER BY revenue DESC`,
                [days]
            ),
            safeQuery(
                `SELECT
                    COALESCE(u.username, 'Website') AS cashier,
                    COUNT(s.sale_id) AS transactions,
                    COALESCE(SUM(s.total_amount), 0) AS revenue,
                    COALESCE(AVG(s.total_amount), 0) AS avg_transaction,
                    COALESCE(SUM(items.items_sold), 0) AS items_sold
                 FROM Sales s
                 LEFT JOIN Users u ON u.user_id = s.user_id
                 LEFT JOIN (
                    SELECT sale_id, SUM(quantity) AS items_sold
                    FROM Sales_Items
                    GROUP BY sale_id
                 ) items ON items.sale_id = s.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY COALESCE(u.username, 'Website')
                 ORDER BY revenue DESC`,
                [days]
            ),
            safeQuery(
                `SELECT
                    s.sale_id,
                    DATE_FORMAT(s.date, '%Y-%m-%d %H:%i:%s') AS sale_datetime,
                    COALESCE(u.username, 'Website') AS cashier,
                    COALESCE(c.name, '') AS customer_name,
                    COALESCE(c.phone, '') AS customer_phone,
                    COALESCE(c.email, '') AS customer_email,
                    COALESCE(s.payment_method, '') AS payment_method,
                    COALESCE(p.method, '') AS payment_record_method,
                    COALESCE(p.reference, '') AS payment_reference,
                    COALESCE(s.website_order_id, '') AS website_order_id,
                    s.total_amount,
                    COALESCE(p.amount_paid, 0) AS amount_paid,
                    COALESCE(p.change_given, 0) AS change_given,
                    COALESCE(SUM(si.quantity), 0) AS items_sold,
                    COUNT(si.product_id) AS line_count
                 FROM Sales s
                 LEFT JOIN Users u ON u.user_id = s.user_id
                 LEFT JOIN Customers c ON c.customer_id = s.customer_id
                 LEFT JOIN Payments p ON p.sale_id = s.sale_id
                 LEFT JOIN Sales_Items si ON si.sale_id = s.sale_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY s.sale_id, s.date, u.username, c.name, c.phone, c.email,
                          s.payment_method, p.method, p.reference, s.website_order_id,
                          s.total_amount, p.amount_paid, p.change_given
                 ORDER BY s.date DESC
                 LIMIT ?`,
                [days, MAX_EXPORT_ROWS]
            ),
            safeQuery(
                `SELECT
                    s.sale_id,
                    DATE_FORMAT(s.date, '%Y-%m-%d %H:%i:%s') AS sale_datetime,
                    COALESCE(u.username, 'Website') AS cashier,
                    COALESCE(s.website_order_id, '') AS website_order_id,
                    p.product_id,
                    p.product_name,
                    COALESCE(p.category, 'Uncategorised') AS category,
                    si.quantity,
                    si.price AS unit_price,
                    (si.quantity * si.price) AS line_total,
                    s.payment_method
                 FROM Sales_Items si
                 JOIN Sales s ON s.sale_id = si.sale_id
                 LEFT JOIN Users u ON u.user_id = s.user_id
                 LEFT JOIN Products p ON p.product_id = si.product_id
                 WHERE s.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 ORDER BY s.date DESC, s.sale_id DESC
                 LIMIT ?`,
                [days, MAX_EXPORT_ROWS]
            ),
            safeQuery(
                `SELECT
                    product_id,
                    COALESCE(website_product_id, '') AS website_product_id,
                    product_name,
                    COALESCE(category, 'Uncategorised') AS category,
                    price,
                    quantity,
                    (price * quantity) AS inventory_value,
                    COALESCE(barcode, '') AS barcode,
                    CASE
                        WHEN quantity <= 0 THEN 'Out of Stock'
                        WHEN quantity <= 5 THEN 'Low Stock'
                        ELSE 'In Stock'
                    END AS stock_status
                 FROM Products
                 ORDER BY stock_status DESC, quantity ASC, product_name ASC`
            ),
            safeQuery(
                `SELECT
                    i.inventory_id,
                    DATE_FORMAT(i.date, '%Y-%m-%d %H:%i:%s') AS adjustment_datetime,
                    p.product_id,
                    p.product_name,
                    i.adjustment,
                    i.reason
                 FROM Inventory i
                 LEFT JOIN Products p ON p.product_id = i.product_id
                 WHERE i.date >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 ORDER BY i.date DESC
                 LIMIT ?`,
                [days, MAX_EXPORT_ROWS]
            ),
            safeQuery(
                `SELECT
                    wo.order_id,
                    wo.website_order_id,
                    DATE_FORMAT(wo.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
                    wo.customer_name,
                    wo.customer_phone,
                    wo.customer_email,
                    wo.customer_address,
                    wo.status,
                    wo.payment_ref,
                    wo.total_amount,
                    COUNT(woi.item_id) AS line_count,
                    COALESCE(SUM(woi.quantity), 0) AS item_count
                 FROM Web_Orders wo
                 LEFT JOIN Web_Order_Items woi ON woi.order_id = wo.order_id
                 WHERE wo.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY wo.order_id, wo.website_order_id, wo.created_at, wo.customer_name,
                          wo.customer_phone, wo.customer_email, wo.customer_address,
                          wo.status, wo.payment_ref, wo.total_amount
                 ORDER BY wo.created_at DESC
                 LIMIT ?`,
                [days, MAX_EXPORT_ROWS]
            )
        ]);

        const lines = [
            'RONIN CHOPSTICKS POS ANALYTICS EXPORT',
            `Generated At,${csvEscape(generatedAt.toISOString())}`,
            `Report Window,Last ${csvEscape(fromLabel)}`,
            `Notes,Amounts are in GHS. Website orders are included when they have synced into POS.`
        ];

        const summaryRow = summary.rows[0] || {};
        addSection(lines, 'EXECUTIVE SUMMARY', ['Metric', 'Value'], [
            ['Total Revenue', Number(summaryRow.total_revenue || 0).toFixed(2)],
            ['Total Transactions', summaryRow.total_transactions || 0],
            ['Average Transaction', Number(summaryRow.avg_transaction || 0).toFixed(2)],
            ['Smallest Transaction', Number(summaryRow.smallest_transaction || 0).toFixed(2)],
            ['Largest Transaction', Number(summaryRow.largest_transaction || 0).toFixed(2)],
            ['Total Collected', Number(summaryRow.total_collected || 0).toFixed(2)],
            ['Total Change Given', Number(summaryRow.total_change_given || 0).toFixed(2)]
        ], row => row);

        addSection(lines, 'DAILY SALES', ['Date', 'Transactions', 'Revenue', 'Average Transaction', 'Items Sold'], daily.rows, row => [
            row.sale_date,
            row.transactions,
            Number(row.revenue || 0).toFixed(2),
            Number(row.avg_transaction || 0).toFixed(2),
            row.items_sold
        ]);

        addSection(lines, 'TOP PRODUCTS', ['Rank', 'Product ID', 'Product', 'Category', 'Units Sold', 'Revenue', 'Average Unit Price', 'Transaction Count'], topProducts.rows, (row, index) => [
            index + 1,
            row.product_id,
            row.product_name,
            row.category,
            row.units_sold,
            Number(row.revenue || 0).toFixed(2),
            Number(row.avg_unit_price || 0).toFixed(2),
            row.transaction_count
        ]);

        addSection(lines, 'CATEGORY MIX', ['Category', 'Units Sold', 'Revenue', 'Transaction Count'], categories.rows, row => [
            row.category,
            row.units_sold,
            Number(row.revenue || 0).toFixed(2),
            row.transaction_count
        ]);

        addSection(lines, 'PAYMENT MIX', ['Method', 'Transactions', 'Revenue', 'Amount Paid', 'Change Given'], payments.rows, row => [
            row.method,
            row.transactions,
            Number(row.revenue || 0).toFixed(2),
            Number(row.amount_paid || 0).toFixed(2),
            Number(row.change_given || 0).toFixed(2)
        ]);

        addSection(lines, 'CASHIER PERFORMANCE', ['Cashier', 'Transactions', 'Revenue', 'Average Transaction', 'Items Sold'], cashiers.rows, row => [
            row.cashier,
            row.transactions,
            Number(row.revenue || 0).toFixed(2),
            Number(row.avg_transaction || 0).toFixed(2),
            row.items_sold
        ]);

        addSection(lines, 'TRANSACTION DETAIL', ['Sale ID', 'Date/Time', 'Cashier', 'Customer', 'Phone', 'Email', 'Payment Method', 'Payment Record Method', 'Payment Reference', 'Website Order ID', 'Total Amount', 'Amount Paid', 'Change Given', 'Items Sold', 'Line Count'], transactions.rows, row => [
            row.sale_id,
            row.sale_datetime,
            row.cashier,
            row.customer_name,
            row.customer_phone,
            row.customer_email,
            row.payment_method,
            row.payment_record_method,
            row.payment_reference,
            row.website_order_id,
            Number(row.total_amount || 0).toFixed(2),
            Number(row.amount_paid || 0).toFixed(2),
            Number(row.change_given || 0).toFixed(2),
            row.items_sold,
            row.line_count
        ]);

        addSection(lines, 'LINE ITEM DETAIL', ['Sale ID', 'Date/Time', 'Cashier', 'Website Order ID', 'Product ID', 'Product', 'Category', 'Quantity', 'Unit Price', 'Line Total', 'Payment Method'], lineItems.rows, row => [
            row.sale_id,
            row.sale_datetime,
            row.cashier,
            row.website_order_id,
            row.product_id,
            row.product_name,
            row.category,
            row.quantity,
            Number(row.unit_price || 0).toFixed(2),
            Number(row.line_total || 0).toFixed(2),
            row.payment_method
        ]);

        addSection(lines, 'INVENTORY SNAPSHOT', ['Product ID', 'Website Product ID', 'Product', 'Category', 'Unit Price', 'Stock Quantity', 'Inventory Value', 'Barcode', 'Stock Status'], inventory.rows, row => [
            row.product_id,
            row.website_product_id,
            row.product_name,
            row.category,
            Number(row.price || 0).toFixed(2),
            row.quantity,
            Number(row.inventory_value || 0).toFixed(2),
            row.barcode,
            row.stock_status
        ]);

        addSection(lines, 'STOCK MOVEMENT', ['Adjustment ID', 'Date/Time', 'Product ID', 'Product', 'Adjustment', 'Reason'], stockMoves.rows, row => [
            row.inventory_id,
            row.adjustment_datetime,
            row.product_id,
            row.product_name,
            row.adjustment,
            row.reason
        ]);

        addSection(lines, 'WEBSITE ORDER INTAKE', ['POS Web Order ID', 'Website Order ID', 'Created At', 'Customer', 'Phone', 'Email', 'Address', 'Status', 'Payment Reference', 'Total Amount', 'Line Count', 'Item Count'], webOrders.rows, row => [
            row.order_id,
            row.website_order_id,
            row.created_at,
            row.customer_name,
            row.customer_phone,
            row.customer_email,
            row.customer_address,
            row.status,
            row.payment_ref,
            Number(row.total_amount || 0).toFixed(2),
            row.line_count,
            row.item_count
        ]);

        const errors = [
            summary, daily, topProducts, categories, payments, cashiers,
            transactions, lineItems, inventory, stockMoves, webOrders
        ].map((section, index) => section.error ? `Section ${index + 1}: ${section.error}` : null).filter(Boolean);

        if (errors.length) {
            addSection(lines, 'EXPORT WARNINGS', ['Warning'], errors, row => [row]);
        }

        const filename = `ronin-pos-analytics-${dateStamp()}-${days}d.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send('\uFEFF' + lines.join('\r\n'));
    } catch (err) {
        console.error('[REPORT EXPORT ERROR]', err);
        res.status(500).json({ message: 'Could not generate export.' });
    }
});

module.exports = router;

