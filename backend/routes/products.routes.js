const express = require('express');
const router = express.Router();
const db = require('../config/db');
const multer = require('multer');
const path = require('path');
const { Readable } = require('stream');
const cloudinary = require('cloudinary').v2;

function cachePublicInventory(res) {
    // Inventory changes after every POS sale. Never let the CDN keep showing
    // quantities that can lead staff to sell stock that is already gone.
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Surrogate-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
}

const isVercel = !!process.env.VERCEL;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const CLOUDINARY_READY = !!(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
);

if (CLOUDINARY_READY) {
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET
    });
}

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
    limits: { fileSize: MAX_IMAGE_BYTES },
    fileFilter: function(req, file, cb) {
        const allowed = /jpeg|jpg|png|gif|webp/;
        const ext = allowed.test(path.extname(file.originalname).toLowerCase());
        const mime = allowed.test(file.mimetype);
        if (ext && mime) return cb(null, true);
        cb(new Error('Images only!'));
    }
});

function uploadProductImage(req, res, next) {
    upload.single('image')(req, res, (err) => {
        if (!err) return next();

        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                message: 'Product image is too large. Please use an image under 4 MB.'
            });
        }

        if (err.message === 'Images only!') {
            return res.status(400).json({ message: 'Product image must be a JPG, PNG, GIF, or WebP file.' });
        }

        console.error('[PRODUCT IMAGE UPLOAD]', err);
        res.status(500).json({ message: 'Could not upload product image.' });
    });
}

function syncAllowed(req) {
    const secret = process.env.POS_SYNC_SECRET;
    return !secret || req.get('x-sync-secret') === secret;
}

function toNumber(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeProductName(name) {
    return String(name || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

async function findDuplicateProductName(name, excludedId = null) {
    const key = normalizeProductName(name);
    if (!key) return null;

    const [products] = await db.query(
        'SELECT product_id, product_name FROM Products WHERE product_name NOT LIKE ? ',
        ['[ARCHIVED] %']
    );
    return products.find(product =>
        Number(product.product_id) !== Number(excludedId)
        && normalizeProductName(product.product_name) === key
    ) || null;
}

function imageFromUpload(file) {
    if (!file) return null;
    // On Vercel the filesystem is ephemeral, so local image paths won't work.
    // Images must go through Cloudinary (or another external store).
    if (isVercel) return null;
    return `/uploads/${file.filename}`;
}

function uploadBufferToCloudinary(file) {
    return new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
            {
                folder: 'ronin_pos_products',
                resource_type: 'image'
            },
            (error, result) => {
                if (error) return reject(error);
                resolve(result.secure_url);
            }
        );

        Readable.from(file.buffer).pipe(uploadStream);
    });
}

async function uploadFileToCloudinary(file) {
    if (!file || !CLOUDINARY_READY) return null;

    if (file.buffer) {
        return uploadBufferToCloudinary(file);
    }

    if (file.path) {
        const result = await cloudinary.uploader.upload(file.path, {
            folder: 'ronin_pos_products',
            resource_type: 'image'
        });
        return result.secure_url;
    }

    return null;
}

async function imageUrlFromUpload(file) {
    if (!file) return null;

    try {
        const cloudinaryUrl = await uploadFileToCloudinary(file);
        if (cloudinaryUrl) return cloudinaryUrl;
    } catch (err) {
        console.error('[CLOUDINARY PRODUCT UPLOAD]', err.message);
    }

    return imageFromUpload(file);
}

function imageValueForWebsite(savedImage) {
    // Only send an external image URL to the website; never inline base64.
    return savedImage && savedImage.startsWith('http') ? savedImage : null;
}

function isImageStorageError(err) {
    const message = err && err.message ? err.message : '';
    return err && (
        err.code === 'ER_DATA_TOO_LONG' ||
        err.code === 'ER_NET_PACKET_TOO_LARGE' ||
        /Data too long.*image|max_allowed_packet|packet/i.test(message)
    );
}

