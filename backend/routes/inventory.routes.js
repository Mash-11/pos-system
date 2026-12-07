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
             ORDER BY i.date DESC LIMIT 200`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST /api/inventory — adjust stock and log the movement in one transaction.
// Body: { product_id, adjustment, reason } to add/remove, or
//       { product_id, set_quantity, reason } to set an exact count.
// This endpoint is the only thing that changes the quantity, so an adjustment
// is never applied twice.
router.post('/', async (req, res) => {
    const productId = Number(req.body.product_id);
    const reason = String(req.body.reason || 'Manual adjustment').slice(0, 255);
    const hasSet = req.body.set_quantity !== undefined && req.body.set_quantity !== null && req.body.set_quantity !== '';

    if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({ message: 'Choose a product.' });
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [[current]] = await conn.query(
            'SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE product_id = ? FOR UPDATE',
            [productId]
        );
        if (!current) {
            await conn.rollback();
            return res.status(404).json({ message: 'Product not found.' });
        }

        const before = Number(current.quantity) || 0;
        let after;
        if (hasSet) {
            after = Math.max(0, Math.floor(Number(req.body.set_quantity) || 0));
        } else {
            const delta = Math.trunc(Number(req.body.adjustment) || 0);
            after = Math.max(0, before + delta);
        }
        const adjustment = after - before;

        if (adjustment !== 0) {
            await conn.query('UPDATE Products SET quantity = ? WHERE product_id = ?', [after, productId]);
            await conn.query(
                'INSERT INTO Inventory (product_id, adjustment, reason) VALUES (?, ?, ?)',
                [productId, adjustment, `${reason}${req.user ? ` (by ${req.user.username})` : ''}`]
            );
        }
        await conn.commit();

        if (adjustment !== 0) {
            const { syncStockToWebsite } = require('../utils/websiteSync');
            syncStockToWebsite(current.product_name, after, current.website_product_id, current.product_id);
        }

        await require('../utils/stockAlerts').checkLowStock([current.product_id]);
        res.json({ message: 'Stock updated.', before, after, adjustment });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error('[INVENTORY POST]', err);
        res.status(500).json({ message: 'Server error.' });
    } finally {
        conn.release();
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
