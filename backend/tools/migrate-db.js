/* Copy the POS database from one MySQL server to another (e.g. Aiven -> TiDB Cloud).
 *
 * Usage (from pos-system/backend):
 *   node tools/migrate-db.js backup     -> saves every table to backups/<time>/ (no changes anywhere)
 *   node tools/migrate-db.js migrate    -> backup, then copy everything to the target and check row counts
 *
 * Connection details come from tools/migrate.env (copy migrate.env.example and fill it in):
 *   SOURCE_DB_HOST, SOURCE_DB_PORT, SOURCE_DB_USER, SOURCE_DB_PASSWORD, SOURCE_DB_NAME, SOURCE_DB_SSL
 *   TARGET_DB_HOST, TARGET_DB_PORT, TARGET_DB_USER, TARGET_DB_PASSWORD, TARGET_DB_NAME, TARGET_DB_SSL
 * The source is only ever read. The target must be empty: the script stops if a table already has rows.
 */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.join(__dirname, 'migrate.env') });

const BATCH_BYTES = 2 * 1024 * 1024; // keep each insert well under packet limits (product images are large)

function cfg(prefix) {
    const e = k => process.env[`${prefix}_DB_${k}`];
    if (!e('HOST')) throw new Error(`${prefix}_DB_HOST is not set in tools/migrate.env`);
    return {
        host: e('HOST'), port: Number(e('PORT') || 3306), user: e('USER'), password: e('PASSWORD'),
        database: e('NAME'), ssl: e('SSL') === 'false' ? undefined : { rejectUnauthorized: false, minVersion: 'TLSv1.2' },
        connectTimeout: 20000, supportBigNumbers: true, dateStrings: true, multipleStatements: false
    };
}

async function tablesOf(conn) {
    const [rows] = await conn.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
    return rows.map(r => r.t);
}