function productSaveErrorMessage(err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
        return 'A product with that barcode or website ID already exists.';
    }
    return 'Server error while saving product.';
}

async function syncToWebsite(product, imageUrl = null) {
    try {
        const { syncProductToWebsite } = require('../utils/websiteSync');
        syncProductToWebsite({
            product_name: product.product_name,
            posProductId: product.product_id || null,
            websiteProductId: product.website_product_id || null,
            category: product.category,
            price: product.price,
            quantity: product.quantity,
            imageUrl
        });
    } catch (err) {
        console.error('Website product sync error:', err.message);
    }
}

// GET all products - returns enriched fields for website consumption.
router.get('/', async (req, res) => {
    try {
        cachePublicInventory(res);
        // Inline (base64) images are served from their own cacheable URL instead of
        // being embedded here: that keeps this list a few KB instead of several MB.
        const [rows] = await db.query(
            `SELECT product_id, product_name, category, price, quantity, barcode, website_product_id,
                    CASE
                        WHEN image LIKE 'data:%' THEN CONCAT('/api/products/', product_id, '/image?v=', CRC32(image))
                        ELSE image
                    END AS image
             FROM Products
             ORDER BY product_name ASC`
        );
        const enriched = rows.map(row => ({
            ...row,
            stock: row.quantity
        }));
        res.json(enriched);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /products/stock - lightweight endpoint: [{name, stock}]
router.get('/stock', async (req, res) => {
    try {
        cachePublicInventory(res);
        const [rows] = await db.query(
            'SELECT product_name AS name, quantity AS stock, website_product_id AS websiteProductId FROM Products ORDER BY product_name ASC'
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: 'Server error.' });
    }
});

// GET /products/:id/image - serves an inline (base64) product image as a real,
// browser-cacheable image file.
router.get('/:id/image', async (req, res) => {
    try {
        const [[row]] = await db.query('SELECT image FROM Products WHERE product_id = ?', [req.params.id]);
        const image = row && row.image ? String(row.image) : '';
        if (!image) return res.status(404).end();
        if (/^https?:\/\//i.test(image) || image.startsWith('/')) return res.redirect(302, image);

        const match = image.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
        if (!match) return res.status(404).end();
        res.set('Content-Type', match[1]);
        res.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, immutable');
        res.send(Buffer.from(match[2], 'base64'));
    } catch (err) {
        console.error('[PRODUCT IMAGE]', err.message);
        res.status(500).end();
    }
});

// POST /products/sync-from-website
// Website admin owns product creation/details; POS owns quantity.
router.post('/sync-from-website', async (req, res) => {
    if (!syncAllowed(req)) {
        return res.status(401).json({ message: 'Invalid sync secret.' });
    }

    const {
        websiteProductId,
        product_name,
        category,
        price,
        image,
        preserveQuantity = true
    } = req.body;

    if (!product_name || price === undefined || price === null) {
        return res.status(400).json({ message: 'Product name and price are required.' });
    }

    try {
        let existing = [];
        if (websiteProductId) {
            [existing] = await db.query(
                'SELECT * FROM Products WHERE website_product_id = ? LIMIT 1',
                [websiteProductId]
            );
        }

        if (!existing.length) {
            const [namedProducts] = await db.query('SELECT * FROM Products');
            existing = namedProducts.filter(product =>
                normalizeProductName(product.product_name) === normalizeProductName(product_name)
            ).slice(0, 2);
            if (existing.length > 1) {
                return res.status(409).json({
                    message: 'More than one POS product has this name. Resolve the duplicate in POS before syncing.',
                    duplicateProductIds: existing.map(product => product.product_id)
                });
            }
        }

        if (existing.length) {
            const current = existing[0];
            const nextQuantity = preserveQuantity ? current.quantity : 0;
            await db.query(
                `UPDATE Products
                 SET website_product_id = COALESCE(?, website_product_id),
                     product_name = ?,
                     category = ?,
                     price = ?,
                     quantity = ?,
                     image = COALESCE(?, image)
                 WHERE product_id = ?`,
                [
                    websiteProductId || null,
                    product_name,
                    category || null,
                    toNumber(price),
                    nextQuantity,
                    image || null,
                    current.product_id
                ]
            );
            return res.json({
                message: 'Product synced to POS.',
                product_id: current.product_id,
                quantity: nextQuantity
            });
        }

        const [result] = await db.query(
            `INSERT INTO Products (website_product_id, product_name, category, price, quantity, barcode, image)
             VALUES (?, ?, ?, ?, 0, NULL, ?)`,
            [websiteProductId || null, product_name, category || null, toNumber(price), image || null]
        );

        res.json({
            message: 'Product created in POS with zero stock.',
            product_id: result.insertId,
            quantity: 0
        });
    } catch (err) {
        console.error('Website product sync failed:', err);
        res.status(500).json({ message: 'Server error.' });
    }
});

// POST add product with image
router.post('/', uploadProductImage, async (req, res) => {
    const { product_name, category, price, quantity, barcode } = req.body;
    if (!product_name || !price) {
        return res.status(400).json({ message: 'Name and price are required.' });
    }

    try {
        const duplicate = await findDuplicateProductName(product_name);
        if (duplicate) {
            return res.status(409).json({
                message: `A product named “${duplicate.product_name}” already exists. Edit that product instead of creating a duplicate.`,
                duplicateProductId: duplicate.product_id
            });
        }
    } catch (err) {
        console.error('[PRODUCTS POST duplicate check]', err);
        return res.status(500).json({ message: 'Could not validate the product name.' });
    }

    const image = await imageUrlFromUpload(req.file);
    if (req.file && !image && isVercel && !CLOUDINARY_READY) {
        return res.status(400).json({
            message: 'Image upload requires Cloudinary credentials in production.'
        });
    }

    const product = {
        product_name,
        category: category || null,
        price: toNumber(price),
        quantity: Math.max(0, Math.floor(toNumber(quantity))),
        barcode: barcode || null,
        image
    };

    try {
        let result;
        let imageForWebsite = imageValueForWebsite(product.image);
        let warning = null;

        try {
            [result] = await db.query(
                `INSERT INTO Products (product_name, category, price, quantity, barcode, image)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [product.product_name, product.category, product.price, product.quantity, product.barcode, product.image]
            );
        } catch (err) {
            if (!product.image || !isImageStorageError(err)) throw err;

            product.image = null;
            imageForWebsite = null;
            warning = 'Product was added, but the selected image was too large to store.';
            [result] = await db.query(
                `INSERT INTO Products (product_name, category, price, quantity, barcode, image)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [product.product_name, product.category, product.price, product.quantity, product.barcode, product.image]
            );
        }

        syncToWebsite({ ...product, product_id: result.insertId }, imageForWebsite);
        res.json({ product_id: result.insertId, message: 'Product added.', warning });
    } catch (err) {
        console.error('[PRODUCTS POST /]', err);
        res.status(err.code === 'ER_DUP_ENTRY' ? 400 : 500).json({ message: productSaveErrorMessage(err) });
    }
});

// PUT update product with image
router.put('/:id', uploadProductImage, async (req, res) => {
    const { product_name, category, price, quantity, barcode } = req.body;

    try {
        const duplicate = await findDuplicateProductName(product_name, req.params.id);
        if (duplicate) {
            return res.status(409).json({
                message: `A product named “${duplicate.product_name}” already exists. Choose a unique name or edit that existing product.`,
                duplicateProductId: duplicate.product_id
            });
        }

        const image = await imageUrlFromUpload(req.file);
        if (req.file && !image && isVercel && !CLOUDINARY_READY) {
            return res.status(400).json({
                message: 'Image upload requires Cloudinary credentials in production.'
            });
        }
        let imageForWebsite = imageValueForWebsite(image);
        let warning = null;
        const [[existing]] = await db.query('SELECT quantity FROM Products WHERE product_id = ?', [req.params.id]);
        if (!existing) return res.status(404).json({ message: 'Product not found.' });
        const previousQuantity = Number(existing.quantity) || 0;
        const product = {
            product_name,
            category: category || null,
            price: toNumber(price),
            quantity: (quantity === undefined || quantity === null || quantity === '')
                ? previousQuantity
                : Math.max(0, Math.floor(toNumber(quantity))),
            barcode: barcode || null,
            image
        };

        if (req.file) {
            try {
                await db.query(
                    `UPDATE Products
                     SET product_name = ?, category = ?, price = ?, quantity = ?, barcode = ?, image = ?
                     WHERE product_id = ?`,
                    [product.product_name, product.category, product.price, product.quantity, product.barcode, product.image, req.params.id]
                );
            } catch (err) {
                if (!isImageStorageError(err)) throw err;

                product.image = null;
                imageForWebsite = null;
                warning = 'Product was updated, but the selected image was too large to store.';
                await db.query(
                    `UPDATE Products
                     SET product_name = ?, category = ?, price = ?, quantity = ?, barcode = ?
                     WHERE product_id = ?`,
                    [product.product_name, product.category, product.price, product.quantity, product.barcode, req.params.id]
                );
            }
        } else {
            await db.query(
                `UPDATE Products
                 SET product_name = ?, category = ?, price = ?, quantity = ?, barcode = ?
                 WHERE product_id = ?`,
                [product.product_name, product.category, product.price, product.quantity, product.barcode, req.params.id]
            );
        }

        if (product.quantity !== previousQuantity) {
            await db.query(
                'INSERT INTO Inventory (product_id, adjustment, reason) VALUES (?, ?, ?)',
                [req.params.id, product.quantity - previousQuantity, `Quantity edited on Products page${req.user ? ` (by ${req.user.username})` : ''}`]
            ).catch(err => console.error('[PRODUCTS PUT] inventory log failed:', err.message));
        }

        if (product_name && price) {
            const [[savedProduct]] = await db.query(
                'SELECT website_product_id FROM Products WHERE product_id = ? LIMIT 1',
                [req.params.id]
            );
            syncToWebsite({
                ...product,
                product_id: req.params.id,
                website_product_id: savedProduct?.website_product_id || null
            }, imageForWebsite);
        }

        await require('../utils/stockAlerts').checkLowStock([req.params.id]);
        res.json({ message: 'Product updated.', warning });
    } catch (err) {
        console.error('[PRODUCTS PUT /:id]', err);
        res.status(err.code === 'ER_DUP_ENTRY' ? 400 : 500).json({ message: productSaveErrorMessage(err) });
    }
});

// DELETE product - archive if it has sales history.
router.delete('/:id', async (req, res) => {
    try {
        const [salesCheck] = await db.query(
            'SELECT COUNT(*) as count FROM Sales_Items WHERE product_id = ?',
            [req.params.id]
        );

        if (salesCheck[0].count > 0) {
            await db.query(
                `UPDATE Products
                 SET product_name = CONCAT('[ARCHIVED] ', product_name),
                     quantity = 0
                 WHERE product_id = ? AND product_name NOT LIKE '[ARCHIVED]%'`,
                [req.params.id]
            );
            res.json({ message: 'Product archived.', archived: true });
        } else {
            // Stock history of a never-sold product would otherwise block the delete.
            await db.query('DELETE FROM Inventory WHERE product_id = ?', [req.params.id]);
            await db.query('DELETE FROM Products WHERE product_id = ?', [req.params.id]);
            res.json({ message: 'Product deleted successfully.', archived: false });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error.' });
    }
});

module.exports = router;
