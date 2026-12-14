const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { syncStockToWebsite } = require('../utils/websiteSync');

function syncAllowed(req) {
    const secret = process.env.POS_SYNC_SECRET;
    const ok = !secret || req.get('x-sync-secret') === secret;
    if (!ok) {
        console.error(`[WEB ORDER] Rejected ${req.method} ${req.originalUrl}: x-sync-secret does not match POS_SYNC_SECRET. ` +
            'Set the same POS_SYNC_SECRET on ronin-website and this project, then redeploy both.');
    }
    return ok;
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


function normalizePhone(value) {
    const digits = String(value || '').replace(/\D+/g, '');
    if (!digits) return null;
    // Ghana: store +233XXXXXXXXX and 0XXXXXXXXX the same way.
    if (digits.startsWith('233') && digits.length === 12) return `0${digits.slice(3)}`;
    return digits;
}

function normalizeEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return email && email.includes('@') ? email : null;
}

// Website buyers are saved to POS Customers so staff can recognise repeat
// buyers and give loyalty discounts. Match on phone first, then email.
async function upsertCustomer(conn, customer = {}, total = 0) {
    const name = String(customer.name || '').trim() || 'Website Customer';
    const rawPhone = customer.phone ? String(customer.phone).trim() : null;
    const phone = normalizePhone(rawPhone);
    const email = normalizeEmail(customer.email);
    const address = customer.address || null;
    const points = Math.max(0, Math.floor(toMoney(total) / 10));

    let rows = [];
    if (phone) {
        [rows] = await conn.query(
            'SELECT customer_id FROM Customers WHERE phone IN (?, ?) LIMIT 1 FOR UPDATE',
            [phone, rawPhone]
        );
    }
    if (!rows.length && email) {
        [rows] = await conn.query(
            'SELECT customer_id FROM Customers WHERE LOWER(email) = ? LIMIT 1 FOR UPDATE',
            [email]
        );
    }

    if (rows.length) {
        const customerId = rows[0].customer_id;
        await conn.query(
            `UPDATE Customers
             SET name = CASE WHEN name IS NULL OR name = '' OR name = 'Website Customer' THEN ? ELSE name END,
                 phone = COALESCE(phone, ?),
                 email = COALESCE(email, ?),
                 address = COALESCE(?, address),
                 loyalty_points = COALESCE(loyalty_points, 0) + ?
             WHERE customer_id = ?`,
            [name, phone, email, address, points, customerId]
        );
        return { customerId, created: false, points };
    }

    let result;
    try {
        [result] = await conn.query(
            `INSERT INTO Customers (name, phone, email, address, loyalty_points, source)
             VALUES (?, ?, ?, ?, ?, 'website')`,
            [name, phone, email, address, points]
        );
    } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
        [result] = await conn.query(
            `INSERT INTO Customers (name, phone, email, address, loyalty_points)
             VALUES (?, ?, ?, ?, ?)`,
            [name, phone, email, address, points]
        );
    }
    return { customerId: result.insertId, created: true, points };
}

