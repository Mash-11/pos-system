/* Ronin Chopsticks POS service worker.
 * Keeps the app usable without internet:
 * - pages, styles, scripts and logo are served from the network when online and
 *   from this cache when offline;
 * - the product list is cached the same way so the terminal can still sell;
 * - every other API call always goes to the server (never cached).
 * Bump VERSION when the list of cached files changes. */
const VERSION = 'ronin-pos-v5';
const SHELL = [
    '/', '/index.html', '/pos.html', '/dashboard.html', '/products.html', '/inventory.html',
    '/customers.html', '/reports.html', '/receipts.html', '/close.html', '/settings.html', '/users.html',
    '/css/style.css?v=5', '/js/app.js?v=5', '/js/theme.js?v=5', '/js/mobile-tables.js?v=5',
    '/images/logo-circle.png'
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(VERSION)
            .then(cache => Promise.all(SHELL.map(url => cache.add(url).catch(() => {}))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

async function networkFirst(request, { ignoreSearch = false } = {}) {
    const cache = await caches.open(VERSION);
    try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') cache.put(request, response.clone());
        return response;
    } catch (err) {
        const cached = await cache.match(request, { ignoreSearch });
        if (cached) return cached;
        if (request.mode === 'navigate') {
            const page = await cache.match('/pos.html', { ignoreSearch: true });
            if (page) return page;
        }
        throw err;
    }
}

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/products' || url.pathname === '/api/products/') {
            event.respondWith(networkFirst(request));
        }
        return;
    }
    event.respondWith(networkFirst(request, { ignoreSearch: true }));
});
