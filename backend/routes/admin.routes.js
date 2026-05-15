const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

// POST /api/admin/reset-data — wipes all transactional data (admin only)
router.post('/reset-data', async (req, res) => {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        // Disable FK checks temporarily so we can truncate in any order
        await conn.query('SET FOREIGN_KEY_CHECKS = 0');

        await conn.query('TRUNCATE TABLE Sales_Items');
        await conn.query('TRUNCATE TABLE Payments');
        await conn.query('TRUNCATE TABLE Sales');
        await conn.query('TRUNCATE TABLE Inventory');
        await conn.query('TRUNCATE TABLE Customers');

        // Re-enable FK checks
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');

        await conn.commit();
        res.json({ message: 'All transactional data has been cleared. Products and users are preserved.' });
    } catch (err) {
        await conn.rollback();
        console.error('Reset error:', err);
        res.status(500).json({ message: 'Reset failed: ' + err.message });
    } finally {
        conn.release();
    }
});

module.exports = router;
