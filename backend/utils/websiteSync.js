const https = require('https');
const db = require('../config/db');

const WEBSITE_HOST = 'www.roninchopsticks.com';
const SYNC_PATH = '/api/inventory-sync';
const SYNC_TIMEOUT_MS = 8000;
const SYNC_DEBOUNCE_MS = 400;

// Keep connections alive across sync calls to avoid repeated TLS handshakes.
const agent = new https.Agent({ keepAlive: true, maxSockets: 10 });
const pendingSyncs = new Map();
const inFlight = new Set();
let flushTimer = null;

function syncHeaders(data) {
    const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
    };
    if (process.env.POS_SYNC_SECRET) {
        headers['x-sync-secret'] = process.env.POS_SYNC_SECRET;
    }
    return headers;
}

function postToWebsite(payload) {
    const data = JSON.stringify(payload);

    return new Promise((resolve, reject) => {
        const options = {
            hostname: WEBSITE_HOST,
            port: 443,
            path: SYNC_PATH,
            method: 'POST',
            headers: syncHeaders(data),
            agent,
            timeout: SYNC_TIMEOUT_MS
        };

        const req = https.request(options, (res) => {
            let responseData = '';
            res.on('data', (chunk) => { responseData += chunk; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    let body = {};
                    try { body = JSON.parse(responseData); } catch (_) { /* Keep successful empty responses usable. */ }
                    resolve({ status: res.statusCode, body });
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${responseData.slice(0, 200)}`));
                }
            });
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('sync request timed out'));
        });

        req.on('error', (error) => {
            reject(error);
        });

        req.write(data);
        req.end();
    });
}

function flushPendingSyncs() {
    if (pendingSyncs.size === 0) {
        flushTimer = null;
        return Promise.resolve();
    }

    const payloads = Array.from(pendingSyncs.values());
    pendingSyncs.clear();
    flushTimer = null;

    const jobs = payloads.map((payload) => {
        const job = postToWebsite(payload)
            .then(async (result) => {
                const websiteProductId = result.body?.websiteProductId;
                if (websiteProductId && payload.posProductId) {
                    await db.query(
                        'UPDATE Products SET website_product_id = ? WHERE product_id = ?',
                        [websiteProductId, payload.posProductId]
                    );
                }
                console.log(`[SYNC] "${payload.productName || 'unknown'}" updated (stock=${payload.stock ?? 'n/a'}).`);
            })
            .catch((error) => {
                const label = payload.productName || 'unknown';
                console.error(`[ERROR] Website Sync Error for "${label}":`, error.message);
            });
        inFlight.add(job);
        job.finally(() => inFlight.delete(job));
        return job;
    });
    return Promise.allSettled(jobs);
}

/**
 * Sends every queued sync right away and waits for them (and any already
 * running) to finish. On Vercel the function is frozen as soon as it responds,
 * so a write request must call this before replying or the website never hears
 * about the change (this is what made restock emails late or missing).
 * @param {number} maxWaitMs - stop waiting after this long; the reply still goes out.
 */
function flushSyncsNow(maxWaitMs = 6000) {
    if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    flushPendingSyncs();
    if (inFlight.size === 0) return Promise.resolve();
    const all = Promise.allSettled(Array.from(inFlight));
    const cap = new Promise(resolve => setTimeout(resolve, maxWaitMs).unref?.());
    return Promise.race([all, cap]);
}

function queueSync(payload) {
    const key = payload.websiteProductId || payload.productName || payload.product_id || 'default';
    const merged = {
        ...pendingSyncs.get(key),
        ...payload,
        productName: payload.productName || pendingSyncs.get(key)?.productName || 'unknown'
    };
    pendingSyncs.set(key, merged);

    if (flushTimer) {
        clearTimeout(flushTimer);
    }

    flushTimer = setTimeout(flushPendingSyncs, SYNC_DEBOUNCE_MS);
}

/**
 * Synchronizes a full product to the website.
 * @param {Object} product - The product data to sync.
 */
function syncProductToWebsite(product) {
    const payload = {
        productName: product.product_name,
        posProductId: product.posProductId || product.product_id || null,
        websiteProductId: product.websiteProductId || product.website_product_id || null,
        stock: product.quantity,
        price: product.price,
        category: product.category
    };

    if (product.imageUrl && product.imageUrl.startsWith('http')) {
        payload.imageUrl = product.imageUrl;
    }

    queueSync(payload);
}

/**
 * Synchronizes only the stock level of a product to the website.
 * @param {string} productName - The name of the product.
 * @param {number} stock - The new stock level.
 */
function syncStockToWebsite(productName, stock, websiteProductId = null, posProductId = null) {
    queueSync({ productName, stock, websiteProductId, posProductId });
}

module.exports = { syncProductToWebsite, syncStockToWebsite, flushSyncsNow, _pendingSyncs: pendingSyncs, _flushPendingSyncs: flushPendingSyncs };
