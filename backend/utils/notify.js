const https = require('https');

// Staff alerts over Telegram, sent straight to the Bot API.
// Uses the same variable names as the website so the same bot and group can be reused:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, optional TELEGRAM_ALERT_CHAT_IDS (comma separated).
// Callers await notify() so the message is actually sent before a Vercel function ends.

const clean = v => String(v || '').trim().replace(/^['"]|['"]$/g, '');
const TIMEOUT_MS = 6000;

function chatIds() {
    const ids = [clean(process.env.TELEGRAM_CHAT_ID)]
        .concat(String(process.env.TELEGRAM_ALERT_CHAT_IDS || '').split(',').map(clean));
    return Array.from(new Set(ids.filter(Boolean)));
}

function isConfigured() {
    return Boolean(clean(process.env.TELEGRAM_BOT_TOKEN) && chatIds().length);
}

function send(chatId, text) {
    const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
    return new Promise(resolve => {
        const req = https.request({
            hostname: 'api.telegram.org',
            path: `/bot${clean(process.env.TELEGRAM_BOT_TOKEN)}/sendMessage`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            timeout: TIMEOUT_MS
        }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    resolve(json.ok ? { ok: true } : { ok: false, error: json.description || `HTTP ${res.statusCode}` });
                } catch (e) { resolve({ ok: false, error: `HTTP ${res.statusCode}` }); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timed out')));
        req.on('error', err => resolve({ ok: false, error: err.message }));
        req.end(body);
    });
}

// Never throws: alerts must not break a sale, refund or stock update.
async function notify(text) {
    if (!isConfigured()) return { ok: false, error: 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set on the POS' };
    try {
        const results = await Promise.all(chatIds().map(id => send(id, text)));
        const failed = results.filter(r => !r.ok);
        if (failed.length) console.error('[NOTIFY] Telegram error:', failed.map(f => f.error).join('; '));
        return { ok: failed.length < results.length, sent: results.length - failed.length, errors: failed.map(f => f.error) };
    } catch (err) {
        console.error('[NOTIFY] Telegram error:', err.message);
        return { ok: false, error: err.message };
    }
}

const escHtml = s => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = n => 'GHS ' + (Number(n) || 0).toFixed(2);

module.exports = { notify, isConfigured, escHtml, money };
