const express = require('express');
const router  = express.Router();
const db      = require('../config/db');
const multer  = require('multer');
const path    = require('path');

// Storage config
const storage = multer.diskStorage({
    destination: function(req, file, cb) {
        cb(null, path.join(__dirname, '../../frontend/uploads/'));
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

// Helper: Parse multipack quantity from product name (e.g., "2x Spicy" -> 2)
function parseMultipackFromName(productName) {
    const match = productName.match(/^(\d+)x\s/i);
    return match ? parseInt(match[1]) : 1;
}

// GET all products — returns enriched fields for website consumption
router.get('/', async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT * FROM Products ORDER BY product_name ASC'
        );
        // Enrich each row with stock alias + multipack info
        const enriched = rows.map(row => {
            const multipacks = parseMultipackFromName(row.product_name);
            return {
                ...row,
                stock: row.quantity,          // alias — website expects 'stock'
                isMultipack: multipacks > 1,
                multipacks: multipacks
            };
        });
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
    const image = req.file ? `/uploads/${req.file.filename}` : null;
    try {
        const [result] = await db.query(
            `INSERT INTO Products (product_name, category, price, quantity, barcode, image)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [product_name, category, price, quantity || 0, barcode || null, image]
        );

        // Sync with website — including multipack info from product name
        try {
            const { syncProductToWebsite } = require('../utils/websiteSync');
            let imageBase64 = null;
            if (req.file) {
                const fs = require('fs');
                imageBase64 = `data:${req.file.mimetype};base64,` + fs.readFileSync(req.file.path, {encoding: 'base64'});
            }
            
            // Parse multipack from product name (e.g., "2x Spicy Buldak" or "5x Pack")
            const multipacks = parseMultipackFromName(product_name);
            
            syncProductToWebsite({ 
                product_name, 
                category, 
                price, 
                quantity: quantity || 0, 
                imageBase64,
                isMultipack: multipacks > 1,
                multipacks: multipacks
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
            const image = `/uploads/${req.file.filename}`;
            query  = `UPDATE Products SET product_name=?, category=?, price=?,
                      quantity=?, barcode=?, image=? WHERE product_id=?`;
            params = [product_name, category, price, quantity,
                      barcode || null, image, req.params.id];
            imageBase64 = `data:${req.file.mimetype};base64,` + fs.readFileSync(req.file.path, {encoding: 'base64'});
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
            const multipacks = parseMultipackFromName(product_name);
            syncProductToWebsite({ 
                product_name, 
                category, 
                price, 
                quantity,
                imageBase64,
                isMultipack: multipacks > 1,
                multipacks: multipacks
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