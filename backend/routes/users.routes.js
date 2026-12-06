const express = require('express');
const router  = express.Router();
const bcrypt  = require('bcryptjs');
const db      = require('../config/db');
const { requireRole } = require('../middleware/auth');

const adminOnly = requireRole('admin');
const ROLES = ['admin', 'manager', 'cashier'];

// GET all users — admin only
router.get('/', adminOnly, async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT user_id, username, role, created_at FROM Users ORDER BY created_at DESC'
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST add user — admin only
router.post('/', adminOnly, async (req, res) => {
    const { username, password, role } = req.body;
    if (!username || !password || !role) {
        return res.status(400).json({ message: 'All fields are required.' });
    }
    if (!ROLES.includes(role)) {
        return res.status(400).json({ message: 'Role must be admin, manager or cashier.' });
    }
    if (String(password).length < 6) {
        return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    }
    try {
        const hash = await bcrypt.hash(password, 10);
        const [result] = await db.query(
            'INSERT INTO Users (username, password_hash, role) VALUES (?, ?, ?)',
            [username, hash, role]
        );
        res.json({ user_id: result.insertId, message: 'User created.' });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ message: 'Username already exists.' });
        }
        res.status(500).json({ message: 'Server error.' });
    }
});

// DELETE user — admin only
router.delete('/:id', adminOnly, async (req, res) => {
    if (Number(req.params.id) === Number(req.user.user_id)) {
        return res.status(400).json({ message: 'You cannot delete your own account.' });
    }
    try {
        await db.query('DELETE FROM Users WHERE user_id = ?', [req.params.id]);
        res.json({ message: 'User deleted.' });
    } catch (err) {
        if (err.code === 'ER_ROW_IS_REFERENCED_2') {
            return res.status(400).json({ message: 'Cannot delete this user because they have processed sales. Please reassign or disable the user instead.' });
        }
        res.status(500).json({ message: 'Server error.' });
    }
});
// POST change password — any logged in user
router.post('/change-password', async (req, res) => {
    const { current_password, new_password } = req.body;
    // Staff can only change their own password; the user id comes from the login token.
    const user_id = req.user.user_id;

    if (!current_password || !new_password) {
        return res.status(400).json({ message: 'All fields are required.' });
    }
    if (String(new_password).length < 6) {
        return res.status(400).json({ message: 'New password must be at least 6 characters.' });
    }

    try {
        const [rows] = await db.query(
            'SELECT * FROM Users WHERE user_id = ?', [user_id]
        );

        if (!rows.length) {
            return res.status(404).json({ message: 'User not found.' });
        }

        const user  = rows[0];
        const match = await bcrypt.compare(current_password, user.password_hash);

        if (!match) {
            return res.status(401).json({ message: 'Current password is incorrect.' });
        }

        const newHash = await bcrypt.hash(new_password, 10);
        await db.query(
            'UPDATE Users SET password_hash = ? WHERE user_id = ?',
            [newHash, user_id]
        );

        res.json({ message: 'Password changed successfully.' });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;