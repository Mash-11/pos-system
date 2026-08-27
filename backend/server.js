const express = require('express');
const cors = require('cors');
require('dotenv').config();

const db = require('./config/db');
const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static('../frontend'));

async function runMigration(sql, ignoredCodes = []) {
    try {
        await db.query(sql);
    } catch (err) {
        if (!ignoredCodes.includes(err.code)) {
            console.error('[SCHEMA] Migration failed:', err.message);
        }
    }
}

async function ensureRuntimeSchema() {
    await runMigration('ALTER TABLE Products ADD COLUMN image LONGTEXT NULL', ['ER_DUP_FIELDNAME']);
    await runMigration('ALTER TABLE Products MODIFY COLUMN image LONGTEXT NULL', ['ER_BAD_FIELD_ERROR']);
    await runMigration('ALTER TABLE Products MODIFY COLUMN product_name VARCHAR(255) NOT NULL', ['ER_BAD_FIELD_ERROR']);
    await runMigration('ALTER TABLE Products ADD COLUMN website_product_id VARCHAR(100) NULL', ['ER_DUP_FIELDNAME']);
    await runMigration('CREATE UNIQUE INDEX idx_products_website_product_id ON Products (website_product_id)', ['ER_DUP_KEYNAME', 'ER_DUP_ENTRY']);
    await runMigration('ALTER TABLE Sales ADD COLUMN website_order_id VARCHAR(100) NULL', ['ER_DUP_FIELDNAME']);
    await runMigration('CREATE UNIQUE INDEX idx_sales_website_order_id ON Sales (website_order_id)', ['ER_DUP_KEYNAME', 'ER_DUP_ENTRY']);
    await runMigration('ALTER TABLE Payments ADD COLUMN reference VARCHAR(150) NULL', ['ER_DUP_FIELDNAME']);
    await runMigration(`CREATE TABLE IF NOT EXISTS Web_Orders (
        order_id INT AUTO_INCREMENT PRIMARY KEY,
        website_order_id VARCHAR(100) NOT NULL UNIQUE,
        customer_name VARCHAR(150),
        customer_phone VARCHAR(50),
        customer_email VARCHAR(150),
        customer_address TEXT,
        total_amount DECIMAL(10,2) NOT NULL,
        status VARCHAR(50) DEFAULT 'Pending',
        payment_ref VARCHAR(150),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    await runMigration(`CREATE TABLE IF NOT EXISTS Web_Order_Items (
        item_id INT AUTO_INCREMENT PRIMARY KEY,
        order_id INT NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        price DECIMAL(10,2) NOT NULL,
        FOREIGN KEY (order_id) REFERENCES Web_Orders(order_id)
    )`);
    await runMigration('ALTER TABLE Web_Orders ADD COLUMN customer_email VARCHAR(150) NULL', ['ER_DUP_FIELDNAME', 'ER_NO_SUCH_TABLE']);
    await runMigration('ALTER TABLE Web_Orders ADD COLUMN payment_ref VARCHAR(150) NULL', ['ER_DUP_FIELDNAME', 'ER_NO_SUCH_TABLE']);
    await runMigration('ALTER TABLE Web_Order_Items MODIFY COLUMN product_name VARCHAR(255) NOT NULL', ['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE']);
}

// Schema migrations run once per cold start (not per-request).
// schemaReady is a Promise resolved before the first request is served.
let _schemaReady = null;
function getSchemaReady() {
    if (!_schemaReady) {
        _schemaReady = db.query('SELECT 1')
            .then(() => {
                console.log('Database connected successfully');
                // ensureRuntimeSchema removed to prevent locks
            })
            .catch(err => {
                console.error('Database connection failed:', err);
                _schemaReady = null; // allow retry on next request
                throw err;
            });
    }
    return _schemaReady;
}

app.use(async (req, res, next) => {
    try {
        await getSchemaReady();
        next();
    } catch (err) {
        res.status(500).json({ message: 'Database schema is not ready.' });
    }
});

app.get('/api/health', (req, res) => {
    res.json({ message: 'POS server is running!' });
});

app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/products', require('./routes/products.routes'));
app.use('/api/sales', require('./routes/sales.routes'));
app.use('/api/inventory', require('./routes/inventory.routes'));
app.use('/api/customers', require('./routes/customers.routes'));
app.use('/api/reports', require('./routes/reports.routes'));
app.use('/api/users', require('./routes/users.routes'));
app.use('/api/admin', require('./routes/admin.routes'));
app.use('/api/web-orders', require('./routes/webOrders.routes'));
app.use('/uploads', express.static('../frontend/uploads'));

const PORT = process.env.PORT || 4000;
if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
    });
}

module.exports = app;

