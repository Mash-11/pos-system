const express = require('express');
const router  = express.Router();
const db      = require('../config/db');

// POST /api/admin/reset-data — wipes all transactional data (admin only)
router.post('/reset-data', async (req, res) => {
    if (req.body?.confirm !== 'RESET') {
        return res.status(400).json({ message: 'Type RESET to confirm.' });
    }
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
        await conn.query('TRUNCATE TABLE Web_Order_Items').catch(() => {});
        await conn.query('TRUNCATE TABLE Web_Orders').catch(() => {});
        await conn.query('TRUNCATE TABLE Refund_Items').catch(() => {});
        await conn.query('TRUNCATE TABLE Refunds').catch(() => {});
        await conn.query('TRUNCATE TABLE Day_Closes').catch(() => {});

        // Re-enable FK checks
        await conn.query('SET FOREIGN_KEY_CHECKS = 1');

        await conn.commit();
        res.json({ message: 'All transactional data has been cleared. Products and users are preserved.' });
    } catch (err) {
        await conn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
        await conn.rollback().catch(() => {});
        console.error('Reset error:', err);
        res.status(500).json({ message: 'Reset failed: ' + err.message });
    } finally {
        conn.release();
    }
});

// POST /api/admin/test-alert — sends a test message to the Telegram group
router.post('/test-alert', async (req, res) => {
    const { notify, isConfigured } = require('../utils/notify');
    if (!isConfigured()) {
        return res.status(400).json({ message: 'Telegram is not set up on the POS. Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Vercel.' });
    }
    const result = await notify('<b>POS test alert</b>\nLow-stock, refund and day-close alerts will arrive here.');
    if (!result.ok) return res.status(502).json({ message: 'Telegram did not accept the message: ' + (result.errors || [result.error]).join('; ') });
    res.json({ message: 'Test alert sent. Check the Telegram group.' });
});

module.exports = router;
