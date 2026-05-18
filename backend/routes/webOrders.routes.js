const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

// POST /api/web-orders
// Call this from website backend when order is confirmed
router.post('/', async (req, res) => {
    const { website_order_id, customer, items, total, paymentStatus } = req.body;
    
    if (!website_order_id || !items || !items.length) {
        return res.status(400).json({ message: 'Order data missing.' });
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        // 1. Insert Order
        const [orderResult] = await conn.query(
            `INSERT INTO Web_Orders (website_order_id, customer_name, customer_phone, customer_address, total_amount)
             VALUES (?, ?, ?, ?, ?)`,
            [website_order_id, customer.name, customer.phone, customer.address, total]
        );
        const orderId = orderResult.insertId;

        // 2. Insert Items and Update Stock — handling multipack deductions
        for (const item of items) {
            await conn.query(
                `INSERT INTO Web_Order_Items (order_id, product_name, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [orderId, item.name, item.quantity, item.price]
            );

            const deductionQty = item.quantity;

            if (paymentStatus === 'paid') {
                // Update product quantity — exact match first, then LIKE partial match
                let [checkProduct] = await conn.query(
                    `SELECT product_id, product_name, quantity FROM Products WHERE LOWER(product_name) = LOWER(?)`,
                    [item.name]
                );

                // Fallback: strip pack suffix and try partial match
                if (!checkProduct.length) {
                    const baseName = item.name.replace(/\s*\(\d+-?pack\)/i, '').trim();
                    [checkProduct] = await conn.query(
                        `SELECT product_id, product_name, quantity FROM Products
                         WHERE LOWER(product_name) = LOWER(?)
                            OR LOWER(product_name) LIKE LOWER(CONCAT('%', ?, '%'))
                         LIMIT 1`,
                        [baseName, baseName]
                    );
                }

                if (checkProduct.length > 0) {
                    const currentQty = checkProduct[0].quantity;
                    const newQty = Math.max(0, currentQty - deductionQty);
                    
                    await conn.query(
                        `UPDATE Products SET quantity = ? WHERE product_id = ?`,
                        [newQty, checkProduct[0].product_id]
                    );

                    console.log(`📦 POS Deduction: "${item.name}" - deducted ${deductionQty}, remaining ${newQty}`);

                    // Sync updated stock back to website
                    try {
                        const { syncStockToWebsite } = require('../utils/websiteSync');
                        syncStockToWebsite(item.name, newQty);
                    } catch (syncErr) {
                        console.error('[SYNC ERROR] Failed to sync updated stock back to website:', syncErr);
                    }
                } else {
                    console.warn(`⚠️ Product "${item.name}" not found in POS inventory`);
                }
            } else {
                console.log(`⏳ Web Order Pending Payment: "${item.name}" - POS stock deduction skipped.`);
            }
        }

        await conn.commit();
        res.json({ message: 'Web order synced to POS.', pos_order_id: orderId });
    } catch (err) {
        await conn.rollback();
        console.error('POS Sync Error:', err);
        res.status(500).json({ message: 'Sync failed.', error: err.message });
    } finally {
        conn.release();
    }
});

// GET all web orders
router.get('/', async (req, res) => {
    try {
        const [orders] = await db.query('SELECT * FROM Web_Orders ORDER BY created_at DESC');
        res.json(orders);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET single order items
router.get('/:id/items', async (req, res) => {
    try {
        const [items] = await db.query('SELECT * FROM Web_Order_Items WHERE order_id = ?', [req.params.id]);
        res.json(items);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// PUT update status
router.put('/:id/status', async (req, res) => {
    const { status } = req.body;
    try {
        await db.query('UPDATE Web_Orders SET status = ? WHERE order_id = ?', [status, req.params.id]);
        res.json({ message: 'Status updated.' });
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
