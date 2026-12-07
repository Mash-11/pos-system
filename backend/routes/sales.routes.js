const express = require('express');
const router  = express.Router();
const db      = require('../config/db');
const https   = require('https');
const { checkLowStock } = require('../utils/stockAlerts');
const { notify, escHtml, money } = require('../utils/notify');

// Verify Paystack payment
function verifyPaystack(reference) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.paystack.co',
            port: 443,
            path: `/transaction/verify/${encodeURIComponent(reference)}`,
            method: 'GET',
            headers: {
                Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
            }
        };

        const req = https.request(options, res => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
            });
        });

        req.on('error', reject);
        req.end();
    });
}

// POST /api/sales — create a new sale
// Prices and totals are recomputed from the database so the receipt, the
// stock deduction and the reports always agree, whatever the screen sent.
router.post('/', async (req, res) => {
    const { items, payment_method, discount, amount_paid,
            paystack_reference, customer_id } = req.body;
    const user_id = req.user.user_id;
    const method = String(payment_method || 'cash').toLowerCase();
    // Sales rung up while the terminal was offline arrive later with their own id
    // (client_ref) and time. They already happened, so they are never rejected for stock.
    const clientRef = /^[A-Za-z0-9_-]{8,64}$/.test(String(req.body.client_ref || '')) ? String(req.body.client_ref) : null;
    const offline = Boolean(req.body.offline && clientRef);
    let soldAt = null;
    if (offline && req.body.sold_at) {
        const t = new Date(req.body.sold_at);
        if (!isNaN(t) && t <= new Date(Date.now() + 5 * 60000) && t >= new Date(Date.now() - 14 * 86400000)) soldAt = t;
    }

    if (!items || !items.length) {
        return res.status(400).json({ message: 'No items in sale.' });
    }

    if (clientRef) {
        const [[existing]] = await db.query('SELECT sale_id, total_amount FROM Sales WHERE client_ref = ? LIMIT 1', [clientRef]).catch(() => [[]]);
        if (existing) {
            return res.json({ sale_id: existing.sale_id, total_amount: Number(existing.total_amount), duplicate: true, message: 'Sale already recorded.' });
        }
    }

    const discountPct = Math.min(100, Math.max(0, Number(discount) || 0));
    if (req.user.role === 'cashier' && discountPct > Number(process.env.CASHIER_MAX_DISCOUNT || 20)) {
        return res.status(403).json({ message: 'This discount needs a manager or admin.' });
    }

    let verification = null;
    if (method !== 'cash' && paystack_reference) {
        try {
            verification = await verifyPaystack(paystack_reference);
            if (!verification.data || verification.data.status !== 'success') {
                return res.status(400).json({ message: 'Payment verification failed.' });
            }
        } catch (err) {
            return res.status(400).json({ message: 'Could not verify payment.' });
        }
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        if (paystack_reference) {
            const [used] = await conn.query('SELECT payment_id FROM Payments WHERE reference = ? LIMIT 1', [paystack_reference])
                .catch(() => [[]]);
            if (used.length) {
                await conn.rollback();
                return res.status(409).json({ message: 'This payment reference has already been used for a sale.' });
            }
        }

        // Lock and validate stock inside the sale transaction. This prevents stale
        // POS screens and simultaneous checkouts from selling more than is on hand.
        const quantities = new Map();
        for (const item of items) {
            const productId = Number(item.product_id);
            const quantity = Number(item.quantity);
            if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
                await conn.rollback();
                return res.status(400).json({ message: 'Each sale item needs a valid product and whole-number quantity.' });
            }
            quantities.set(productId, (quantities.get(productId) || 0) + quantity);
        }
        const productIds = Array.from(quantities.keys()).sort((a, b) => a - b);
        const [lockedProducts] = await conn.query(
            'SELECT product_id, product_name, quantity, price FROM Products WHERE product_id IN (?) ORDER BY product_id FOR UPDATE',
            [productIds]
        );
        const byId = new Map(lockedProducts.map(product => [Number(product.product_id), product]));
        const stockNotes = [];
        for (const [productId, quantity] of quantities) {
            const product = byId.get(productId);
            if (!product) {
                await conn.rollback();
                return res.status(404).json({ message: 'A product in this sale no longer exists.' });
            }
            if (Number(product.quantity) < quantity && offline) {
                stockNotes.push(`${product.product_name}: sold ${quantity} offline, only ${product.quantity} were in stock`);
                continue;
            }
            if (Number(product.quantity) < quantity) {
                await conn.rollback();
                return res.status(409).json({
                    message: `Only ${product.quantity} of ${product.product_name} remain in stock. Refresh inventory and adjust the sale.`,
                    product_id: productId,
                    available: Number(product.quantity)
                });
            }
        }

        const round2 = n => Math.round(n * 100) / 100;
        const subtotal = round2(productIds.reduce((sum, id) => sum + Number(byId.get(id).price) * quantities.get(id), 0));
        const discountAmount = round2(subtotal * discountPct / 100);
        const total = round2(subtotal - discountAmount);

        if (verification) {
            const paid = Number(verification.data.amount || 0) / 100;
            if (paid + 0.01 < total) {
                await conn.rollback();
                return res.status(400).json({ message: 'The amount paid on Paystack is less than the sale total.' });
            }
        }

        const paidAmount = method === 'cash' ? Number(amount_paid) || total : total;
        if (method === 'cash' && paidAmount + 0.001 < total) {
            await conn.rollback();
            return res.status(400).json({ message: 'Amount received is less than the total.' });
        }
        const change = method === 'cash' ? round2(paidAmount - total) : 0;

        let customerId = Number(customer_id) || null;
        if (customerId) {
            const [[found]] = await conn.query('SELECT customer_id FROM Customers WHERE customer_id = ?', [customerId]);
            if (!found) customerId = null;
        }

        // 1. Insert sale
        const notes = [offline ? 'Recorded offline' : '', ...stockNotes].filter(Boolean).join('. ') || null;
        const [saleResult] = await conn.query(
            `INSERT INTO Sales (user_id, customer_id, subtotal, discount_amount, total_amount, payment_method, client_ref, notes, date)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()))`,
            [user_id, customerId, subtotal, discountAmount, total, method, clientRef, notes, soldAt]
        );
        const sale_id = saleResult.insertId;

        // 2. Insert sale items in one batch, at the database price
        const saleItems = productIds.map(id => [sale_id, id, quantities.get(id), byId.get(id).price]);
        await conn.query(
            `INSERT INTO Sales_Items (sale_id, product_id, quantity, price) VALUES ?`,
            [saleItems]
        );

        // 3. Deduct stock in one batch update and log the movement
        const cases = productIds.map(() => 'WHEN ? THEN quantity - ?').join(' ');
        const caseParams = productIds.flatMap(id => [id, quantities.get(id)]);
        await conn.query(
            `UPDATE Products
             SET quantity = GREATEST(0, CASE product_id ${cases} ELSE quantity END)
             WHERE product_id IN (?)`,
            [...caseParams, productIds]
        );
        await conn.query(
            'INSERT INTO Inventory (product_id, adjustment, reason) VALUES ?',
            [productIds.map(id => [id, -quantities.get(id), `POS sale #${sale_id}`])]
        );

        // 4. Insert payment
        try {
            await conn.query(
                `INSERT INTO Payments (sale_id, amount_paid, change_given, method, reference)
                 VALUES (?, ?, ?, ?, ?)`,
                [sale_id, paidAmount, change, method, paystack_reference || null]
            );
        } catch (err) {
            if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
            await conn.query(
                `INSERT INTO Payments (sale_id, amount_paid, change_given, method) VALUES (?, ?, ?, ?)`,
                [sale_id, paidAmount, change, method]
            );
        }

        // 5. Loyalty: 1 point per GHS 10 spent
        let pointsEarned = 0;
        if (customerId) {
            pointsEarned = Math.floor(total / 10);
            if (pointsEarned > 0) {
                await conn.query('UPDATE Customers SET loyalty_points = COALESCE(loyalty_points, 0) + ? WHERE customer_id = ?',
                    [pointsEarned, customerId]);
            }
        }

        await conn.commit();

        // 6. Sync updated stock levels to the website (fire-and-forget)
        try {
            const [products] = await db.query(
                `SELECT product_id, product_name, quantity, website_product_id
                 FROM Products
                 WHERE product_id IN (?)`,
                [productIds]
            );
            const { syncStockToWebsite } = require('../utils/websiteSync');
            for (const prod of products) {
                syncStockToWebsite(prod.product_name, prod.quantity, prod.website_product_id, prod.product_id);
            }
        } catch (syncErr) {
            console.error('Website sync error after sale:', syncErr);
        }
        await checkLowStock(productIds);

        res.json({
            sale_id,
            subtotal,
            discount_amount: discountAmount,
            total_amount: total,
            amount_paid: paidAmount,
            change_given: change,
            points_earned: pointsEarned,
            offline,
            stock_notes: stockNotes,
            items: productIds.map(id => ({
                product_id: id,
                product_name: byId.get(id).product_name,
                quantity: quantities.get(id),
                price: Number(byId.get(id).price)
            })),
            message: 'Sale completed successfully.'
        });

    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error(err);
        res.status(500).json({ message: 'Sale failed.' });
    } finally {
        conn.release();
    }
});

