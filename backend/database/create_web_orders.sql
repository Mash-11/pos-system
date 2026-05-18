USE defaultdb;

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

CREATE TABLE IF NOT EXISTS Web_Order_Items (
    item_id INT AUTO_INCREMENT PRIMARY KEY,
    order_id INT NOT NULL,
    product_name VARCHAR(255) NOT NULL,
    quantity INT NOT NULL,
    price DECIMAL(10,2) NOT NULL,
    FOREIGN KEY (order_id) REFERENCES Web_Orders(order_id)
);
