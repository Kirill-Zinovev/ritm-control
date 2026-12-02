import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncPrintingStock } from '../scripts/office-stock-inbox.mjs';
import { rollPlan, summarize } from '../worker/workflow.mjs';

const group = {
  id: 'stock-roll-fixture-document:42',
  name: 'Запасы склад',
  department: 'roll',
  kind: 'stock',
  destination: 'warehouse',
  market: 'OZON',
};
const row = {
  rawUid: 'stock-item-uid',
  article: 'KI0055.A7841',
  plan: 30,
  printed: 20,
  cut: 10,
  rolls: [{ id: 'roll-1', name: 'п347', quantity: 30, printed: 20, cut: 10 }],
};

test('empty stock lists stay open even with the legacy completed status', () => {
  for (const department of ['box', 'roll']) {
    const stock = { ...group, department, status: 'completed' };
    assert.equal(summarize(stock, []).status, 'open');
    assert.equal(summarize(stock, []).count, 0);
    assert.equal(summarize(stock, [{ plan: 30, printed: 30, cut: 30 }]).status, 'completed');
    assert.equal(summarize({ ...stock, kind: 'supply' }, []).status, 'completed');
  }
});

test('the stock inbox merges a new plan by UID, preserves work, and keeps archived history', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ritm-stock-inbox-'));
  const dbFile = path.join(root, 'printing.sqlite');
  const db = new DatabaseSync(dbFile);
  try {
    const journal = JSON.parse(await readFile(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
    for (const { tag } of journal.entries) {
      db.exec(await readFile(new URL('../drizzle/' + tag + '.sql', import.meta.url), 'utf8'));
    }
    db.exec(`INSERT INTO printing_import(singleton,snapshot_id,captured_at,manifest,manifest_hash,ready)
      VALUES (1,'test','2026-11-30','{}','test',1)`);
    const sync = (sourceRevision, rows, archivedUids = []) => syncPrintingStock({
      dbFile, supply: { ...group, count: rows.length }, rows, archivedUids, department: 'roll', sourceRevision,
    });
    const status = () => db.prepare('SELECT status FROM printing_supplies WHERE id=?').get(group.id).status;
    assert.equal(sync(1, []).changed, 0);
    assert.equal(status(), 'open');
    assert.equal(sync(2, [row]).changed, 1);
    const read = () => db.prepare('SELECT * FROM printing_positions WHERE supply_id=?').get(group.id);
    const progress = JSON.parse(read().payload);
    progress.printed = 25;
    progress.cut = 15;
    progress.rolls[0].printed = 25;
    progress.rolls[0].cut = 15;
    db.prepare('UPDATE printing_positions SET payload=?, revision=1, printed=25, cut=15').run(JSON.stringify(progress));
    assert.equal(sync(3, [{ ...row, plan: 45 }]).changed, 1);
    assert.equal(sync(3, [{ ...row, plan: 45 }]).changed, 0);
    assert.equal(sync(1, [row]).changed, 0);
    assert.equal(read().plan, 45);
    assert.equal(read().printed, 25);
    assert.equal(read().cut, 15);
    assert.deepEqual(JSON.parse(read().payload).rolls, progress.rolls);
    assert.throws(() => sync(4, []), /не подтвердил состояние/);
    assert.equal(read().stock_archived, 0);
    assert.equal(sync(4, [], [row.rawUid]).changed, 1);
    assert.equal(read().stock_archived, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM printing_positions').get().n, 1);
    assert.equal(status(), 'completed');
    assert.equal(sync(5, [{ ...row, rawUid: 'next-stock-item-uid' }], [row.rawUid]).changed, 1);
    assert.equal(status(), 'open');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM printing_positions WHERE stock_archived=1').get().n, 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('local roll stock fills only missing confirmed area without changing the work or requiring a plan change', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ritm-stock-area-'));
  const dbFile = path.join(root, 'printing.sqlite');
  const db = new DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const journal = JSON.parse(await readFile(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const { tag } of journal.entries) {
    db.exec(await readFile(new URL('../drizzle/' + tag + '.sql', import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO printing_import(singleton,snapshot_id,captured_at,manifest,manifest_hash,ready)
    VALUES (1,'test','2026-11-30','{}','test',1)`);

  const missing = { ...row, machine: 'УФ', sheetsInProduct: 1 };
  const known = { ...missing, rawUid: 'known-stock-area', areaPerPiece: 0.3 };
  const sync = (sourceRevision, next, stockMode = 'local') => syncPrintingStock({
    dbFile, supply: { ...group, count: 2 }, rows: [next, known], archivedUids: [],
    department: 'roll', sourceRevision, stockMode,
  });
  assert.equal(sync(1, missing).changed, 2);
  db.prepare('UPDATE printing_positions SET cut_available=7 WHERE row_id=?').run(missing.rawUid);
  const read = uid => db.prepare('SELECT * FROM printing_positions WHERE row_id=?').get(uid);
  const before = read(missing.rawUid);
  assert.equal(JSON.parse(before.payload).areaPerPiece, null);
  assert.equal(sync(2, { ...missing, size: '100х20', plannedArea: 6 }).changed, 0);
  assert.equal(sync(3, { ...missing, areaPerPiece: 0.2, machine: '2-GO' }).changed, 0);
  assert.equal(sync(4, { ...missing, areaPerPiece: 0.2, sheetsInProduct: 2 }).changed, 0);
  assert.equal(sync(5, { ...missing, areaPerPiece: 0.2 }, 'legacy').changed, 0);
  assert.deepEqual(read(missing.rawUid), before);

  assert.equal(sync(6, { ...missing, areaPerPiece: 0.2 }).changed, 1);
  const restored = read(missing.rawUid);
  const payload = JSON.parse(restored.payload);
  assert.deepEqual(payload, { ...JSON.parse(before.payload), areaPerPiece: 0.2 });
  assert.deepEqual({ ...restored }, { ...before, payload: restored.payload, revision: before.revision + 1 });
  assert.equal(sync(6, { ...missing, areaPerPiece: 0.2 }).changed, 0);
  assert.equal(sync(7, { ...missing, areaPerPiece: 0.4 }).changed, 0);
  assert.deepEqual(read(missing.rawUid), restored);
  assert.equal(JSON.parse(read(known.rawUid).payload).areaPerPiece, 0.3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM printing_receipts').get().n, 0);

  const print = rollPlan(group, {
    command: 'work', operation: 'print',
    items: [{ rowId: missing.rawUid, rollId: 'roll-1', quantity: 10, expectedQuantity: 30, expectedActual: 20 }],
  }, new Map([[missing.rawUid, { row: payload, revision: restored.revision }]]), '2026-12-02T09:00:00Z');
  assert.equal(print.facts[0].area, 2);
  assert.equal(print.changes[0].row.printed, 30);
});
