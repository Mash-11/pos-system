const https = require('https');

function syncHeaders(data) {
    const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
    };
    if (process.env.POS_SYNC_SECRET) headers['x-sync-secret'] = process.env.POS_SYNC_SECRET;
    return headers;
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
        category: product.category,
        imageBase64: product.imageBase64 // optional
    };
    const data = JSON.stringify(payload);

    const options = {
        hostname: 'www.roninchopsticks.com',
        port: 443,
        path: '/api/inventory-sync',
        method: 'POST',
        headers: syncHeaders(data)
    };

    const req = https.request(options, (res) => {
        let responseData = '';
        res.on('data', (chunk) => { responseData += chunk; });
        res.on('end', () => {
            if (res.statusCode === 200) {
                console.log(`[SYNC] Website Sync: "${payload.productName}" updated (stock=${payload.stock}).`);
            } else {
                console.warn(`[WARN] Website Sync Failed for "${payload.productName}": ${responseData}`);
            }
        });
    });

    req.on('error', (error) => {
        console.error(`[ERROR] Website Sync Error for "${payload.productName}":`, error.message);
    });

    req.write(data);
    req.end();
}
/**
 * Synchronizes only the stock level of a product to the website.
 * @param {string} productName - The name of the product.
 * @param {number} stock - The new stock level.
 */
function syncStockToWebsite(productName, stock) {
    const payload = {
        productName: productName,
        stock: stock
    };
    const data = JSON.stringify(payload);

    const options = {
        hostname: 'www.roninchopsticks.com',
        port: 443,
        path: '/api/inventory-sync',
        method: 'POST',
        headers: syncHeaders(data)
    };

    const req = https.request(options, (res) => {
        let responseData = '';
        res.on('data', (chunk) => { responseData += chunk; });
        res.on('end', () => {
            if (res.statusCode === 200) {
                console.log(`[SYNC] Stock Sync: "${productName}" updated to ${stock}.`);
            } else {
                console.warn(`[WARN] Stock Sync Failed for "${productName}": ${responseData}`);
            }
        });
    });

    req.on('error', (error) => {
        console.error(`[ERROR] Stock Sync Error for "${productName}":`, error.message);
    });

    req.write(data);
    req.end();
}

module.exports = { syncProductToWebsite, syncStockToWebsite };
