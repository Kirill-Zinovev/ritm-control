import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ensureOfficeStockSchema } from '../scripts/office-stock-schema.mjs';

test('office upgrades back up committed WAL and preserve sheet entries through each schema version', async t=>{
  const root = mkdtempSync(path.join(tmpdir(),'ritm-stock-schema-'));
  t.after(()=>{
    for (const name of readdirSync(root)) unlinkSync(path.join(root,name));
    rmdirSync(root);
  });
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json',import.meta.url),'utf8'));
  const migrations = journal.entries.map(({tag})=>({
    tag,statements:readFileSync(new URL('../drizzle/'+tag+'.sql',import.meta.url),'utf8')
      .split('--> statement-breakpoint').map(sql=>sql.trim()).filter(Boolean),
  }));
  const dbFile = path.join(root,'printing.sqlite');
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    for (const migration of migrations.slice(0,3)) {
      for (const sql of migration.statements) db.exec(sql);
    }
    db.prepare(`INSERT INTO printing_supplies (id,name,department,status,sort_order,market)
      VALUES ('existing','Существующая поставка','box','open',0,'OZON')`).run();
    const beforeDeletion = migrations.slice(0,7);
    const migration = await ensureOfficeStockSchema(dbFile,beforeDeletion);
    assert.ok(migration.migrated);
    const fallback = new DatabaseSync(migration.backupPath,{readOnly:true});
    try {
      assert.equal(fallback.prepare('SELECT name FROM printing_supplies').get().name,'Существующая поставка');
      assert.equal(fallback.prepare('PRAGMA table_info(printing_supplies)').all()
        .some(column=>column.name==='kind' || column.name==='stock_created_at'),false);
      assert.equal(fallback.prepare('PRAGMA table_info(printing_fbs_fbo_sheets)').all().length,0);
    } finally {
      fallback.close();
    }
    const existing = db.prepare('SELECT kind,retired,stock_created_at FROM printing_supplies').get();
    assert.equal(existing.kind,'supply');
    assert.equal(existing.retired,0);
    assert.equal(existing.stock_created_at,null);
    db.prepare(`INSERT INTO printing_fbs_fbo_sheets
      (work_date, employee_id, employee_name, acrylic_fbs, acrylic_fbo, pet_fbs, pet_fbo, updated_at, revision)
      VALUES ('2026-12-02', 'e1', 'Артём', 120, 80, 45, 30, '2026-12-02T09:00:00.000Z', 1)`).run();
    assert.deepEqual(await ensureOfficeStockSchema(dbFile,beforeDeletion),{migrated:false,backupPath:null});
    const beforeSupplySheets = migrations.slice(0,8);
    const deletionUpgrade = await ensureOfficeStockSchema(dbFile,beforeSupplySheets);
    assert.equal(deletionUpgrade.migrated,true);
    const deletionBackup = new DatabaseSync(deletionUpgrade.backupPath,{readOnly:true});
    try {
      assert.equal(deletionBackup.prepare('SELECT acrylic_fbs FROM printing_fbs_fbo_sheets').get().acrylic_fbs,120);
      assert.equal(deletionBackup.prepare('PRAGMA table_info(printing_fbs_fbo_sheets)').all()
        .some(column=>column.name==='deleted_at'),false);
    } finally {
      deletionBackup.close();
    }
    assert.deepEqual(await ensureOfficeStockSchema(dbFile,beforeSupplySheets),{migrated:false,backupPath:null});
    const beforeAutoAllocation = migrations.slice(0,9);
    const supplySheetsUpgrade = await ensureOfficeStockSchema(dbFile,beforeAutoAllocation);
    assert.equal(supplySheetsUpgrade.migrated,true);
    const supplySheetsBackup = new DatabaseSync(supplySheetsUpgrade.backupPath,{readOnly:true});
    try {
      assert.equal(supplySheetsBackup.prepare('SELECT acrylic_fbs FROM printing_fbs_fbo_sheets').get().acrylic_fbs,120);
      assert.equal(supplySheetsBackup.prepare('PRAGMA table_info(printing_fbs_fbo_sheets)').all()
        .some(column=>column.name==='fbo_allocations'),false);
      assert.equal(supplySheetsBackup.prepare('PRAGMA table_info(printing_fbo_supply_plans)').all().length,0);
      assert.equal(supplySheetsBackup.prepare('PRAGMA table_info(printing_fbo_article_materials)').all().length,0);
    } finally {
      supplySheetsBackup.close();
    }
    const entry = db.prepare('SELECT acrylic_fbs, deleted_at, fbo_allocations FROM printing_fbs_fbo_sheets').get();
    assert.deepEqual({...entry},{acrylic_fbs:120,deleted_at:null,fbo_allocations:'[]'});
    assert.equal(db.prepare('SELECT count(*) AS count FROM printing_fbo_supply_plans').get().count,0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM printing_fbo_article_materials').get().count,0);

    const manual = JSON.stringify([{supplyId:'existing',acrylic:25,pet:10}]);
    db.prepare('UPDATE printing_fbs_fbo_sheets SET fbo_allocations=?').run(manual);
    const autoAllocationUpgrade = await ensureOfficeStockSchema(dbFile,migrations.slice(0,10));
    assert.equal(autoAllocationUpgrade.migrated,true);
    const autoAllocationBackup = new DatabaseSync(autoAllocationUpgrade.backupPath,{readOnly:true});
    try {
      assert.equal(autoAllocationBackup.prepare('SELECT fbo_allocations FROM printing_fbs_fbo_sheets').get().fbo_allocations,manual);
      assert.equal(autoAllocationBackup.prepare('PRAGMA table_info(printing_fbs_fbo_sheets)').all()
        .some(column=>column.name==='fbo_allocation_mode'),false);
    } finally {
      autoAllocationBackup.close();
    }
    const preserved = db.prepare('SELECT fbo_allocations, fbo_allocation_mode FROM printing_fbs_fbo_sheets').get();
    assert.deepEqual({...preserved},{fbo_allocations:manual,fbo_allocation_mode:'manual'});
    const reviewerUpgrade = await ensureOfficeStockSchema(dbFile,migrations);
    assert.equal(reviewerUpgrade.migrated,true);
    const reviewerBackup = new DatabaseSync(reviewerUpgrade.backupPath,{readOnly:true});
    try {
      assert.equal(reviewerBackup.prepare('PRAGMA table_info(printing_reviewer_pin)').all().length,0);
      assert.equal(reviewerBackup.prepare('SELECT fbo_allocations FROM printing_fbs_fbo_sheets').get().fbo_allocations,manual);
    } finally { reviewerBackup.close(); }
    assert.equal(db.prepare('SELECT count(*) AS count FROM printing_reviewer_pin').get().count,0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM printing_reviewer_setup').get().count,0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM printing_reviewer_sessions').get().count,0);
    assert.deepEqual(await ensureOfficeStockSchema(dbFile,migrations),{migrated:false,backupPath:null});
  } finally {
    db.close();
  }
});
