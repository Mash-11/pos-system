const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const { syncStockToWebsite } = require('../utils/websiteSync');

test('syncStockToWebsite coalesces rapid updates for the same product', async () => {
  const originalRequest = https.request;
  let calls = 0;

  https.request = (...args) => {
    calls += 1;

    const req = originalRequest(...args);
    req.on('response', () => {
      // The test only cares that the request was made; the module's timeout/error
      // handling is otherwise unchanged.
    });
    return req;
  };

  try {
    syncStockToWebsite('Matcha Tea', 10);
    syncStockToWebsite('Matcha Tea', 12);
    syncStockToWebsite('Matcha Tea', 14);

    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(calls, 1, 'rapid stock syncs should collapse into one outbound request');
  } finally {
    https.request = originalRequest;
  }
});
