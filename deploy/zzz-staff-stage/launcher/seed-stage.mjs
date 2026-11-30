import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const apps = ['ritm', 'assembly', 'printing'];
const expectedManifest = '165ebfecc296b5006c12e66a6344511e7828ce75be94213e167d18365f312301';
const [action, stageArg, kitArg] = process.argv.slice(2);
assert.ok(['seed', 'verify'].includes(action) && stageArg && kitArg && path.isAbsolute(stageArg) && path.isAbsolute(kitArg), 'Invalid stage arguments');
const stage = await realpath(stageArg), kit = await realpath(kitArg);
assert.ok(path.basename(path.dirname(stage)) === 'staff-stage-20261130', 'Unexpected stage parent');
assert.ok(action === 'seed' ? /^prepare-(?:[a-f0-9]{16}|[a-f0-9]{32})$/.test(path.basename(stage)) : /^(current|prepare-(?:[a-f0-9]{16}|[a-f0-9]{32}))$/.test(path.basename(stage)), 'Unexpected stage name');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const { d1Options, compatibilityDate } = await import(pathToFileURL(path.join(kit, 'local-schema.mjs')));

async function dbPath(app) {
  const dir = d1Options(app, stage).d1Persist;
  const files = (await readdir(dir, { recursive: true })).filter(f => /^[a-f0-9]{64}\.sqlite$/.test(path.basename(f)));
  assert.equal(files.length, 1, 'Expected one persistent SQLite database: ' + app);
  const p = path.join(dir, files[0]);
  assert.equal(await realpath(p), p, 'Unexpected link in database directory');
  return p;
}

function verifyDatabase(db, app) {
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok', app + ': SQLite quick_check failed');
  const table = { ritm: 'sqlite_schema', assembly: 'av2_supplies', printing: 'printing_supplies' }[app];
  assert.ok(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n > 0, app + ': empty stage database');
}

function migratePrinting(db, migrations) {
  // These changes apply to an unpublished copy. Each pair must be entirely old or entirely new.
  const columns = table => db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name);
  const paired = (a, b) => { assert.equal(a, b, 'Incomplete print database migration'); return a; };
  const sizes = () => paired(columns('printing_catalog_cards').includes('size'), columns('printing_catalog_sync').includes('format_version'));
  const cutterRule = table => /'cutter'/.test(db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(table)?.sql || '');
  const cutter = () => paired(cutterRule('printing_sessions'), cutterRule('printing_login_attempts'));
  const checks = { '0001_catalog_sizes': sizes, '0002_cutter_access': cutter };
  assert.deepEqual(migrations.map(m => m.tag), ['0000_printing', ...Object.keys(checks)]);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { tag, statements } of migrations.slice(1)) {
      if (!checks[tag]()) for (const statement of statements) db.exec(statement);
      assert.ok(checks[tag](), 'Unconfirmed migration ' + tag);
    }
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function seed() {
  const { Miniflare } = createRequire(path.join(kit, 'package.json'))('miniflare');
  const receipts = await json(path.join(stage, 'db', 'database-verification.json'));
  const migrations = await json(path.join(stage, 'program', 'printing', 'migrations.json'));
  for (const name of apps) {
    const receipt = receipts[name];
    assert.ok(receipt && new RegExp('^' + name + '(?:-[0-9TZ-]+)?\\.sql$').test(receipt.file) &&
      /^[a-f0-9]{64}$/.test(receipt.sha256) && Number.isFinite(Date.parse(receipt.capturedAt)), 'Unverified database recovery receipt: ' + name);
    const opts = d1Options(name, stage);
    assert.equal(await lstat(opts.d1Persist).then(() => true, e => { if (e.code !== 'ENOENT') throw e; return false; }), false, 'Stage database already exists');
    const mf = new Miniflare({ ...opts, host: '127.0.0.1', port: 0, modules: true, compatibilityDate,
      script: 'export default {fetch(){return new Response(null)}}' });
    try { await (await mf.getD1Database('DB')).prepare('CREATE TABLE allocating_stage(id INTEGER PRIMARY KEY)').run(); }
    finally { await mf.dispose(); }
    const target = await dbPath(name);
    const placeholder = new DatabaseSync(target);
    try { assert.equal(placeholder.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
    finally { placeholder.close(); }
    await copyFile(path.join(stage, 'db', name + '.sqlite'), target);
    const copy = new DatabaseSync(target);
    try {
      if (name === 'printing') migratePrinting(copy, migrations);
      verifyDatabase(copy, name);
    } finally { copy.close(); }
  }
  const service = Object.fromEntries(['assembly','printing','kpi'].map(key => [key, randomBytes(32).toString('hex')]));
  service.activatedAt = Date.now();
  await writeFile(path.join(stage, 'service.json'), JSON.stringify(service), { flag: 'wx', mode: 0o600 });
  await writeFile(path.join(stage, 'stage.json'), JSON.stringify({ format: 1, source: expectedManifest,
    seededAt: new Date().toISOString(), capturedAt: Object.fromEntries(apps.map(app => [app, receipts[app].capturedAt])) }), { flag: 'wx' });
}

async function verify() {
  const receipt = await json(path.join(stage, 'stage.json'));
  assert.ok(receipt.format === 1 && receipt.source === expectedManifest, 'Unexpected stage receipt');
  const service = await json(path.join(stage, 'service.json'));
  const keys = ['assembly','printing','kpi'].map(key => service[key]);
  assert.ok(keys.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) && new Set(keys).size === keys.length && Number.isSafeInteger(service.activatedAt), 'Invalid private stage configuration');
  for (const name of apps) {
    const db = new DatabaseSync(await dbPath(name), { readOnly: true });
    try { verifyDatabase(db, name); } finally { db.close(); }
  }
  const media = await json(path.join(stage, 'r2-bulk', 'r2-verification.json'));
  assert.equal(media.objects, 5530);
  assert.equal(media.bytes, 203499438);
  assert.equal(media.verified.length, media.objects);
  const storage = path.join(stage, 'r2-bulk', 'storage');
  assert.ok((await readdir(storage)).length > 0, 'Stage media storage missing');
  for (const app of ['main', 'assembly126', 'printing']) {
    const serverEntry = app === 'main' ? 'server/index.js' : 'server/index.mjs';
    for (const entry of [serverEntry, 'client/index.html']) assert.ok((await lstat(path.join(stage, 'program', app, entry))).isFile());
  }
  console.log('Проверены три базы, хранилище фотографий и этикеток, файлы трёх приложений.');
}

if (action === 'seed') await seed();
await verify();
