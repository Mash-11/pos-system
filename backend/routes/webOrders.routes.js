const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { syncStockToWebsite } = require('../utils/websiteSync');

function syncAllowed(req) {
    const secret = process.env.POS_SYNC_SECRET;
    return !secret || req.get('x-sync-secret') === secret;
}

function toMoney(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function toQuantity(value) {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeName(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/&/g, 'and')
        // remove common pack/variant suffixes
        .replace(/\s*\(\s*\d+\s*-?\s*pack\s*\)/gi, '')
        .replace(/\s*\(\s*\d+\s*\)/g, '')
        .replace(/\s*\bpack\b\s*\d*/gi, '')
        // punctuation/spacing normalization
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}


async function upsertCustomer(conn, customer = {}, total = 0) {
    const name = customer.name || 'Website Customer';
    const phone = customer.phone || null;
    const email = customer.email || null;
    const address = customer.address || null;
    const points = Math.max(0, Math.floor(toMoney(total) / 10));

    let rows = [];
    if (phone || email) {
        [rows] = await conn.query(
            `SELECT customer_id FROM Customers
             WHERE (? IS NOT NULL AND phone = ?)
                OR (? IS NOT NULL AND email = ?)
             LIMIT 1`,
            [phone, phone, email, email]
        );
    }

    if (rows.length) {
        const customerId = rows[0].customer_id;
        await conn.query(
            `UPDATE Customers
             SET name = ?,
                 phone = COALESCE(?, phone),
                 email = COALESCE(?, email),
                 address = COALESCE(?, address),
                 loyalty_points = loyalty_points + ?
             WHERE customer_id = ?`,
            [name, phone, email, address, points, customerId]
        );
        return customerId;
    }

    const [result] = await conn.query(
        `INSERT INTO Customers (name, phone, email, address, loyalty_points)
         VALUES (?, ?, ?, ?, ?)`,
        [name, phone, email, address, points]
    );
    return result.insertId;
}

async function findProduct(conn, item) {
    const websiteProductId = item.websiteProductId || item.productId || item.product;
    const itemName = item.name || item.productName || '';

    if (websiteProductId) {
        const [byWebsiteId] = await conn.query(
            'SELECT product_id, product_name, quantity FROM Products WHERE website_product_id = ? LIMIT 1 FOR UPDATE',
            [websiteProductId]
        );
        if (byWebsiteId.length) return byWebsiteId[0];
    }

    const [exact] = await conn.query(
        'SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE LOWER(product_name) = LOWER(?) LIMIT 1 FOR UPDATE',
        [itemName]
    );
    if (exact.length) {
        await linkWebsiteProductId(conn, exact[0], websiteProductId);
        return exact[0];
    }

    const baseName = String(itemName || '').replace(/\s*\(\d+-?pack\)/i, '').trim();
    if (!baseName) return null;

    const normalizedItemName = normalizeName(baseName);
    const [candidates] = await conn.query(
        `SELECT product_id, product_name, quantity, website_product_id FROM Products
         WHERE LOWER(product_name) = LOWER(?)
            OR LOWER(product_name) LIKE LOWER(CONCAT('%', ?, '%'))
            OR LOWER(?) LIKE LOWER(CONCAT('%', product_name, '%'))
         FOR UPDATE`,
        [baseName, baseName, baseName]
    );
    const product = candidates.find(row => normalizeName(row.product_name) === normalizedItemName)
        || candidates.find(row => {
            const normalizedProductName = normalizeName(row.product_name);
            return normalizedProductName && (
                normalizedItemName.includes(normalizedProductName)
                || normalizedProductName.includes(normalizedItemName)
            );
        })
        || candidates[0]
        || null;

    await linkWebsiteProductId(conn, product, websiteProductId);
    return product;
}

async function linkWebsiteProductId(conn, product, websiteProductId) {
    if (!product || !websiteProductId || product.website_product_id) return;

    try {
        await conn.query(
            'UPDATE Products SET website_product_id = ? WHERE product_id = ? AND website_product_id IS NULL',
            [websiteProductId, product.product_id]
        );
        product.website_product_id = websiteProductId;
    } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
}

async function insertPayment(conn, saleId, total, paymentRef) {
    try {
        await conn.query(
            `INSERT INTO Payments (sale_id, amount_paid, change_given, method, reference)
             VALUES (?, ?, 0, 'web_paystack', ?)`,
            [saleId, total, paymentRef || null]
        );
    } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        await conn.query(
            `INSERT INTO Payments (sale_id, amount_paid, change_given, method)
             VALUES (?, ?, 0, 'web_paystack')`,
            [saleId, total]
        );
    }
}

