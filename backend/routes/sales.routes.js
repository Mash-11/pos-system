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
            path: `/transaction/verify/${reference}`,
            method: 'GET',
            headers: {
                Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
            }
        };

        const req = https.request(options, res => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(JSON.parse(data)));
        });

        req.on('error', reject);
        req.end();
    });
}

// POST /api/sales — create a new sale
router.post('/', async (req, res) => {
    const { items, total_amount, payment_method,
            discount, amount_paid, change_given,
            user_id, paystack_reference } = req.body;

    if (!items || !items.length) {
        return res.status(400).json({ message: 'No items in sale.' });
    }

    // Verify Paystack payment for card/mobile
    if (payment_method !== 'cash' && paystack_reference) {
        try {
            const verification = await verifyPaystack(paystack_reference);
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
            'SELECT product_id, product_name, quantity FROM Products WHERE product_id IN (?) ORDER BY product_id FOR UPDATE',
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

        // 1. Insert sale
        const [saleResult] = await conn.query(
            `INSERT INTO Sales (user_id, total_amount, payment_method)
             VALUES (?, ?, ?)`,
            [user_id, total_amount, payment_method]
        );
        const sale_id = saleResult.insertId;

        // 2. Insert sale items in one batch
        const saleItems = items.map(item => [
            sale_id,
            item.product_id,
            item.quantity,
            item.price
        ]);
        await conn.query(
            `INSERT INTO Sales_Items (sale_id, product_id, quantity, price) VALUES ?`,
            [saleItems]
        );

        // 3. Deduct stock in one batch update
        if (productIds.length) {
            const cases = productIds.map(() => 'WHEN ? THEN quantity - ?').join(' ');
            const caseParams = productIds.flatMap(id => [id, quantities.get(id)]);
            await conn.query(
                `UPDATE Products
                 SET quantity = CASE product_id ${cases} ELSE quantity END
                 WHERE product_id IN (?)`,
                [...caseParams, productIds]
            );
        }

        // 4. Insert payment
        await conn.query(
            `INSERT INTO Payments (sale_id, amount_paid, change_given, method)
             VALUES (?, ?, ?, ?)`,
            [sale_id, amount_paid || total_amount, change_given || 0, payment_method]
        );

        await conn.commit();

        // 5. Sync updated stock levels to the website (fire-and-forget)
        try {
            if (productIds.length) {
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
            }
        } catch (syncErr) {
            console.error('Website sync error after sale:', syncErr);
        }

        res.json({ sale_id, message: 'Sale completed successfully.' });

    } catch (err) {
        await conn.rollback();
        console.error(err);
        res.status(500).json({ message: 'Sale failed.' });
    } finally {
        conn.release();
    }
});

// GET /api/sales
router.get('/', async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT s.*, u.username FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             ORDER BY s.date DESC LIMIT 100`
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
            `SELECT s.*, u.username FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             WHERE s.sale_id = ?`,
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
