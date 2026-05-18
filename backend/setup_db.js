const mysql = require('mysql2/promise');
require('dotenv').config();

async function run() {
    const conn = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME || 'defaultdb',
        port: parseInt(process.env.DB_PORT) || 21762,
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined
    });

    console.log("Connected to Aiven.");

    await conn.query(`
        CREATE TABLE IF NOT EXISTS Web_Orders (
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
        );
    `);

    await conn.query(`
        CREATE TABLE IF NOT EXISTS Web_Order_Items (
            item_id INT AUTO_INCREMENT PRIMARY KEY,
            order_id INT NOT NULL,
            product_name VARCHAR(150) NOT NULL,
            quantity INT NOT NULL,
            price DECIMAL(10,2) NOT NULL,
            FOREIGN KEY (order_id) REFERENCES Web_Orders(order_id)
        );
    `);

    console.log("Tables created successfully.");
    await conn.end();
}

run().catch(console.error);
