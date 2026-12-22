// Run the real menu, hook and plugin JS. Redirect IPC to disposable databases
// and the Rust test binary so no command can resolve a user's database path.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { withBrowser, createSchema, query } = require('./browser-fixture.cjs');

async function run(page, url) {
  const artifacts = execFileSync('cargo', ['test', '--lib', '--manifest-path', 'src-tauri/Cargo.toml',
    '--no-run', '--message-format=json'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const binary = artifacts.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(item => item.executable).executable;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'au-restore-'));
  const live = path.join(root, 'accountant.db');
  const selected = path.join(root, 'January  copy.db');
  const other = path.join(root, 'January copy.db');
  const calls = [];
  let db, confirmation, fail = true;
  function native(command, source) {
    calls.push([command, source]);
    const output = execFileSync(binary, ['restore_fixture_command', '--ignored', '--nocapture'], {
      encoding: 'utf8', env: { ...process.env, RESTORE_FIXTURE: path.basename(root),
        RESTORE_SOURCE: source, RESTORE_COMMAND: command },
    });
    const result = JSON.parse(output.match(/RESULT=(.+)/)[1]);
    if (result.Err) throw Error(result.Err);
    return result.Ok;
  }
  try {
    for (const [file, name] of [[live, 'Αρχική'], [selected, 'Επιλεγμένη'], [other, 'Άλλη']]) {
      const fixture = new Database(file);
      createSchema(fixture);
      fixture.prepare('INSERT INTO clients(name) VALUES (?)').run(name);
      if (file === selected) {
        fixture.exec(`INSERT INTO task_types(name) VALUES ('Α'),('Β');
          INSERT INTO professions(name) VALUES ('Α'),('Β'),('Γ');
          INSERT INTO client_task_assignments(client_id, task_type_id, start_date) VALUES (1,1,'2024-01-01');
          INSERT INTO monthly_task_status(client_id,task_type_id,year,month) VALUES
          (1,1,2024,1),(1,1,2024,2),(1,1,2024,3),(1,1,2024,4);`);
      }
      fixture.close();
    }
    await page.exposeFunction('fixtureInvoke', async (command, args = {}) => {
      switch (command) {
        case 'migrate_legacy_database': return { migrated: false };
        case 'migrate_database': case 'log_event': return null;
        case 'prepare_backup_area': return { manualDir: root, lastAutoMs: Date.now() };
        case 'plugin:sql|load':
          assert.equal(args.db, 'sqlite:accountant.db');
          if (!db?.open) db = new Database(live);
          return args.db;
        case 'plugin:sql|close': db.close(); return true;
        case 'plugin:sql|select': return query(db, 'select', args.query, args.values);
        case 'plugin:sql|execute': {
          const result = query(db, 'execute', args.query, args.values);
          return [result.rowsAffected, result.lastInsertId];
        }
        case 'plugin:dialog|open': return selected;
        case 'plugin:dialog|message': confirmation = args.message; return 'Επαναφορά';
        case 'inspect_backup_database': return native(command, args.sourcePath);
        case 'restore_database_file':
          assert.equal(db.open, false);
          if (fail) fs.writeFileSync(live + '-shm', '');
          try { return native(command, args.sourcePath); }
          finally { if (fail) fs.unlinkSync(live + '-shm'); }
        default: throw Error('Unsupported fixture command ' + command);
      }
    });
    await page.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: window.fixtureInvoke }; });
    await page.goto(url);
    await page.getByRole('button', { name: 'Επαγγέλματα', exact: true }).click();
    assert.equal(db.prepare('SELECT count(*) n FROM professions').get().n, 7);
    const profession = db.prepare("SELECT id FROM professions WHERE name='Ξενοδοχείο'").get().id;
    db.prepare('UPDATE clients SET profession_id=?').run(profession);
    db.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON professions
      BEGIN SELECT RAISE(ABORT, 'fixture rejected deletion'); END;`);
    const removeProfession = async () => {
      await page.locator('.task-item').filter({ hasText: 'Ξενοδοχείο' }).getByRole('button', {name:'Διαγραφή'}).click();
      await page.getByRole('button', {name:'Ναι, διέγραψε'}).click();
      await page.getByRole('dialog').waitFor({state:'hidden'});
    };
    await removeProfession();
    await page.getByText(/fixture rejected deletion/).waitFor();
    assert.equal(db.prepare("SELECT id FROM professions WHERE name='Ξενοδοχείο'").get().id, profession);
    assert.equal(db.prepare('SELECT profession_id FROM clients').get().profession_id, profession);
    db.exec('DROP TRIGGER reject_delete');
    await removeProfession();
    assert.equal(db.prepare('SELECT profession_id FROM clients').get().profession_id, null);
    await page.reload();
    await page.getByRole('button', { name: 'Αρχείο', exact: true }).waitFor();
    assert.equal(db.prepare('SELECT count(*) n FROM professions').get().n, 6);
    assert.equal(db.prepare("SELECT id FROM professions WHERE name='Ξενοδοχείο'").get(), undefined);
    console.log('PASS first launch, atomic profession deletion and customised catalogue after restart');

    async function restore() {
      await page.getByRole('button', { name: 'Αρχείο', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Επαναφορά από αντίγραφο' }).click();
    }
    await restore();
    await page.getByText(/Αποτυχία επαναφοράς/).first().waitFor();
    assert.match(confirmation, /1 πελάτης, 2 εργασίες, 1 ανάθεση, 4 μηνιαίες καταστάσεις, 3 επαγγέλματα/);
    assert.deepEqual(calls, [['inspect_backup_database', selected], ['restore_database_file', selected]]);
    assert.equal(db.prepare('SELECT name FROM clients').get().name, 'Αρχική');
    await page.evaluate(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const options = { db: 'sqlite:accountant.db', values: [] };
      await invoke('plugin:sql|execute', { ...options, query: "UPDATE clients SET name='Διόρθωση'" });
    });
    assert.equal(db.prepare('SELECT name FROM clients').get().name, 'Διόρθωση');
    assert.equal(fs.readdirSync(root).some(file => file.includes('.restore-')), false);
    console.log('PASS failed restore preserves the original and permits edits in the same session');
    fail = false;
    await Promise.all([page.waitForEvent('load'), restore()]);
    await page.getByRole('button', { name: 'Αρχείο', exact: true }).waitFor();
    assert.equal(db.prepare('SELECT name FROM clients').get().name, 'Επιλεγμένη');
    assert.equal(db.prepare('SELECT count(*) n FROM professions').get().n, 3);
    assert.deepEqual(calls.slice(2), calls.slice(0, 2));
    console.log('PASS confirmation and restore use exactly the selected backup and native counts');
  } finally {
    await page.close();
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

withBrowser(run).catch(err => { console.error(err); process.exitCode = 1; });