// GET /api/sales
// Optional filters: ?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=200
router.get('/', async (req, res) => {
    try {
        const where = [];
        const params = [];
        const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        if (isDate(req.query.from)) { where.push('s.date >= ?'); params.push(`${req.query.from} 00:00:00`); }
        if (isDate(req.query.to))   { where.push('s.date <= ?'); params.push(`${req.query.to} 23:59:59`); }
        const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
        params.push(limit);
        const [rows] = await db.query(
            `SELECT s.*, u.username, c.name AS customer_name, c.phone AS customer_phone
             FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             LEFT JOIN Customers c ON s.customer_id = c.customer_id
             ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
             ORDER BY s.date DESC LIMIT ?`,
            params
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});
// GET /api/sales/:id — get single sale with items
router.get('/:id', async (req, res) => {
    try {
        const [[sale]] = await db.query(
            `SELECT s.*, u.username, c.name AS customer_name, c.phone AS customer_phone,
                    p.amount_paid, p.change_given, p.reference AS payment_reference
             FROM Sales s
             LEFT JOIN Users u ON s.user_id = u.user_id
             LEFT JOIN Customers c ON s.customer_id = c.customer_id
             LEFT JOIN Payments p ON p.sale_id = s.sale_id
             WHERE s.sale_id = ?
             LIMIT 1`,
            [req.params.id]
        );

        if (!sale) {
            return res.status(404).json({ message: 'Sale not found.' });
        }

        const [items] = await db.query(
            `SELECT si.*, p.product_name,
                    COALESCE((SELECT SUM(ri.quantity) FROM Refund_Items ri JOIN Refunds r ON r.refund_id = ri.refund_id
                              WHERE r.sale_id = si.sale_id AND ri.product_id = si.product_id), 0) AS refunded_quantity
             FROM Sales_Items si
             LEFT JOIN Products p ON si.product_id = p.product_id
             WHERE si.sale_id = ?`,
            [req.params.id]
        );
        const [refunds] = await db.query(
            `SELECT r.refund_id, r.type, r.reason, r.amount, r.method, r.restocked, r.created_at, u.username
             FROM Refunds r LEFT JOIN Users u ON u.user_id = r.user_id
             WHERE r.sale_id = ? ORDER BY r.created_at`,
            [req.params.id]
        ).catch(() => [[]]);

        res.json({ sale, items, refunds });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST /api/sales/:id/refund
// Body: { type: 'refund' | 'void', reason, items: [{ product_id, quantity }], restock: true }
// A void reverses the whole sale. A refund can be part of it. Stock goes back on the
// shelf (unless restock is false, e.g. damaged goods), loyalty points are taken back,
// and every refund keeps who did it and why.
router.post('/:id/refund', async (req, res) => {
    if (!['admin', 'manager'].includes(req.user.role)) {
        return res.status(403).json({ message: 'Only a manager or admin can refund or void a sale.' });
    }
    const saleId = Number(req.params.id);
    const type = req.body.type === 'void' ? 'void' : 'refund';
    const reason = String(req.body.reason || '').trim().slice(0, 255);
    const restock = req.body.restock !== false;
    if (!reason) return res.status(400).json({ message: 'Give a reason for the refund.' });

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [[sale]] = await conn.query('SELECT * FROM Sales WHERE sale_id = ? FOR UPDATE', [saleId]);
        if (!sale) { await conn.rollback(); return res.status(404).json({ message: 'Sale not found.' }); }
        if (sale.status === 'voided' || sale.status === 'refunded') {
            await conn.rollback();
            return res.status(409).json({ message: 'This sale has already been fully refunded.' });
        }

        const [lines] = await conn.query(
            `SELECT si.product_id, si.quantity, si.price, p.product_name,
                    COALESCE((SELECT SUM(ri.quantity) FROM Refund_Items ri JOIN Refunds r ON r.refund_id = ri.refund_id
                              WHERE r.sale_id = si.sale_id AND ri.product_id = si.product_id), 0) AS refunded
             FROM Sales_Items si LEFT JOIN Products p ON p.product_id = si.product_id
             WHERE si.sale_id = ?`,
            [saleId]
        );
        const byProduct = new Map(lines.map(l => [Number(l.product_id), l]));

        let wanted;
        if (type === 'void') {
            wanted = lines.map(l => ({ product_id: Number(l.product_id), quantity: Number(l.quantity) - Number(l.refunded) }))
                .filter(w => w.quantity > 0);
        } else {
            wanted = (Array.isArray(req.body.items) ? req.body.items : [])
                .map(i => ({ product_id: Number(i.product_id), quantity: Number(i.quantity) }))
                .filter(i => Number.isInteger(i.quantity) && i.quantity > 0);
        }
        if (!wanted.length) { await conn.rollback(); return res.status(400).json({ message: 'Choose at least one item to refund.' }); }
        for (const w of wanted) {
            const line = byProduct.get(w.product_id);
            const left = line ? Number(line.quantity) - Number(line.refunded) : 0;
            if (!line || w.quantity > left) {
                await conn.rollback();
                return res.status(400).json({ message: `Only ${left} of ${line ? line.product_name : 'that item'} can still be refunded.` });
            }
        }

        // Refund what the customer actually paid: item value less the sale's discount share.
        const round2 = n => Math.round(n * 100) / 100;
        const subtotal = Number(sale.subtotal) || lines.reduce((t, l) => t + Number(l.price) * Number(l.quantity), 0);
        const paidRatio = subtotal > 0 ? Number(sale.total_amount) / subtotal : 1;
        const itemsValue = wanted.reduce((t, w) => t + Number(byProduct.get(w.product_id).price) * w.quantity, 0);
        const remaining = round2(Number(sale.total_amount) - Number(sale.refunded_amount || 0));
        const fullyBack = lines.every(l => {
            const w = wanted.find(x => x.product_id === Number(l.product_id));
            return Number(l.refunded) + (w ? w.quantity : 0) >= Number(l.quantity);
        });
        const amount = fullyBack ? remaining : Math.min(remaining, round2(itemsValue * paidRatio));

        const [r] = await conn.query(
            'INSERT INTO Refunds (sale_id, user_id, type, reason, amount, method, restocked) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [saleId, req.user.user_id, type, reason, amount, sale.payment_method, restock ? 1 : 0]
        );
        const refundId = r.insertId;
        await conn.query('INSERT INTO Refund_Items (refund_id, product_id, quantity, price) VALUES ?',
            [wanted.map(w => [refundId, w.product_id, w.quantity, byProduct.get(w.product_id).price])]);

        if (restock) {
            for (const w of wanted) {
                await conn.query('UPDATE Products SET quantity = quantity + ? WHERE product_id = ?', [w.quantity, w.product_id]);
            }
            await conn.query('INSERT INTO Inventory (product_id, adjustment, reason) VALUES ?',
                [wanted.map(w => [w.product_id, w.quantity, `${type === 'void' ? 'Void' : 'Refund'} #${refundId} on sale #${saleId}: ${reason}`.slice(0, 255)])]);
        }

        const newRefunded = round2(Number(sale.refunded_amount || 0) + amount);
        const status = fullyBack ? (type === 'void' ? 'voided' : 'refunded') : 'partially_refunded';
        await conn.query('UPDATE Sales SET refunded_amount = ?, status = ? WHERE sale_id = ?', [newRefunded, status, saleId]);

        let pointsRemoved = 0;
        if (sale.customer_id) {
            pointsRemoved = Math.floor(amount / 10);
            if (pointsRemoved > 0) {
                await conn.query('UPDATE Customers SET loyalty_points = GREATEST(0, COALESCE(loyalty_points, 0) - ?) WHERE customer_id = ?',
                    [pointsRemoved, sale.customer_id]);
            }
        }
        await conn.commit();

        const productIds = wanted.map(w => w.product_id);
        if (restock) {
            try {
                const [products] = await db.query('SELECT product_id, product_name, quantity, website_product_id FROM Products WHERE product_id IN (?)', [productIds]);
                const { syncStockToWebsite } = require('../utils/websiteSync');
                products.forEach(p => syncStockToWebsite(p.product_name, p.quantity, p.website_product_id, p.product_id));
            } catch (e) { console.error('Website sync error after refund:', e.message); }
            await checkLowStock(productIds);
        }

        const howToPay = {
            cash: `Give the customer ${money(amount)} back in cash.`,
            card: `Refund ${money(amount)} to the customer's card on the card terminal.`
        }[sale.payment_method] || `Also refund ${money(amount)} to the customer in the Paystack dashboard (it was paid through Paystack).`;
        await notify(
            `<b>${type === 'void' ? 'Sale voided' : 'Refund'}</b> on sale #${saleId}\n` +
            `Amount: <b>${money(amount)}</b> (${escHtml(sale.payment_method)})\n` +
            `By: ${escHtml(req.user.username || 'staff')}\nReason: ${escHtml(reason)}\n` +
            wanted.map(w => `• ${w.quantity} × ${escHtml(byProduct.get(w.product_id).product_name)}`).join('\n')
        );

        res.json({
            refund_id: refundId,
            sale_id: saleId,
            type,
            amount,
            status,
            points_removed: pointsRemoved,
            restocked: restock,
            message: `Recorded. ${howToPay}`
        });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error('Refund failed:', err);
        res.status(500).json({ message: 'Refund failed.' });
    } finally {
        conn.release();
    }
});

module.exports = router;
