const https = require('https');

/**
 * Synchronizes a product's stock level to the website.
 * @param {string} productName - Name of the product (must match website).
 * @param {number} stock - New stock quantity.
 */
function syncStockToWebsite(productName, stock) {
    const data = JSON.stringify({ productName, stock });

    const options = {
        hostname: 'www.roninchopsticks.com',
        port: 443,
        path: '/api/inventory-sync',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': data.length
        }
    };

    const req = https.request(options, (res) => {
        let responseData = '';
        res.on('data', (chunk) => { responseData += chunk; });
        res.on('end', () => {
            if (res.statusCode === 200) {
                console.log(`[SYNC] Website Sync: "${productName}" updated to ${stock}`);
            } else {
                console.warn(`[WARN] Website Sync Failed for "${productName}": ${responseData}`);
            }
        });
    });

    req.on('error', (error) => {
        console.error(`[ERROR] Website Sync Error for "${productName}":`, error.message);
    });

    req.write(data);
    req.end();
}

module.exports = { syncStockToWebsite };
