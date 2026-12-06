const db = require('../config/db');

// Lightweight, lock-free schema check.
// One information_schema read per cold start tells us exactly what is missing,
// and an ALTER only runs when something really is missing. This replaces the old
// "run every ALTER on every cold start" approach that was disabled because of locks,
// which in turn left production without the columns the website sync relies on.

const TABLES = {
    Web_Orders: `CREATE TABLE IF NOT EXISTS Web_Orders (
        order_id INT AUTO_INCREMENT PRIMARY KEY,
        website_order_id VARCHAR(100) NOT NULL UNIQUE,
        customer_name VARCHAR(150),
        customer_phone VARCHAR(50),
        customer_email VARCHAR(150),
        customer_address TEXT,
        total_amount DECIMAL(10,2) NOT NULL,
        status VARCHAR(50) DEFAULT 'Pending',
        payment_ref VARCHAR(150),
        sync_notes TEXT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    Web_Order_Items: `CREATE TABLE IF NOT EXISTS Web_Order_Items (
        item_id INT AUTO_INCREMENT PRIMARY KEY,
        order_id INT NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        price DECIMAL(10,2) NOT NULL,
        FOREIGN KEY (order_id) REFERENCES Web_Orders(order_id)
    )`
};

const COLUMNS = [
    ['Products', 'image', 'ALTER TABLE Products ADD COLUMN image LONGTEXT NULL'],
    ['Products', 'website_product_id', 'ALTER TABLE Products ADD COLUMN website_product_id VARCHAR(100) NULL'],
    ['Products', 'low_stock_threshold', 'ALTER TABLE Products ADD COLUMN low_stock_threshold INT NULL'],
    ['Sales', 'website_order_id', 'ALTER TABLE Sales ADD COLUMN website_order_id VARCHAR(100) NULL'],
    ['Sales', 'subtotal', 'ALTER TABLE Sales ADD COLUMN subtotal DECIMAL(10,2) NULL'],
    ['Sales', 'discount_amount', 'ALTER TABLE Sales ADD COLUMN discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0'],
    ['Payments', 'reference', 'ALTER TABLE Payments ADD COLUMN reference VARCHAR(150) NULL'],
    ['Customers', 'created_at', 'ALTER TABLE Customers ADD COLUMN created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP'],
    ['Customers', 'source', "ALTER TABLE Customers ADD COLUMN source VARCHAR(20) NULL DEFAULT 'in_store'"],
    ['Customers', 'notes', 'ALTER TABLE Customers ADD COLUMN notes TEXT NULL'],
    ['Web_Orders', 'customer_email', 'ALTER TABLE Web_Orders ADD COLUMN customer_email VARCHAR(150) NULL'],
    ['Web_Orders', 'payment_ref', 'ALTER TABLE Web_Orders ADD COLUMN payment_ref VARCHAR(150) NULL'],
    ['Web_Orders', 'sync_notes', 'ALTER TABLE Web_Orders ADD COLUMN sync_notes TEXT NULL']
];

const INDEXES = [
    ['Products', 'idx_products_website_product_id', 'CREATE UNIQUE INDEX idx_products_website_product_id ON Products (website_product_id)'],
    ['Sales', 'idx_sales_website_order_id', 'CREATE UNIQUE INDEX idx_sales_website_order_id ON Sales (website_order_id)'],
    ['Sales', 'idx_sales_date', 'CREATE INDEX idx_sales_date ON Sales (date)'],
    ['Inventory', 'idx_inventory_date', 'CREATE INDEX idx_inventory_date ON Inventory (date)'],
    ['Customers', 'idx_customers_phone', 'CREATE INDEX idx_customers_phone ON Customers (phone)'],
    ['Customers', 'idx_customers_email', 'CREATE INDEX idx_customers_email ON Customers (email)']
];

async function run(sql, label) {
    try {
        await db.query(sql);
        console.log(`[SCHEMA] Applied: ${label}`);
    } catch (err) {
        // Duplicate data can block a UNIQUE index; log it but keep the app running.
        console.error(`[SCHEMA] Could not apply ${label}:`, err.message);
    }
}

async function ensureSchema() {
    const [tables] = await db.query(
        'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    const tableSet = new Set(tables.map(r => r.t.toLowerCase()));

    for (const [name, sql] of Object.entries(TABLES)) {
        if (!tableSet.has(name.toLowerCase())) {
            await run(sql, `table ${name}`);
            tableSet.add(name.toLowerCase());
        }
    }

    const [columns] = await db.query(
        'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()'
    );
    const columnSet = new Set(columns.map(r => `${r.t}.${r.c}`.toLowerCase()));
    for (const [table, column, sql] of COLUMNS) {
        if (tableSet.has(table.toLowerCase()) && !columnSet.has(`${table}.${column}`.toLowerCase())) {
            await run(sql, `${table}.${column}`);
        }
    }

    const [indexes] = await db.query(
        'SELECT DISTINCT TABLE_NAME AS t, INDEX_NAME AS i, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()'
    );
    const indexNames = new Set(indexes.map(r => `${r.t}.${r.i}`.toLowerCase()));
    // Skip if any index already covers the column as its key (e.g. a UNIQUE created in schema.sql).
    const indexedColumns = new Set(indexes.map(r => `${r.t}.${r.c}`.toLowerCase()));
    for (const [table, name, sql] of INDEXES) {
        const column = sql.match(/\(([^)]+)\)/)[1].trim();
        if (!tableSet.has(table.toLowerCase())) continue;
        if (indexNames.has(`${table}.${name}`.toLowerCase())) continue;
        if (indexedColumns.has(`${table}.${column}`.toLowerCase())) continue;
        await run(sql, `index ${name}`);
    }
}

module.exports = { ensureSchema };
