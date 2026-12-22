const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

function createSchema(db) {
  const dir = path.join(__dirname, '../../src-tauri/src');
  const migration = fs.readFileSync(path.join(dir, 'migration.rs'), 'utf8');
  for (const name of ['migrations', 'financial_migrations']) {
    const statements = migration.split('let ' + name + ' = [')[1].split('];')[0];
    for (const [, sql] of statements.matchAll(/^\s*"(.+)",/gm)) {
      try { db.exec(sql); } catch (e) { if (!e.message.includes('duplicate column name')) throw e; }
    }
  }
  for (const file of ['billing_tables.sql', 'billing.sql', 'professions.sql']) {
    db.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
}

function query(db, kind, sql, params = []) {
  const values = [];
  const statement = db.prepare(sql.replace(/\$(\d+)/g, (_, n) => {
    const v = params[Number(n) - 1];
    values.push(typeof v === 'boolean' ? Number(v) : v);
    return '?';
  }));
  if (kind === 'select') return statement.all(...values);
  const result = statement.run(...values);
  return { rowsAffected: result.changes, lastInsertId: Number(result.lastInsertRowid) };
}

async function withBrowser(test) {
  const { createServer } = await import('vite');
  const server = await createServer({
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
    logLevel: 'error',
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch({ channel: 'chromium', headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ locale: 'en-US', timezoneId: 'Europe/Athens', viewport: { width: 1440, height: 900 } });
    await test(page, server.resolvedUrls.local[0]);
  } finally {
    await browser?.close();
    await server.close();
  }
}

module.exports = { createSchema, query, withBrowser };
