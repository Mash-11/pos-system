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
router.get('/daily', async (req, res) => {
    const days = req.query.days || 30;
    try {
        const [rows] = await db.query(
            `SELECT
                DATE_FORMAT(date, '%m/%d') AS day,
                COALESCE(SUM(total_amount), 0) AS revenue
             FROM Sales
             WHERE date >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY DATE(date)
             ORDER BY DATE(date) ASC`,
            [days]
        );
        res.json(rows);
    } catch (err) {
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
             GROUP BY si.product_id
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
             GROUP BY s.user_id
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

// GET /api/reports/payments-revenue â€” payment method breakdown with revenue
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

