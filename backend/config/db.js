const mysql = require('mysql2');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

// On Vercel Fluid, each function instance is isolated. Keep the pool small so
// we don't exhaust the database's max_connections across concurrent invocations.
// idleTimeout releases connections quickly after a request finishes, which
// directly reduces "Fluid Active CPU" time billed by Vercel.
const isServerless = !!process.env.VERCEL;

const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    waitForConnections: true,
    connectionLimit: isServerless ? 3 : 10,   // small pool per serverless instance
    maxIdle: isServerless ? 1 : 5,             // release idle connections fast
    idleTimeout: isServerless ? 10000 : 60000, // 10s idle on serverless, 60s locally
    connectTimeout: 10000,                     // fail fast instead of hanging 35s
    queueLimit: 10,                            // don't queue more than 10 — fail early
});

module.exports = pool.promise();