// POST /api/web-orders
// Called by the website only after Paystack confirms the payment.
router.post('/', async (req, res) => {
    if (!syncAllowed(req)) {
        return res.status(401).json({ message: 'Invalid sync secret.' });
    }

    const {
        website_order_id,
        customer = {},
        items = [],
        total,
        paymentStatus,
        paymentRef
    } = req.body;

    if (!website_order_id || !items.length) {
        return res.status(400).json({ message: 'Order data missing.' });
    }

    if (paymentStatus !== 'paid') {
        return res.status(202).json({ message: 'Unpaid web order ignored by POS stock.' });
    }

    const conn = await db.getConnection();
    const stockAdjustments = new Map();

    try {
        await conn.beginTransaction();

        const [existingWebOrders] = await conn.query(
            'SELECT order_id FROM Web_Orders WHERE website_order_id = ? LIMIT 1',
            [website_order_id]
        );
        if (existingWebOrders.length) {
            await conn.rollback();
            return res.json({
                message: 'Web order already synced.',
                pos_order_id: existingWebOrders[0].order_id,
                duplicate: true
            });
        }

        const [existingSales] = await conn.query(
            'SELECT sale_id FROM Sales WHERE website_order_id = ? LIMIT 1',
            [website_order_id]
        );
        if (existingSales.length) {
            await conn.rollback();
            return res.json({
                message: 'Sale already exists for this website order.',
                sale_id: existingSales[0].sale_id,
                duplicate: true
            });
        }

        const orderTotal = toMoney(total);
        const customerId = await upsertCustomer(conn, customer, orderTotal);

        const [orderResult] = await conn.query(
            `INSERT INTO Web_Orders
                (website_order_id, customer_name, customer_phone, customer_email, customer_address, total_amount, status, payment_ref)
             VALUES (?, ?, ?, ?, ?, ?, 'Confirmed', ?)`,
            [
                website_order_id,
                customer.name || null,
                customer.phone || null,
                customer.email || null,
                customer.address || null,
                orderTotal,
                paymentRef || null
            ]
        );
        const posOrderId = orderResult.insertId;

        const [saleResult] = await conn.query(
            `INSERT INTO Sales (user_id, customer_id, total_amount, payment_method, website_order_id)
             VALUES (NULL, ?, ?, 'web_paystack', ?)`,
            [customerId, orderTotal, website_order_id]
        );
        const saleId = saleResult.insertId;

        for (const item of items) {
            const quantity = toQuantity(item.quantity);
            const price = toMoney(item.price);
            if (!quantity) continue;

            await conn.query(
                `INSERT INTO Web_Order_Items (order_id, product_name, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [posOrderId, item.name, quantity, price]
            );

            const product = await findProduct(conn, item);
            if (!product) {
                throw new Error(`Product "${item.name}" was not found in POS inventory.`);
            }

            // Track projected stock across multiple items that map to the same product.
            const alreadyDeducted = stockAdjustments.get(product.product_id)?.qty || 0;
            const projectedStock = Number(product.quantity) - alreadyDeducted;
            if (projectedStock < quantity) {
                throw new Error(`Not enough POS stock for "${product.product_name}".`);
            }

            await conn.query(
                `INSERT INTO Sales_Items (sale_id, product_id, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [saleId, product.product_id, quantity, price]
            );

            await conn.query(
                `INSERT INTO Inventory (product_id, adjustment, reason)
                 VALUES (?, ?, ?)`,
                [product.product_id, -quantity, `Website order #${website_order_id}`]
            );

            stockAdjustments.set(product.product_id, {
                name: product.product_name,
                qty: alreadyDeducted + quantity
            });
        }

        // Batch update product stock once for all items.
        const productIds = Array.from(stockAdjustments.keys());
        if (productIds.length) {
            const cases = productIds.map(() => 'WHEN ? THEN quantity - ?').join(' ');
            const caseParams = productIds.flatMap(id => [id, stockAdjustments.get(id).qty]);
            await conn.query(
                `UPDATE Products
                 SET quantity = CASE product_id ${cases} ELSE quantity END
                 WHERE product_id IN (?)`,
                [...caseParams, productIds]
            );
        }

        await insertPayment(conn, saleId, orderTotal, paymentRef);

        await conn.commit();

        // Sync updated stock levels to the website (fire-and-forget).
        if (productIds.length) {
            const [products] = await db.query(
                `SELECT product_name, quantity
                 FROM Products
                 WHERE product_id IN (?)`,
                [productIds]
            );
            for (const prod of products) {
                syncStockToWebsite(prod.product_name, prod.quantity);
            }
        }

        res.json({
            message: 'Paid web order recorded as POS sale.',
            pos_order_id: posOrderId,
            sale_id: saleId
        });
    } catch (err) {
        await conn.rollback();
        console.error('POS web order sync error:', err);
        res.status(500).json({ message: 'Sync failed.', error: err.message });
    } finally {
        conn.release();
    }
});

// Legacy read endpoints kept for debugging/admin audit.
// Bounded so an unmanaged audit query can't pull an ever-growing history.
router.get('/', async (req, res) => {
    try {
        const [orders] = await db.query('SELECT * FROM Web_Orders ORDER BY created_at DESC LIMIT 500');
        res.json(orders);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

router.get('/:id/items', async (req, res) => {
    try {
        const [items] = await db.query('SELECT * FROM Web_Order_Items WHERE order_id = ?', [req.params.id]);
        res.json(items);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

router.put('/:id/status', async (req, res) => {
    const { status } = req.body;
    try {
        await db.query('UPDATE Web_Orders SET status = ? WHERE order_id = ?', [status, req.params.id]);
        res.json({ message: 'Status updated.' });
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
