const https = require('https');

const WEBSITE_HOST = 'www.roninchopsticks.com';
const SYNC_PATH = '/api/inventory-sync';
const SYNC_TIMEOUT_MS = 8000;

// Keep connections alive across sync calls to avoid repeated TLS handshakes.
const agent = new https.Agent({ keepAlive: true, maxSockets: 10 });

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
                    resolve({ status: res.statusCode, body: responseData });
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

/**
 * Synchronizes a full product to the website.
 * @param {Object} product - The product data to sync.
 */
function syncProductToWebsite(product) {
    const payload = {
        productName: product.product_name,
        stock: product.quantity,
        price: product.price,
        category: product.category
    };

    // Send a Cloudinary/image URL only; never base64 to keep payloads small.
    if (product.imageUrl && product.imageUrl.startsWith('http')) {
        payload.imageUrl = product.imageUrl;
    }

    postToWebsite(payload)
        .then(() => {
            console.log(`[SYNC] Website Sync: "${payload.productName}" updated (stock=${payload.stock}).`);
        })
        .catch((error) => {
            console.error(`[ERROR] Website Sync Error for "${payload.productName}":`, error.message);
        });
}

/**
 * Synchronizes only the stock level of a product to the website.
 * @param {string} productName - The name of the product.
 * @param {number} stock - The new stock level.
 */
function syncStockToWebsite(productName, stock) {
    postToWebsite({ productName, stock })
        .then(() => {
            console.log(`[SYNC] Stock Sync: "${productName}" updated to ${stock}.`);
        })
        .catch((error) => {
            console.error(`[ERROR] Stock Sync Error for "${productName}":`, error.message);
        });
}

module.exports = { syncProductToWebsite, syncStockToWebsite };
