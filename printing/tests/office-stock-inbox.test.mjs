import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncPrintingStock } from '../scripts/office-stock-inbox.mjs';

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
    assert.equal(sync(1, [row]).changed, 1);
    const read = () => db.prepare('SELECT * FROM printing_positions WHERE supply_id=?').get(group.id);
    const progress = JSON.parse(read().payload);
    progress.printed = 25;
    progress.cut = 15;
    progress.rolls[0].printed = 25;
    progress.rolls[0].cut = 15;
    db.prepare('UPDATE printing_positions SET payload=?, revision=1, printed=25, cut=15').run(JSON.stringify(progress));
    assert.equal(sync(2, [{ ...row, plan: 45 }]).changed, 1);
    assert.equal(sync(2, [{ ...row, plan: 45 }]).changed, 0);
    assert.equal(sync(1, [row]).changed, 0);
    assert.equal(read().plan, 45);
    assert.equal(read().printed, 25);
    assert.equal(read().cut, 15);
    assert.deepEqual(JSON.parse(read().payload).rolls, progress.rolls);
    assert.throws(() => sync(3, []), /не подтвердил состояние/);
    assert.equal(read().stock_archived, 0);
    assert.equal(sync(3, [], [row.rawUid]).changed, 1);
    assert.equal(read().stock_archived, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM printing_positions').get().n, 1);
    assert.equal(db.prepare('SELECT status FROM printing_supplies').get().status, 'completed');
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