async function backup(src) {
    const dir = path.join(__dirname, '..', 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const summary = {};
    for (const t of await tablesOf(src)) {
        const [[create]] = await src.query(`SHOW CREATE TABLE \`${t}\``);
        const [rows] = await src.query(`SELECT * FROM \`${t}\``);
        fs.writeFileSync(path.join(dir, `${t}.json`), JSON.stringify({ create: create['Create Table'], rows }));
        summary[t] = rows.length;
        console.log(`  backed up ${t}: ${rows.length} rows`);
    }
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(`Backup saved in ${dir}`);
    return dir;
}

function adaptCreate(sql, isTidb) {
    // Foreign keys are created after the data is in, so table order does not matter.
    let s = sql.split('\n').filter(line => !/^\s*CONSTRAINT `[^`]+` FOREIGN KEY/.test(line)).join('\n');
    s = s.replace(/,(\s*\n\)\s*)/, '$1'); // drop the comma left before the closing bracket
    s = s.replace(/\sAUTO_INCREMENT=\d+/, '');
    // Keep receipt numbers sequential on TiDB (it hands out ids in large jumps by default).
    if (isTidb && /AUTO_INCREMENT/.test(s)) s = s.replace(/\)\s*ENGINE=/, ') AUTO_ID_CACHE=1 ENGINE=');
    return s;
}

// Some hosts (Aiven) turn on ANSI_QUOTES, which makes SHOW CREATE TABLE use "double quotes"
// that other servers reject. Turn it off for this session so table definitions use backticks.
async function openSource() {
    const c = await mysql.createConnection(cfg('SOURCE'));
    const [[m]] = await c.query('SELECT @@SESSION.sql_mode AS mode');
    const mode = String(m.mode || '').split(',').filter(x => x && x !== 'ANSI_QUOTES' && x !== 'ANSI').join(',');
    await c.query('SET SESSION sql_mode = ?', [mode]);
    return c;
}

async function migrate() {
    const src = await openSource();
    const dst = await mysql.createConnection(cfg('TARGET'));
    const [[sv]] = await src.query('SELECT VERSION() v');
    const [[dv]] = await dst.query('SELECT VERSION() v');
    const isTidb = /tidb/i.test(dv.v);
    console.log(`Source: ${sv.v}\nTarget: ${dv.v}${isTidb ? ' (TiDB)' : ''}`);

    console.log('\n1. Backing up the source first');
    await backup(src);

    const tables = await tablesOf(src);
    const existing = new Set(await tablesOf(dst));
    for (const t of tables) {
        if (!existing.has(t)) continue;
        const [[c]] = await dst.query(`SELECT COUNT(*) n FROM \`${t}\``);
        if (Number(c.n) > 0) throw new Error(`Target table ${t} already has ${c.n} rows. Use an empty database.`);
    }

    console.log('\n2. Creating tables on the target');
    const fks = [];
    for (const t of tables) {
        const [[create]] = await src.query(`SHOW CREATE TABLE \`${t}\``);
        const original = create['Create Table'];
        for (const m of original.matchAll(/CONSTRAINT `([^`]+)` (FOREIGN KEY[^\n]*?)(?:,)?$/gm)) {
            fks.push(`ALTER TABLE \`${t}\` ADD CONSTRAINT \`${m[1]}\` ${m[2]}`);
        }
        if (existing.has(t)) await dst.query(`DROP TABLE \`${t}\``);
        let sql = adaptCreate(original, isTidb);
        try {
            await dst.query(sql);
        } catch (err) {
            // Older servers may not know MySQL 8's default collation.
            sql = sql.replace(/utf8mb4_0900_ai_ci/g, 'utf8mb4_general_ci');
            await dst.query(sql);
        }
        console.log(`  created ${t}`);
    }

    console.log('\n3. Copying rows');
    await dst.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of tables) {
        const [rows] = await src.query(`SELECT * FROM \`${t}\``);
        if (!rows.length) { console.log(`  ${t}: 0 rows`); continue; }
        const cols = Object.keys(rows[0]);
        const insert = `INSERT INTO \`${t}\` (${cols.map(c => `\`${c}\``).join(',')}) VALUES ?`;
        let batch = [], size = 0;
        const flush = async () => { if (batch.length) { await dst.query(insert, [batch]); batch = []; size = 0; } };
        for (const r of rows) {
            const values = cols.map(c => r[c]);
            batch.push(values);
            size += values.reduce((n, v) => n + (v === null ? 4 : String(v).length), 0);
            if (size > BATCH_BYTES || batch.length >= 500) await flush();
        }
        await flush();
        console.log(`  ${t}: ${rows.length} rows`);
    }

    console.log('\n4. Restoring foreign keys and id counters');
    for (const fk of fks) {
        await dst.query(fk).catch(err => console.warn(`  could not add foreign key (${err.message}): ${fk}`));
    }
    await dst.query('SET FOREIGN_KEY_CHECKS = 1');
    for (const t of tables) {
        const [cols] = await dst.query(`SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA LIKE '%auto_increment%'`, [t]);
        if (!cols.length) continue;
        const [[m]] = await dst.query(`SELECT COALESCE(MAX(\`${cols[0].c}\`), 0) + 1 AS next FROM \`${t}\``);
        await dst.query(`ALTER TABLE \`${t}\` AUTO_INCREMENT = ${Number(m.next)}`).catch(() => {});
    }

    console.log('\n5. Checking row counts');
    let ok = true;
    for (const t of tables) {
        const [[a]] = await src.query(`SELECT COUNT(*) n FROM \`${t}\``);
        const [[b]] = await dst.query(`SELECT COUNT(*) n FROM \`${t}\``);
        const same = Number(a.n) === Number(b.n);
        ok = ok && same;
        console.log(`  ${same ? 'OK  ' : 'DIFF'} ${t}: source ${a.n}, target ${b.n}`);
    }
    await src.end(); await dst.end();
    if (!ok) { console.error('\nSome tables do not match. Do NOT switch Vercel over yet.'); process.exit(1); }
    console.log('\nAll tables match. You can now point Vercel at the new database.');
}

(async () => {
    const mode = process.argv[2];
    try {
        if (mode === 'backup') {
            const src = await openSource();
            await backup(src);
            await src.end();
        } else if (mode === 'migrate') {
            await migrate();
        } else {
            console.log('Usage: node tools/migrate-db.js backup | migrate');
            process.exit(1);
        }
    } catch (err) {
        console.error('\nStopped:', err.message);
        process.exit(1);
    }
})();
