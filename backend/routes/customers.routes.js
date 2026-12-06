const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

function normalizePhone(value) {
    const digits = String(value || '').replace(/\D+/g, '');
    if (!digits) return null;
    if (digits.startsWith('233') && digits.length === 12) return `0${digits.slice(3)}`;
    return digits;
}

function normalizeEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return email || null;
}

// Purchase stats come from Sales, so in-store and website orders both count.
const CUSTOMER_SELECT = `
    SELECT c.*,
           COALESCE(st.orders, 0)       AS total_orders,
           COALESCE(st.spent, 0)        AS total_spent,
           COALESCE(st.web_orders, 0)   AS website_orders,
           st.first_purchase,
           st.last_purchase
    FROM Customers c
    LEFT JOIN (
        SELECT customer_id,
               COUNT(*)                                   AS orders,
               SUM(total_amount)                          AS spent,
               SUM(website_order_id IS NOT NULL)          AS web_orders,
               MIN(date)                                  AS first_purchase,
               MAX(date)                                  AS last_purchase
        FROM Sales
        WHERE customer_id IS NOT NULL
        GROUP BY customer_id
    ) st ON st.customer_id = c.customer_id`;

// GET /api/customers?q=search&limit=500
router.get('/', async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const limit = Math.min(2000, Math.max(1, parseInt(req.query.limit, 10) || 1000));
        const params = [];
        let where = '';
        if (q) {
            const like = `%${q}%`;
            const phone = normalizePhone(q);
            where = 'WHERE c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?';
            params.push(like, like, phone ? `%${phone}%` : like);
        }
        params.push(limit);
        const [rows] = await db.query(
            `${CUSTOMER_SELECT} ${where} ORDER BY c.name ASC LIMIT ?`,
            params
        );
        res.json(rows);
    } catch (err) {
        console.error('[CUSTOMERS GET]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/customers/lookup?phone=... — quick POS lookup by phone number
router.get('/lookup', async (req, res) => {
    const phone = normalizePhone(req.query.phone);
    if (!phone || phone.length < 6) return res.json(null);
    try {
        const [rows] = await db.query(`${CUSTOMER_SELECT} WHERE c.phone IN (?, ?) LIMIT 1`, [phone, String(req.query.phone).trim()]);
        res.json(rows[0] || null);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /api/customers/:id/history — purchases for one customer
router.get('/:id/history', async (req, res) => {
    try {
        const [sales] = await db.query(
            `SELECT s.sale_id, s.date, s.total_amount, s.payment_method, s.website_order_id,
                    GROUP_CONCAT(CONCAT(COALESCE(p.product_name, 'Item'), ' x', si.quantity) SEPARATOR ', ') AS items
             FROM Sales s
             LEFT JOIN Sales_Items si ON si.sale_id = s.sale_id
             LEFT JOIN Products p ON p.product_id = si.product_id
             WHERE s.customer_id = ?
             GROUP BY s.sale_id, s.date, s.total_amount, s.payment_method, s.website_order_id
             ORDER BY s.date DESC
             LIMIT 100`,
            [req.params.id]
        );
        res.json(sales);
    } catch (err) {
        console.error('[CUSTOMER HISTORY]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

async function findDuplicate(phone, email, excludeId = null) {
    if (!phone && !email) return null;
    const [rows] = await db.query(
        `SELECT customer_id, name FROM Customers
         WHERE ((? IS NOT NULL AND phone = ?) OR (? IS NOT NULL AND LOWER(email) = ?))
           AND (? IS NULL OR customer_id <> ?)
         LIMIT 1`,
        [phone, phone, email, email, excludeId, excludeId]
    );
    return rows[0] || null;
}

// POST add customer
router.post('/', async (req, res) => {
    const { name, address, loyalty_points, notes } = req.body;
    const phone = normalizePhone(req.body.phone);
    const email = normalizeEmail(req.body.email);
    if (!name || !String(name).trim()) return res.status(400).json({ message: 'Name is required.' });
    try {
        const duplicate = await findDuplicate(phone, email);
        if (duplicate) {
            return res.status(409).json({
                message: `${duplicate.name} already uses this phone number or email.`,
                customer_id: duplicate.customer_id
            });
        }
        let result;
        try {
            [result] = await db.query(
                `INSERT INTO Customers (name, phone, email, address, loyalty_points, source, notes)
                 VALUES (?, ?, ?, ?, ?, 'in_store', ?)`,
                [String(name).trim(), phone, email, address || null, Math.max(0, parseInt(loyalty_points, 10) || 0), notes || null]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            [result] = await db.query(
                `INSERT INTO Customers (name, phone, email, address, loyalty_points) VALUES (?, ?, ?, ?, ?)`,
                [String(name).trim(), phone, email, address || null, Math.max(0, parseInt(loyalty_points, 10) || 0)]
            );
        }
        res.json({ customer_id: result.insertId, message: 'Customer added.' });
    } catch (err) {
        console.error('[CUSTOMERS POST]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// PUT update customer
router.put('/:id', async (req, res) => {
    const { name, address, loyalty_points, notes } = req.body;
    const phone = normalizePhone(req.body.phone);
    const email = normalizeEmail(req.body.email);
    if (!name || !String(name).trim()) return res.status(400).json({ message: 'Name is required.' });
    try {
        const duplicate = await findDuplicate(phone, email, Number(req.params.id));
        if (duplicate) {
            return res.status(409).json({ message: `${duplicate.name} already uses this phone number or email.` });
        }
        try {
            await db.query(
                `UPDATE Customers SET name=?, phone=?, email=?, address=?, loyalty_points=?, notes=? WHERE customer_id=?`,
                [String(name).trim(), phone, email, address || null, Math.max(0, parseInt(loyalty_points, 10) || 0), notes || null, req.params.id]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            await db.query(
                `UPDATE Customers SET name=?, phone=?, email=?, address=?, loyalty_points=? WHERE customer_id=?`,
                [String(name).trim(), phone, email, address || null, Math.max(0, parseInt(loyalty_points, 10) || 0), req.params.id]
            );
        }
        res.json({ message: 'Customer updated.' });
    } catch (err) {
        console.error('[CUSTOMERS PUT]', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// DELETE customer — past sales are kept and simply lose the customer link.
router.delete('/:id', async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query('UPDATE Sales SET customer_id = NULL WHERE customer_id = ?', [req.params.id]);
        await conn.query('DELETE FROM Customers WHERE customer_id = ?', [req.params.id]);
        await conn.commit();
        res.json({ message: 'Customer deleted.' });
    } catch (err) {
        await conn.rollback().catch(() => {});
        res.status(500).json({ message: 'Server error.' });
    } finally {
        conn.release();
    }
});

module.exports = router;