async function findProduct(conn, item, { lock = true, link = true } = {}) {
    const forUpdate = lock ? ' FOR UPDATE' : '';
    const websiteProductId = item.websiteProductId || item.productId || item.product;
    const itemName = item.name || item.productName || '';

    if (websiteProductId) {
        const [byWebsiteId] = await conn.query(
            `SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE website_product_id = ? LIMIT 1${forUpdate}`,
            [websiteProductId]
        );
        if (byWebsiteId.length) return byWebsiteId[0];
    }

    const [exact] = await conn.query(
        `SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE LOWER(product_name) = LOWER(?) AND product_name NOT LIKE '[ARCHIVED]%' LIMIT 1${forUpdate}`,
        [itemName]
    );
    if (exact.length) {
        if (link) await linkWebsiteProductId(conn, exact[0], websiteProductId);
        return exact[0];
    }

    const baseName = String(itemName || '').replace(/\s*\(\d+-?pack\)/i, '').trim();
    if (!baseName) return null;

    const normalizedItemName = normalizeName(baseName);
    const [candidates] = await conn.query(
        `SELECT product_id, product_name, quantity, website_product_id FROM Products
         WHERE product_name NOT LIKE '[ARCHIVED]%' AND (
               LOWER(product_name) = LOWER(?)
            OR LOWER(product_name) LIKE LOWER(CONCAT('%', ?, '%'))
            OR LOWER(?) LIKE LOWER(CONCAT('%', product_name, '%')))
         ${forUpdate}`,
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
        // Only fall back to a loose match when it is unambiguous.
        || (candidates.length === 1 ? candidates[0] : null);

    if (link) await linkWebsiteProductId(conn, product, websiteProductId);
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

// POST /api/web-orders/check-stock
// The website calls this right before opening Paystack. It reads live POS
// stock (never a cached copy) and matches products the same way an order
// is matched, so a sold-out item is refused before the customer pays.
// Body: { items: [{ websiteProductId|id, name, qty|quantity }] }
router.post('/check-stock', async (req, res) => {
    if (!syncAllowed(req)) {
        return res.status(401).json({ message: 'Invalid sync secret.' });
    }
    res.set('Cache-Control', 'no-store');

    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ message: 'No items to check.' });

    try {
        const needed = new Map();
        const results = [];
        for (const item of items) {
            const lookup = {
                websiteProductId: item.websiteProductId || item.id || item._id || item.product,
                name: item.name || item.productName || ''
            };
            const quantity = toQuantity(item.qty ?? item.quantity);
            const product = await findProduct(db, lookup, { lock: false, link: false });
            if (!product) {
                results.push({ name: lookup.name, websiteProductId: lookup.websiteProductId || null, found: false, available: 0, requested: quantity, ok: false });
                continue;
            }
            const total = (needed.get(product.product_id) || 0) + quantity;
            needed.set(product.product_id, total);
            const available = Math.max(0, Number(product.quantity) || 0);
            results.push({
                name: lookup.name || product.product_name,
                websiteProductId: lookup.websiteProductId || null,
                posProductId: product.product_id,
                found: true,
                available,
                requested: quantity,
                ok: available >= total
            });
        }

        const problem = results.find(r => !r.ok);
        if (problem) {
            const message = !problem.found
                ? `"${problem.name}" is not available right now.`
                : problem.available <= 0
                    ? `Sorry, "${problem.name}" just sold out.`
                    : `Sorry, only ${problem.available} left in stock for "${problem.name}". Please reduce your quantity.`;
            return res.status(409).json({ ok: false, message, available: problem.available, remaining: problem.available, items: results });
        }
        res.json({ ok: true, message: 'Stock is available.', items: results });
    } catch (err) {
        console.error('[WEB ORDER CHECK-STOCK]', err);
        res.status(500).json({ message: 'Could not check stock.' });
    }
});

