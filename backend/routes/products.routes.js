const express = require('express');
const router  = express.Router();
const db      = require('../config/db');
const multer  = require('multer');
const path    = require('path');

// Use memory storage for Vercel (no persistent disk)
// Falls back to disk storage when running locally
const isVercel = !!process.env.VERCEL;

const storage = isVercel
    ? multer.memoryStorage()
    : multer.diskStorage({
        destination: function(req, file, cb) {
            const fs = require('fs');
            const dir = path.join(__dirname, '../../frontend/uploads/');
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            cb(null, dir);
        },
        filename: function(req, file, cb) {
            const unique = Date.now() + '-' + Math.round(Math.random() * 1E9);
            cb(null, unique + path.extname(file.originalname));
        }
    });

const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: function(req, file, cb) {
        const allowed = /jpeg|jpg|png|gif|webp/;
        const ext     = allowed.test(path.extname(file.originalname).toLowerCase());
        const mime    = allowed.test(file.mimetype);
        if (ext && mime) return cb(null, true);
        cb(new Error('Images only!'));
    }
});


// No longer used — multipack feature removed
function parseMultipackFromName(productName) {
    return 1;
}

// GET all products — returns enriched fields for website consumption
router.get('/', async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT * FROM Products ORDER BY product_name ASC'
        );
        // Return stock alias — website expects 'stock'
        const enriched = rows.map(row => ({
            ...row,
            stock: row.quantity   // alias for website compatibility
        }));
        res.json(enriched);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /products/stock — lightweight endpoint: [{name, stock}] for quick polling
router.get('/stock', async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT product_name AS name, quantity AS stock FROM Products ORDER BY product_name ASC'
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST add product with image
router.post('/', upload.single('image'), async (req, res) => {
    const { product_name, category, price, quantity, barcode } = req.body;
    if (!product_name || !price) {
        return res.status(400).json({ message: 'Name and price are required.' });
    }
    const image = req.file 
        ? (isVercel 
            ? `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`
            : `/uploads/${req.file.filename}`)
        : null;
    try {
        const [result] = await db.query(
            `INSERT INTO Products (product_name, category, price, quantity, barcode, image)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [product_name, category, price, quantity || 0, barcode || null, image]
        );

        // Sync with website
        try {
            const { syncProductToWebsite } = require('../utils/websiteSync');
            let imageBase64 = null;
            if (req.file) {
                if (isVercel) {
                    imageBase64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
                } else {
                    const fs = require('fs');
                    imageBase64 = `data:${req.file.mimetype};base64,` + fs.readFileSync(req.file.path, {encoding: 'base64'});
                }
            }
            
            syncProductToWebsite({ 
                product_name, 
                category, 
                price, 
                quantity: quantity || 0, 
                imageBase64
            });
        } catch(e) {
            console.error('Initial sync error:', e);
        }

        res.json({ product_id: result.insertId, message: 'Product added.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// PUT update product with image
router.put('/:id', upload.single('image'), async (req, res) => {
    const { product_name, category, price, quantity, barcode } = req.body;
    try {
        let query, params;
        const fs = require('fs');
        let imageBase64 = null;

        if (req.file) {
            const image = isVercel
                ? `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`
                : `/uploads/${req.file.filename}`;
            query  = `UPDATE Products SET product_name=?, category=?, price=?,
                      quantity=?, barcode=?, image=? WHERE product_id=?`;
            params = [product_name, category, price, quantity,
                      barcode || null, image, req.params.id];
            imageBase64 = isVercel
                ? `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`
                : `data:${req.file.mimetype};base64,` + require('fs').readFileSync(req.file.path, {encoding: 'base64'});
        } else {
            query  = `UPDATE Products SET product_name=?, category=?, price=?,
                      quantity=?, barcode=? WHERE product_id=?`;
            params = [product_name, category, price, quantity,
                      barcode || null, req.params.id];
        }
        await db.query(query, params);

        // Sync with website — including multipack info
        if (product_name && price) {
            const { syncProductToWebsite } = require('../utils/websiteSync');
            syncProductToWebsite({ 
                product_name, 
                category, 
                price, 
                quantity,
                imageBase64
            });
        }

        res.json({ message: 'Product updated.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// DELETE product — archive if has sales history
router.delete('/:id', async (req, res) => {
    try {
        const [salesCheck] = await db.query(
            'SELECT COUNT(*) as count FROM Sales_Items WHERE product_id = ?',
            [req.params.id]
        );

        if (salesCheck[0].count > 0) {
            await db.query(
                `UPDATE Products SET product_name = CONCAT('[ARCHIVED] ', product_name),
                 quantity = 0 WHERE product_id = ? AND product_name NOT LIKE '[ARCHIVED]%'`,
                [req.params.id]
            );
            res.json({ message: 'Product archived.', archived: true });
        } else {
            await db.query('DELETE FROM Products WHERE product_id = ?', [req.params.id]);
            res.json({ message: 'Product deleted successfully.', archived: false });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;