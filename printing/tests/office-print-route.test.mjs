import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyPrintingAreaRepair, applyPrintingRoute, cancelPrintingRoute, inspectPrintingAreaRepair, inspectPrintingRouteSource, readPrintingRouteReceipt,
} from '../scripts/office-print-route.mjs';

const from = 'RITM_LOCAL_D1_ROLL_PRINTING:501';
const to = 'RITM_LOCAL_D1_BOX_PRINTING:502';
const article = 'PT0001.A0277';
const shipment = 'Ozon Москва 1 магазин';
const source = { supplyId:from,rowId:'501::roll-source:5',department:'roll',article,plan:15,
  machine:'2-GO',extension:'CBI',expectedRevision:0 };
const target = { supplyId:to,department:'box',row:{ id:'502::box-route:8',rawUid:'new-box-route',article,
  catalogStore:'1',plan:15,machine:'XEROX',extension:'X',size:'22×16',sheetsInProduct:3,multiplicity:4 } };

function open(dbFile, use) {
  const db = new DatabaseSync(dbFile);
  try { return use(db); } finally { db.close(); }
}

function fixture(t) {
  const root = realpathSync(tmpdir());
  const folder = mkdtempSync(path.join(root,'ritm-route-test-'));
  t.after(() => {
    const resolved = realpathSync(folder);
    assert.equal(path.dirname(resolved),root);
    assert.match(path.basename(resolved),/^ritm-route-test-/);
    rmSync(resolved,{recursive:true});
  });
  const dbFile = path.join(folder,'printing.sqlite');
  open(dbFile,db => {
    db.exec(`
      CREATE TABLE printing_import(singleton INTEGER PRIMARY KEY,ready INTEGER);
      INSERT INTO printing_import VALUES(1,1);
      CREATE TABLE printing_supplies(id TEXT PRIMARY KEY,name TEXT,market TEXT,department TEXT,status TEXT,kind TEXT,retired INTEGER);
      CREATE TABLE printing_positions(supply_id TEXT,row_id TEXT,sort_order INTEGER,payload TEXT,plan INTEGER,
        printed REAL,cut REAL,cut_available REAL,revision INTEGER DEFAULT 0,stock_archived INTEGER DEFAULT 0,
        PRIMARY KEY(supply_id,row_id));
      CREATE TABLE printing_receipts(supply_id TEXT,payload TEXT,facts TEXT,commit_token TEXT);
    `);
    const insert = db.prepare("INSERT INTO printing_supplies VALUES(?,?, 'OZON', ?, 'open', 'supply', 0)");
    insert.run(from,shipment,'roll');
    insert.run(to,shipment,'box');
    db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut)
      VALUES(?,?,0,?,15,0,0)`).run(from,source.rowId,JSON.stringify({id:source.rowId,article,plan:15,
      machine:source.machine,extension:source.extension,printed:0,cut:0,rolls:[]}));
  });
  return dbFile;
}

const intent = () => ({operationId:randomUUID(),shipmentName:shipment,market:'OZON',source,target});
const counts = dbFile => open(dbFile,db => db.prepare('SELECT supply_id as id,count(*) as rows FROM printing_positions GROUP BY supply_id').all()
  .map(row => [row.id,row.rows]));

test('moves an untouched job between the two areas of one supply and is idempotent',t => {
  const dbFile = fixture(t);
  const request = intent();
  assert.equal(inspectPrintingRouteSource({dbFile,source}).hasWork,false);
  assert.equal(readPrintingRouteReceipt({dbFile,intent:request}),null);
  assert.equal(applyPrintingRoute({dbFile,intent:request}).status,'applied');
  assert.deepEqual(counts(dbFile),[[to,1]]);
  const box = open(dbFile,db=>JSON.parse(db.prepare('SELECT payload FROM printing_positions').get().payload));
  assert.equal(box.plan,15);
  assert.equal(box.machine,'XEROX');
  assert.equal(box.extension,'X');
  assert.equal(box.multiplicity,4);
  assert.equal(applyPrintingRoute({dbFile,intent:request}).status,'already-applied');
  assert.equal(readPrintingRouteReceipt({dbFile,intent:request}).targetRowId,target.row.id);
  assert.equal(applyPrintingRoute({dbFile,intent:{...request,shipmentName:'Иное имя'}}).status,'operation-conflict');
  assert.equal(inspectPrintingRouteSource({dbFile,source}),null);
});

test('preserves a job with recorded work even if its progress fields were reset',t => {
  const dbFile = fixture(t);
  open(dbFile,db => db.prepare("INSERT INTO printing_receipts VALUES(?, '[]', ?, 'employee')").run(from,
    JSON.stringify([{article,operation:'print',pieces:15}])));
  assert.equal(inspectPrintingRouteSource({dbFile,source}).hasWork,true);
  assert.equal(applyPrintingRoute({dbFile,intent:intent()}).status,'source-work-exists');
  assert.deepEqual(counts(dbFile),[[from,1]]);
});

test('cancellation before a pending apply is durable and blocks the delayed move',t => {
  const dbFile = fixture(t);
  const request = intent();
  const cancelled = { operationId:request.operationId,status:'cancelled' };
  const args = { dbFile,intent:request };
  assert.equal(readPrintingRouteReceipt(args),null);
  assert.deepEqual(cancelPrintingRoute(args),cancelled);
  assert.deepEqual(readPrintingRouteReceipt(args),cancelled);
  assert.deepEqual(applyPrintingRoute(args),cancelled);
  assert.deepEqual(cancelPrintingRoute(args),cancelled);
  assert.deepEqual(counts(dbFile),[[from,1]]);
  const conflicting = { dbFile,intent:{...request,shipmentName:'Иное имя'} };
  assert.throws(() => readPrintingRouteReceipt(conflicting),/с тем же идентификатором/);
  assert.equal(applyPrintingRoute(conflicting).status,'operation-conflict');
  assert.equal(cancelPrintingRoute(conflicting).status,'operation-conflict');
  assert.deepEqual(readPrintingRouteReceipt(args),cancelled);
  assert.deepEqual(counts(dbFile),[[from,1]]);
});

test('cancellation after a committed apply returns its receipt without undoing production',t => {
  const dbFile = fixture(t);
  const request = intent();
  const args = { dbFile,intent:request };
  assert.equal(applyPrintingRoute(args).status,'applied');
  const applied = { operationId:request.operationId,status:'already-applied',targetRowId:target.row.id };
  assert.deepEqual(cancelPrintingRoute(args),applied);
  assert.deepEqual(readPrintingRouteReceipt(args),applied);
  assert.deepEqual(cancelPrintingRoute(args),applied);
  assert.deepEqual(counts(dbFile),[[to,1]]);
  const conflicting = { dbFile,intent:{...request,shipmentName:'Иное имя'} };
  assert.equal(cancelPrintingRoute(conflicting).status,'operation-conflict');
  assert.deepEqual(readPrintingRouteReceipt(args),applied);
});

test('preserves the source when the target title is ambiguous or the source revision changed',t => {
  const dbFile = fixture(t);
  open(dbFile,db => db.prepare("INSERT INTO printing_supplies VALUES(?,?, 'OZON', 'box', 'open', 'supply', 0)")
    .run('RITM_LOCAL_D1_BOX_PRINTING:999',shipment));
  assert.equal(applyPrintingRoute({dbFile,intent:intent()}).status,'counterpart-ambiguous');
  open(dbFile,db => {
    db.exec("UPDATE printing_positions SET revision=revision+1");
    db.prepare('DELETE FROM printing_supplies WHERE id=?').run('RITM_LOCAL_D1_BOX_PRINTING:999');
  });
  assert.equal(applyPrintingRoute({dbFile,intent:intent()}).status,'source-changed');
  assert.deepEqual(counts(dbFile),[[from,1]]);
});

test('confirmed stock dimensions update only the exact active job and a retry is idempotent',t => {
  const dbFile = fixture(t);
  const job = { supplyId: from, rowId: source.rowId };
  const roll = { id:'legacy-roll', name:'п385', quantity:15, printed:7, cut:3 };
  const initialRow = {
    id: job.rowId, rawUid:'legacy-uid', article, machine:source.machine, extension:source.extension,
    size:'100х20', heightM:0.2, sheetsInProduct:1, plan:15, printed:7, cut:3, rolls:[roll],
  };
  open(dbFile, db => {
    db.prepare(`UPDATE printing_supplies SET name='Запасы склад',kind='stock' WHERE id=?`).run(from);
    db.prepare('UPDATE printing_positions SET payload=?,printed=7,cut=3,cut_available=4,revision=3')
      .run(JSON.stringify(initialRow));
    db.prepare("INSERT INTO printing_receipts VALUES(?, '[]', ?, 'employee')").run(from,
      JSON.stringify([{article,operation:'cut',pieces:3,rollId:roll.id}]));
  });
  const read = () => open(dbFile, db => ({
    row: { ...db.prepare('SELECT * FROM printing_positions').get() },
    journal: db.prepare('SELECT * FROM printing_receipts').all(),
  }));
  const before = read();
  const preview = inspectPrintingAreaRepair({ dbFile, target:job });
  assert.deepEqual(preview, { status:'ready', target:{
    ...job, rawUid:'legacy-uid', revision:3, supplyName:'Запасы склад', department:'roll',
    kind:'stock', market:'OZON', store:'', article, machine:source.machine, extension:source.extension,
    plan:15, size:'100х20', widthM:null, heightM:0.2, sheetsInProduct:1, areaPerPiece:null,
  } });
  const dimensions = { widthM:1, heightM:0.2, sheetsInProduct:1 };
  const apply = target => applyPrintingAreaRepair({ dbFile, target, dimensions });
  assert.equal(apply({ ...preview.target, store:'1' }).status,'stale');
  assert.deepEqual(read(),before);
  const saved = apply(preview.target);
  assert.deepEqual(saved,{status:'applied',target:{...preview.target,...dimensions,areaPerPiece:0.2,revision:4}});
  const after = read();
  assert.deepEqual(after, { ...before, row:{ ...before.row, revision:4,
    payload:JSON.stringify({ ...initialRow, ...dimensions, areaPerPiece:0.2 }) } });
  assert.deepEqual(apply(preview.target),{status:'unchanged',target:saved.target});
  assert.deepEqual(read(),after);
});

test('area repair rejects stale identity, conflicts with stored measurements, and inaccessible rows',t => {
  const dbFile = fixture(t);
  const job = { supplyId:from, rowId:source.rowId };
  const setRow = (fields, extra = '') => open(dbFile,db => {
    const stored = JSON.parse(db.prepare('SELECT payload FROM printing_positions').get().payload);
    db.prepare('UPDATE printing_positions SET payload=?'+extra).run(JSON.stringify({ ...stored, ...fields }));
  });
  setRow({catalogStore:'1',size:'100 × 20',sheetsInProduct:1});
  const probe = () => inspectPrintingAreaRepair({ dbFile, target:job });
  const dimensions = { widthM:1, heightM:0.2, sheetsInProduct:1 };
  const current = probe().target;
  const apply = (target, fields = dimensions) => applyPrintingAreaRepair({ dbFile, target, dimensions:fields }).status;
  assert.equal(current.store,'1');
  assert.equal(apply({ ...current, article:article+'(OZ)' }),'stale');
  assert.equal(apply(current,{...dimensions,widthM:2}),'conflict');
  assert.equal(apply(current,{...dimensions,sheetsInProduct:2}),'conflict');
  assert.equal(apply(current,{...dimensions,sheetsInProduct:1.5}),'conflict');
  setRow({},',revision=revision+1');
  assert.equal(apply(current),'stale');
  setRow({areaPerPiece:0.3});
  assert.equal(apply(probe().target),'conflict');
  assert.equal(probe().target.areaPerPiece,0.3);
  setRow({store:'2'});
  assert.deepEqual(probe(),{status:'unavailable'});
  setRow({store:'1'},',stock_archived=1');
  assert.equal(apply(current),'unavailable');
  open(dbFile,db => db.exec("UPDATE printing_positions SET stock_archived=0; UPDATE printing_supplies SET retired=1"));
  assert.deepEqual(probe(),{status:'unavailable'});
  assert.deepEqual(inspectPrintingAreaRepair({ dbFile, target:{ ...job, supplyId:to } }),{status:'unavailable'});
});
