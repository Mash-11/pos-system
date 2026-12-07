const express = require('express');
const path = require('path');
const cors = require('cors');
require('dotenv').config();

const db = require('./config/db');
const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, '../frontend'), { maxAge: '1h' }));

const { ensureSchema } = require('./utils/schema');
const { requireAuth, requireRole, requireRoleFor } = require('./middleware/auth');

// Connect once per cold start, then make sure the tables/columns the website
// sync depends on exist. The schema check is a cheap information_schema read
// and only runs an ALTER when something is genuinely missing.
let _schemaReady = null;
function getSchemaReady() {
    if (!_schemaReady) {
        _schemaReady = db.query('SELECT 1')
            .then(() => ensureSchema().catch(err => {
                console.error('[SCHEMA] Check failed:', err.message);
            }))
            .catch(err => {
                console.error('Database connection failed:', err);
                _schemaReady = null; // allow retry on next request
                throw err;
            });
    }
    return _schemaReady;
}

app.use('/api', async (req, res, next) => {
    try {
        await getSchemaReady();
        next();
    } catch (err) {
        res.status(503).json({ message: 'Database is not reachable right now. Please try again shortly.' });
    }
});

// Stock changes are pushed to the website (live stock and restock emails).
// Hold every write reply until those pushes finish, because Vercel freezes the
// function the moment it responds and the push would otherwise be lost.
const { flushSyncsNow } = require('./utils/websiteSync');
app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const sendJson = res.json.bind(res);
    res.json = (body) => {
        flushSyncsNow().catch(() => {}).finally(() => sendJson(body));
        return res;
    };
    next();
});

app.get('/api/health', (req, res) => {
    res.json({ message: 'POS server is running!' });
});

// Every API route below needs a staff login unless it is listed as public
// in middleware/auth.js (login, health, website stock feeds, sync endpoints).
app.use('/api', requireAuth);

const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE'];
app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/products', requireRoleFor(WRITE, 'admin', 'manager'), require('./routes/products.routes'));
app.use('/api/sales', require('./routes/sales.routes'));
app.use('/api/inventory', requireRoleFor(WRITE, 'admin', 'manager'), require('./routes/inventory.routes'));
app.use('/api/customers', requireRoleFor(['DELETE'], 'admin', 'manager'), require('./routes/customers.routes'));
app.use('/api/reports', requireRole('admin', 'manager'), require('./routes/reports.routes'));
app.use('/api/users', require('./routes/users.routes'));
app.use('/api/admin', requireRole('admin'), require('./routes/admin.routes'));
app.use('/api/closes', require('./routes/closes.routes'));
app.use('/api/web-orders', requireRole('admin', 'manager'), require('./routes/webOrders.routes'));

app.use('/api', (req, res) => res.status(404).json({ message: 'Not found.' }));
app.use('/uploads', express.static(path.join(__dirname, '../frontend/uploads'), { maxAge: '30d', immutable: true }));

const PORT = process.env.PORT || 4000;
if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
}

module.exports = app;

