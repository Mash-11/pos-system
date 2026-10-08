const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

// GET /api/inventory — get adjustment history
router.get('/', async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT i.*, p.product_name
             FROM Inventory i
             LEFT JOIN Products p ON i.product_id = p.product_id
             ORDER BY i.date DESC LIMIT 100`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST /api/inventory — log an adjustment
router.post('/', async (req, res) => {
    const { product_id, adjustment, reason } = req.body;
    try {
        await db.query(
            `INSERT INTO Inventory (product_id, adjustment, reason)
             VALUES (?, ?, ?)`,
            [product_id, adjustment, reason]
        );

        // Update the actual Products table
        await db.query(
            `UPDATE Products SET quantity = quantity + ? WHERE product_id = ?`,
            [adjustment, product_id]
        );

        // Fetch updated data for sync
        const [[prod]] = await db.query(
            'SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE product_id = ?',
            [product_id]
        );

        if (prod) {
            const { syncStockToWebsite } = require('../utils/websiteSync');
            syncStockToWebsite(prod.product_name, prod.quantity, prod.website_product_id, prod.product_id);
        }

        res.json({ message: 'Adjustment logged and synced.' });
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/inventory/:productName — single product stock lookup
router.get('/:productName', async (req, res) => {
    try {
        const name = req.params.productName;
        const [[prod]] = await db.query(
            `SELECT product_name, quantity FROM Products WHERE LOWER(product_name) = LOWER(?) LIMIT 1`,
            [name]
        );
        if (!prod) {
            return res.status(404).json({ message: 'Product not found.' });
        }
        const match = prod.product_name.match(/^(\d+)x\s/i);
        const multipacks = match ? parseInt(match[1]) : 1;
        res.json({
            productName: prod.product_name,
            stock: prod.quantity,
            isMultipack: multipacks > 1,
            multipacks
        });
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
