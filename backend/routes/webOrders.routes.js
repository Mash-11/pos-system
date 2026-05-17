const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

// POST /api/web-orders
// Call this from website backend when order is confirmed
router.post('/', async (req, res) => {
    const { website_order_id, customer, items, total } = req.body;
    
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

        // 2. Insert Items and Update Stock
        for (const item of items) {
            await conn.query(
                `INSERT INTO Web_Order_Items (order_id, product_name, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [orderId, item.name, item.quantity, item.price]
            );

            // Update product quantity (case-insensitive name match)
            await conn.query(
                `UPDATE Products SET quantity = quantity - ? 
                 WHERE LOWER(product_name) = LOWER(?) AND quantity >= ?`,
                [item.quantity, item.name, item.quantity]
            );

            // Fetch updated quantity to sync back to website
            const [prodRows] = await conn.query(
                `SELECT quantity FROM Products WHERE LOWER(product_name) = LOWER(?)`,
                [item.name]
            );
            if (prodRows && prodRows.length > 0) {
                try {
                    const { syncStockToWebsite } = require('../utils/websiteSync');
                    syncStockToWebsite(item.name, prodRows[0].quantity);
                } catch (syncErr) {
                    console.error('[SYNC ERROR] Failed to sync updated stock back to website:', syncErr);
                }
            }
        }

        await conn.commit();
        res.json({ message: 'Web order synced to POS.', pos_order_id: orderId });
    } catch (err) {
        await conn.rollback();
        console.error('POS Sync Error:', err);
        res.status(500).json({ message: 'Sync failed.' });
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
