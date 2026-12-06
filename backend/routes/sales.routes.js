const express = require('express');
const router  = express.Router();
const db      = require('../config/db');
const https   = require('https');

// Verify Paystack payment
function verifyPaystack(reference) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.paystack.co',
            port: 443,
            path: `/transaction/verify/${encodeURIComponent(reference)}`,
            method: 'GET',
            headers: {
                Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
            }
        };

        const req = https.request(options, res => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
            });
        });

        req.on('error', reject);
        req.end();
    });
}

// POST /api/sales — create a new sale
// Prices and totals are recomputed from the database so the receipt, the
// stock deduction and the reports always agree, whatever the screen sent.
router.post('/', async (req, res) => {
    const { items, payment_method, discount, amount_paid,
            paystack_reference, customer_id } = req.body;
    const user_id = req.user.user_id;
    const method = String(payment_method || 'cash').toLowerCase();

    if (!items || !items.length) {
        return res.status(400).json({ message: 'No items in sale.' });
    }

    const discountPct = Math.min(100, Math.max(0, Number(discount) || 0));
    if (req.user.role === 'cashier' && discountPct > Number(process.env.CASHIER_MAX_DISCOUNT || 20)) {
        return res.status(403).json({ message: 'This discount needs a manager or admin.' });
    }

    let verification = null;
    if (method !== 'cash' && paystack_reference) {
        try {
            verification = await verifyPaystack(paystack_reference);
            if (!verification.data || verification.data.status !== 'success') {
                return res.status(400).json({ message: 'Payment verification failed.' });
            }
        } catch (err) {
            return res.status(400).json({ message: 'Could not verify payment.' });
        }
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        if (paystack_reference) {
            const [used] = await conn.query('SELECT payment_id FROM Payments WHERE reference = ? LIMIT 1', [paystack_reference])
                .catch(() => [[]]);
            if (used.length) {
                await conn.rollback();
                return res.status(409).json({ message: 'This payment reference has already been used for a sale.' });
            }
        }

        // Lock and validate stock inside the sale transaction. This prevents stale
        // POS screens and simultaneous checkouts from selling more than is on hand.
        const quantities = new Map();
        for (const item of items) {
            const productId = Number(item.product_id);
            const quantity = Number(item.quantity);
            if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
                await conn.rollback();
                return res.status(400).json({ message: 'Each sale item needs a valid product and whole-number quantity.' });
            }
            quantities.set(productId, (quantities.get(productId) || 0) + quantity);
        }
        const productIds = Array.from(quantities.keys()).sort((a, b) => a - b);
        const [lockedProducts] = await conn.query(
            'SELECT product_id, product_name, quantity, price FROM Products WHERE product_id IN (?) ORDER BY product_id FOR UPDATE',
            [productIds]
        );
        const byId = new Map(lockedProducts.map(product => [Number(product.product_id), product]));
        for (const [productId, quantity] of quantities) {
            const product = byId.get(productId);
            if (!product) {
                await conn.rollback();
                return res.status(404).json({ message: 'A product in this sale no longer exists.' });
            }
            if (Number(product.quantity) < quantity) {
                await conn.rollback();
                return res.status(409).json({
                    message: `Only ${product.quantity} of ${product.product_name} remain in stock. Refresh inventory and adjust the sale.`,
                    product_id: productId,
                    available: Number(product.quantity)
                });
            }
        }

        const round2 = n => Math.round(n * 100) / 100;
        const subtotal = round2(productIds.reduce((sum, id) => sum + Number(byId.get(id).price) * quantities.get(id), 0));
        const discountAmount = round2(subtotal * discountPct / 100);
        const total = round2(subtotal - discountAmount);

        if (verification) {
            const paid = Number(verification.data.amount || 0) / 100;
            if (paid + 0.01 < total) {
                await conn.rollback();
                return res.status(400).json({ message: 'The amount paid on Paystack is less than the sale total.' });
            }
        }

        const paidAmount = method === 'cash' ? Number(amount_paid) || total : total;
        if (method === 'cash' && paidAmount + 0.001 < total) {
            await conn.rollback();
            return res.status(400).json({ message: 'Amount received is less than the total.' });
        }
        const change = method === 'cash' ? round2(paidAmount - total) : 0;

        let customerId = Number(customer_id) || null;
        if (customerId) {
            const [[found]] = await conn.query('SELECT customer_id FROM Customers WHERE customer_id = ?', [customerId]);
            if (!found) customerId = null;
        }

        // 1. Insert sale (older databases may not have subtotal/discount columns yet)
        let saleResult;
        try {
            [saleResult] = await conn.query(
                `INSERT INTO Sales (user_id, customer_id, subtotal, discount_amount, total_amount, payment_method)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [user_id, customerId, subtotal, discountAmount, total, method]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            [saleResult] = await conn.query(
                `INSERT INTO Sales (user_id, customer_id, total_amount, payment_method) VALUES (?, ?, ?, ?)`,
                [user_id, customerId, total, method]
            );
        }
        const sale_id = saleResult.insertId;

        // 2. Insert sale items in one batch, at the database price
        const saleItems = productIds.map(id => [sale_id, id, quantities.get(id), byId.get(id).price]);
        await conn.query(
            `INSERT INTO Sales_Items (sale_id, product_id, quantity, price) VALUES ?`,
            [saleItems]
        );

        // 3. Deduct stock in one batch update and log the movement
        const cases = productIds.map(() => 'WHEN ? THEN quantity - ?').join(' ');
        const caseParams = productIds.flatMap(id => [id, quantities.get(id)]);
        await conn.query(
            `UPDATE Products
             SET quantity = CASE product_id ${cases} ELSE quantity END
             WHERE product_id IN (?)`,
            [...caseParams, productIds]
        );
        await conn.query(
            'INSERT INTO Inventory (product_id, adjustment, reason) VALUES ?',
            [productIds.map(id => [id, -quantities.get(id), `POS sale #${sale_id}`])]
        );

        // 4. Insert payment
        try {
            await conn.query(
                `INSERT INTO Payments (sale_id, amount_paid, change_given, method, reference)
                 VALUES (?, ?, ?, ?, ?)`,
                [sale_id, paidAmount, change, method, paystack_reference || null]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            await conn.query(
                `INSERT INTO Payments (sale_id, amount_paid, change_given, method) VALUES (?, ?, ?, ?)`,
                [sale_id, paidAmount, change, method]
            );
        }

        // 5. Loyalty: 1 point per GHS 10 spent
        let pointsEarned = 0;
        if (customerId) {
            pointsEarned = Math.floor(total / 10);
            if (pointsEarned > 0) {
                await conn.query('UPDATE Customers SET loyalty_points = COALESCE(loyalty_points, 0) + ? WHERE customer_id = ?',
                    [pointsEarned, customerId]);
            }
        }

        await conn.commit();

        // 6. Sync updated stock levels to the website (fire-and-forget)
        try {
            const [products] = await db.query(
                `SELECT product_id, product_name, quantity, website_product_id
                 FROM Products
                 WHERE product_id IN (?)`,
                [productIds]
            );
            const { syncStockToWebsite } = require('../utils/websiteSync');
            for (const prod of products) {
                syncStockToWebsite(prod.product_name, prod.quantity, prod.website_product_id, prod.product_id);
            }
        } catch (syncErr) {
            console.error('Website sync error after sale:', syncErr);
        }

        res.json({
            sale_id,
            subtotal,
            discount_amount: discountAmount,
            total_amount: total,
            amount_paid: paidAmount,
            change_given: change,
            points_earned: pointsEarned,
            items: productIds.map(id => ({
                product_id: id,
                product_name: byId.get(id).product_name,
                quantity: quantities.get(id),
                price: Number(byId.get(id).price)
            })),
            message: 'Sale completed successfully.'
        });

    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error(err);
        res.status(500).json({ message: 'Sale failed.' });
    } finally {
        conn.release();
    }
});

// GET /api/sales
// Optional filters: ?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=200
router.get('/', async (req, res) => {
    try {
        const where = [];
        const params = [];
        const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        if (isDate(req.query.from)) { where.push('s.date >= ?'); params.push(`${req.query.from} 00:00:00`); }
        if (isDate(req.query.to))   { where.push('s.date <= ?'); params.push(`${req.query.to} 23:59:59`); }
        const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
        params.push(limit);
        const [rows] = await db.query(
            `SELECT s.*, u.username, c.name AS customer_name, c.phone AS customer_phone
             FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             LEFT JOIN Customers c ON s.customer_id = c.customer_id
             ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
             ORDER BY s.date DESC LIMIT ?`,
            params
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});
// GET /api/sales/:id — get single sale with items
router.get('/:id', async (req, res) => {
    try {
        const [[sale]] = await db.query(
            `SELECT s.*, u.username, c.name AS customer_name, c.phone AS customer_phone,
                    p.amount_paid, p.change_given, p.reference AS payment_reference
             FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             LEFT JOIN Customers c ON s.customer_id = c.customer_id
             LEFT JOIN Payments p ON p.sale_id = s.sale_id
             WHERE s.sale_id = ?
             LIMIT 1`,
            [req.params.id]
        );

        if (!sale) {
            return res.status(404).json({ message: 'Sale not found.' });
        }

        const [items] = await db.query(
            `SELECT si.*, p.product_name FROM Sales_Items si
             LEFT JOIN Products p ON si.product_id = p.product_id
             WHERE si.sale_id = ?`,
            [req.params.id]
        );

        res.json({ sale, items });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
