const jwt = require('jsonwebtoken');

// Routes that must stay reachable without a staff login:
// - the login itself and the health check
// - read-only stock/product feeds the website uses
// - website-to-POS sync endpoints, which are protected by POS_SYNC_SECRET instead
const PUBLIC_ROUTES = [
    { method: 'GET',  pattern: /^\/health\/?$/ },
    { method: 'POST', pattern: /^\/auth\/(login|logout)\/?$/ },
    { method: 'GET',  pattern: /^\/products\/?$/ },
    { method: 'GET',  pattern: /^\/products\/stock\/?$/ },
    { method: 'GET',  pattern: /^\/products\/\d+\/image\/?$/ },
    { method: 'GET',  pattern: /^\/reports\/site-stats\/?$/ },
    { method: 'POST', pattern: /^\/web-orders\/?$/ },
    { method: 'POST', pattern: /^\/web-orders\/check-stock\/?$/ },
    { method: 'POST', pattern: /^\/products\/sync-from-website\/?$/ }
];

function isPublic(req) {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/^\/api(?=\/)/, '');
    return PUBLIC_ROUTES.some(route => route.method === method && route.pattern.test(path));
}

function readToken(req) {
    const header = req.get('authorization') || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
}

// Mounted on /api. Everything that is not explicitly public needs a valid staff token.
function requireAuth(req, res, next) {
    if (req.method === 'OPTIONS' || isPublic(req)) return next();

    const token = readToken(req);
    if (!token) {
        return res.status(401).json({ message: 'Please sign in to continue.' });
    }
    if (!process.env.JWT_SECRET) {
        console.error('[AUTH] JWT_SECRET is not configured.');
        return res.status(500).json({ message: 'Server authentication is not configured.' });
    }

    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET);
        return next();
    } catch (err) {
        return res.status(401).json({ message: 'Your session has expired. Please sign in again.' });
    }
}

function requireRole(...roles) {
    return (req, res, next) => {
        if (isPublic(req)) return next();
        if (!req.user) {
            return res.status(401).json({ message: 'Please sign in to continue.' });
        }
        if (!roles.includes(req.user.role)) {
            return res.status(403).json({ message: 'You do not have permission to do this.' });
        }
        return next();
    };
}

// Apply a role check only to selected HTTP methods (e.g. writes).
function requireRoleFor(methods, ...roles) {
    const check = requireRole(...roles);
    return (req, res, next) => (methods.includes(req.method) ? check(req, res, next) : next());
}

module.exports = { requireAuth, requireRole, requireRoleFor, isPublic };