// POST /api/web-orders
// Called by the website only after Paystack confirms the payment.
// A paid order is always recorded: the money is already taken, so a missing
// product or a stock shortfall is flagged for staff ("Needs Review") instead
// of throwing the whole order away and leaving POS stock untouched.
router.post('/', async (req, res) => {
    if (!syncAllowed(req)) {
        return res.status(401).json({ message: 'Invalid sync secret.' });
    }

    const {
        website_order_id,
        customer = {},
        items = [],
        total,
        subtotal,
        discountTotal,
        paymentStatus,
        paymentRef
    } = req.body;

    if (!website_order_id || !Array.isArray(items) || !items.length) {
        return res.status(400).json({ message: 'Order data missing.' });
    }

    if (paymentStatus !== 'paid') {
        return res.status(202).json({ message: 'Unpaid web order ignored by POS stock.' });
    }

    const conn = await db.getConnection();
    const stockAdjustments = new Map();
    const notes = [];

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
        const { customerId } = await upsertCustomer(conn, customer, orderTotal);

        const [orderResult] = await conn.query(
            `INSERT INTO Web_Orders
                (website_order_id, customer_name, customer_phone, customer_email, customer_address, total_amount, status, payment_ref)
             VALUES (?, ?, ?, ?, ?, ?, 'Confirmed', ?)`,
            [
                website_order_id,
                customer.name || null,
                customer.phone || null,
                normalizeEmail(customer.email),
                customer.address || null,
                orderTotal,
                paymentRef || null
            ]
        );
        const posOrderId = orderResult.insertId;

        let saleResult;
        try {
            [saleResult] = await conn.query(
                `INSERT INTO Sales (user_id, customer_id, subtotal, discount_amount, total_amount, payment_method, website_order_id)
                 VALUES (NULL, ?, ?, ?, ?, 'web_paystack', ?)`,
                [customerId, subtotal !== undefined ? toMoney(subtotal) : null, toMoney(discountTotal), orderTotal, website_order_id]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            [saleResult] = await conn.query(
                `INSERT INTO Sales (user_id, customer_id, total_amount, payment_method, website_order_id)
                 VALUES (NULL, ?, ?, 'web_paystack', ?)`,
                [customerId, orderTotal, website_order_id]
            );
        }
        const saleId = saleResult.insertId;

        for (const item of items) {
            const quantity = toQuantity(item.quantity ?? item.qty);
            const price = toMoney(item.price ?? item.unitPrice);
            const itemName = item.name || item.productName || 'Unknown item';
            if (!quantity) continue;

            await conn.query(
                `INSERT INTO Web_Order_Items (order_id, product_name, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [posOrderId, itemName, quantity, price]
            );

            const product = await findProduct(conn, item);
            if (!product) {
                notes.push(`"${itemName}" x${quantity} is not linked to a POS product. Deduct it manually.`);
                continue;
            }

            // Track projected stock across multiple items that map to the same product.
            const alreadyDeducted = stockAdjustments.get(product.product_id)?.qty || 0;
            const projectedStock = Math.max(0, Number(product.quantity) - alreadyDeducted);
            const deduct = Math.min(quantity, projectedStock);
            if (deduct < quantity) {
                notes.push(`"${product.product_name}": ordered ${quantity}, only ${projectedStock} in stock. Short by ${quantity - deduct}.`);
            }

            await conn.query(
                `INSERT INTO Sales_Items (sale_id, product_id, quantity, price)
                 VALUES (?, ?, ?, ?)`,
                [saleId, product.product_id, quantity, price]
            );

            if (deduct > 0) {
                await conn.query(
                    `INSERT INTO Inventory (product_id, adjustment, reason)
                     VALUES (?, ?, ?)`,
                    [product.product_id, -deduct, `Website order #${website_order_id}`]
                );
            }

            stockAdjustments.set(product.product_id, {
                name: product.product_name,
                websiteProductId: product.website_product_id || item.websiteProductId || null,
                qty: alreadyDeducted + deduct
            });
        }

        // Batch update product stock once for all items.
        const productIds = Array.from(stockAdjustments.keys()).filter(id => stockAdjustments.get(id).qty > 0);
        if (productIds.length) {
            const cases = productIds.map(() => 'WHEN ? THEN GREATEST(0, quantity - ?)').join(' ');
            const caseParams = productIds.flatMap(id => [id, stockAdjustments.get(id).qty]);
            await conn.query(
                `UPDATE Products
                 SET quantity = CASE product_id ${cases} ELSE quantity END
                 WHERE product_id IN (?)`,
                [...caseParams, productIds]
            );
        }

        if (notes.length) {
            const noteText = notes.join(' ');
            await conn.query(
                "UPDATE Web_Orders SET status = 'Needs Review', sync_notes = ? WHERE order_id = ?",
                [noteText.slice(0, 2000), posOrderId]
            ).catch(() => conn.query("UPDATE Web_Orders SET status = 'Needs Review' WHERE order_id = ?", [posOrderId]));
            console.warn(`[WEB ORDER ${website_order_id}] needs review: ${noteText}`);
        }

        await insertPayment(conn, saleId, orderTotal, paymentRef);

        await conn.commit();

        // Push the new stock levels back to the website, and also return them so
        // the website can update itself even if that push is slow or fails.
        let stockLevels = [];
        if (productIds.length) {
            const [products] = await db.query(
                `SELECT product_id, product_name, quantity, website_product_id
                 FROM Products
                 WHERE product_id IN (?)`,
                [productIds]
            );
            stockLevels = products.map(prod => ({
                posProductId: prod.product_id,
                name: prod.product_name,
                websiteProductId: prod.website_product_id || null,
                quantity: Number(prod.quantity) || 0
            }));
            for (const prod of products) {
                syncStockToWebsite(prod.product_name, prod.quantity, prod.website_product_id, prod.product_id);
            }
            // Capped so the website's sync call (6 s timeout) is never held up by Telegram.
            await Promise.race([require('../utils/stockAlerts').checkLowStock(productIds), new Promise(r => setTimeout(r, 2500))]);
        }

        res.json({
            message: notes.length ? 'Paid web order recorded; some items need review.' : 'Paid web order recorded as POS sale.',
            pos_order_id: posOrderId,
            sale_id: saleId,
            customer_id: customerId,
            needs_review: notes.length > 0,
            notes,
            stock: stockLevels
        });
    } catch (err) {
        await conn.rollback().catch(() => {});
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
        const status = req.query.status ? String(req.query.status) : null;
        const [orders] = await db.query(
            `SELECT * FROM Web_Orders ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 500`,
            status ? [status] : []
        );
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
    const allowed = ['Pending', 'Confirmed', 'Needs Review', 'Resolved', 'Cancelled', 'Delivered'];
    if (!allowed.includes(status)) {
        return res.status(400).json({ message: `Status must be one of: ${allowed.join(', ')}.` });
    }
    try {
        await db.query('UPDATE Web_Orders SET status = ? WHERE order_id = ?', [status, req.params.id]);
        res.json({ message: 'Status updated.' });
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
