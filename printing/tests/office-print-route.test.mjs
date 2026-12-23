import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  applyPrintingAreaRepair, applyPrintingRoute, cancelPrintingRoute, inspectPrintingAreaRepair, inspectPrintingRouteSource,
  listPrintingSupplyGeometryCandidates, readPrintingRouteReceipt,
} from '../scripts/office-print-route.mjs';
import { syncPrintingStock } from '../scripts/office-stock-inbox.mjs';
import { rollPlan } from '../worker/workflow.mjs';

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
      CREATE TABLE printing_supplies(id TEXT PRIMARY KEY,name TEXT,market TEXT,department TEXT,status TEXT,kind TEXT,
        retired INTEGER DEFAULT 0,sort_order INTEGER DEFAULT 0,stock_destination TEXT,
        stock_source_revision INTEGER DEFAULT 0,stock_created_at TEXT);
      CREATE TABLE printing_positions(supply_id TEXT,row_id TEXT,sort_order INTEGER,payload TEXT,plan INTEGER,
        printed REAL,cut REAL,cut_available REAL,revision INTEGER DEFAULT 0,stock_archived INTEGER DEFAULT 0,
        PRIMARY KEY(supply_id,row_id));
      CREATE TABLE printing_receipts(supply_id TEXT,payload TEXT,facts TEXT,commit_token TEXT);
    `);
    const insert = db.prepare(`INSERT INTO printing_supplies(id,name,market,department,status,kind)
      VALUES(?,?, 'OZON', ?, 'open', 'supply')`);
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

test('requires a reviewed quantity and enforces the destination format',t => {
  const dbFile = fixture(t);
  const request = intent();
  request.target = { ...target, row:{ ...target.row, plan:16 } };
  assert.throws(() => applyPrintingRoute({ dbFile,intent:request }), /реквизиты/);
  assert.throws(() => applyPrintingRoute({ dbFile,intent:{ ...request, reviewedPlan:15 } }), /реквизиты/);
  assert.throws(() => applyPrintingRoute({ dbFile,intent:{ ...intent(), reviewedPlan:15 } }), /кратности Xerox/);
  const reviewed = { ...request, reviewedPlan:16 };
  assert.equal(applyPrintingRoute({ dbFile,intent:reviewed }).status,'applied');
  assert.equal(applyPrintingRoute({ dbFile,intent:reviewed }).status,'already-applied');
  assert.equal(inspectPrintingRouteSource({ dbFile, source:{ supplyId:to, rowId:target.row.id } }).plan,16);
});

test('replaces an untouched supply row within its department after a reviewed code change',t => {
  const dbFile = fixture(t);
  const row = { ...target.row, id:'501::new-route:6', rawUid:'new-route', machine:'2-GO', extension:'CP', plan:20, multiplicity:10 };
  const request = { ...intent(), reviewedPlan:20, target:{ supplyId:from, department:'roll', row } };
  assert.equal(applyPrintingRoute({ dbFile,intent:request }).status,'applied');
  assert.deepEqual(counts(dbFile),[[from,1]]);
  assert.deepEqual(inspectPrintingRouteSource({ dbFile, source:{ supplyId:from, rowId:row.id } }),
    { article, plan:20, machine:'2-GO', extension:'CP', expectedRevision:0, hasWork:false });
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
  open(dbFile,db => db.prepare(`INSERT INTO printing_supplies(id,name,market,department,status,kind)
    VALUES(?,?, 'OZON', 'box', 'open', 'supply')`)
    .run('RITM_LOCAL_D1_BOX_PRINTING:999',shipment));
  assert.equal(applyPrintingRoute({dbFile,intent:intent()}).status,'counterpart-ambiguous');
  open(dbFile,db => {
    db.exec("UPDATE printing_positions SET revision=revision+1");
    db.prepare('DELETE FROM printing_supplies WHERE id=?').run('RITM_LOCAL_D1_BOX_PRINTING:999');
  });
  assert.equal(applyPrintingRoute({dbFile,intent:intent()}).status,'source-changed');
  assert.deepEqual(counts(dbFile),[[from,1]]);
});

const stockCreatedAt = '2026-12-05T05:10:11.123Z';
const stockRevision = Date.parse(stockCreatedAt);

function stockFixture(t, { baseline = false, legacyUid = false } = {}) {
  const dbFile = fixture(t);
  const document = `ritm-stock-${randomUUID()}`;
  const stockFrom = baseline ? from : `${document}:1`, stockTo = baseline ? to : `${document}:2`;
  const listName = baseline ? 'Запасы склад' : 'Запасы склад · Заявка №6';
  const rawUid = randomUUID();
  const rowId = legacyUid ? source.rowId : rawUid;
  const listDate = baseline ? null : stockCreatedAt;
  const stockSource = { ...source, supplyId:stockFrom, rowId, rawUid, plan:16 };
  const stockTarget = { ...target, supplyId:stockTo, list:{ createdAt:listDate }, row:{ ...target.row, id:rawUid, rawUid, plan:16 } };
  const sourceRow = { id:rowId, rawUid, article, plan:16, machine:source.machine, extension:source.extension,
    printed:0, cut:0, rolls:[] };
  open(dbFile, db => {
    db.prepare(`UPDATE printing_supplies SET id=?,name=?,kind='stock',stock_destination='warehouse',
      stock_source_revision=?,stock_created_at=?,sort_order=? WHERE id=?`)
      .run(stockFrom,listName,stockRevision,listDate,baseline ? 0 : -6,from);
    if (baseline) {
      db.prepare(`UPDATE printing_supplies SET name=?,kind='stock',stock_destination='warehouse',status='completed' WHERE id=?`)
        .run(listName,to);
    } else db.prepare('DELETE FROM printing_supplies WHERE id=?').run(to);
    db.prepare('UPDATE printing_positions SET supply_id=?,row_id=?,plan=16,payload=?')
      .run(stockFrom,rowId,JSON.stringify(sourceRow));
  });
  return { dbFile, sourceRow, intent:{ operationId:randomUUID(), shipmentName:listName, market:'OZON', kind:'stock',
    destination:'warehouse', source:stockSource, target:stockTarget } };
}

test('links a manual stock row to its confirmed card in place and preserves its route, work and urgency', t => {
  const { dbFile, sourceRow, intent } = stockFixture(t, { baseline:true, legacyUid:true });
  const { source } = intent;
  const original = { ...sourceRow, urgent:true, layout:'available', layoutCheckPending:true, catalogMissing:true };
  open(dbFile, db => db.prepare('UPDATE printing_positions SET payload=?').run(JSON.stringify(original)));
  const row = { id:source.rowId, rawUid:source.rawUid, article, plan:source.plan, machine:source.machine,
    extension:source.extension, store:'2', catalogMarket:'WB', name:'Изделие WB', size:'100 × 40',
    photo:'https://basket-01.wbbasket.ru/vol1/part10/10001/images/big/1.webp',
    sheetsInProduct:1, multiplicity:10, plannedArea:source.plan*0.4 };
  const request = { ...intent, catalogBackfill:true, target:{ supplyId:source.supplyId, department:'roll', row } };
  assert.throws(() => applyPrintingRoute({ dbFile, intent:{ ...request, target:{ ...request.target,
    row:{ ...row, extension:'CP' } } } }), /должны совпасть/);
  open(dbFile, db => db.exec('UPDATE printing_positions SET printed=1'));
  assert.equal(applyPrintingRoute({ dbFile, intent:request }).status,'source-work-exists');
  open(dbFile, db => db.exec('UPDATE printing_positions SET printed=0'));
  assert.deepEqual(applyPrintingRoute({ dbFile, intent:request }),
    { operationId:request.operationId, status:'applied', targetRowId:source.rowId });
  assert.equal(applyPrintingRoute({ dbFile, intent:request }).status,'already-applied');
  const saved = open(dbFile, db => db.prepare('SELECT * FROM printing_positions').get());
  const { catalogMissing: _missing, ...previous } = original;
  assert.deepEqual(JSON.parse(saved.payload),{ ...previous, catalogStore:'2', catalogMarket:'WB', name:row.name, photo:row.photo,
    size:row.size, areaPerPiece:0.4, sheetsInProduct:1, multiplicity:10 });
  assert.deepEqual([saved.row_id,saved.plan,saved.printed,saved.cut,saved.revision],[source.rowId,16,0,0,1]);
});

test('uses the original row ID for a reviewed stock format change within one list',t => {
  const { dbFile,intent:request } = stockFixture(t, { baseline:true, legacyUid:true });
  const { source:fromStock } = request;
  const target = { ...request.target, supplyId:fromStock.supplyId, department:'roll',
    row:{ ...request.target.row, machine:'2-GO', extension:'CP', plan:20, multiplicity:10 } };
  const reviewed = { ...request, target, reviewedPlan:20 };
  assert.equal(applyPrintingRoute({ dbFile,intent:reviewed }).targetRowId,fromStock.rowId);
  assert.equal(applyPrintingRoute({ dbFile,intent:reviewed }).status,'already-applied');
  assert.deepEqual(counts(dbFile),[[from,1]]);
  const proof = inspectPrintingRouteSource({ dbFile, source:fromStock });
  assert.equal(proof.rawUid,fromStock.rawUid);
  assert.equal(proof.expectedRevision,1);
  assert.equal(proof.plan,20);
});

function geometryFixture(t) {
  const { dbFile, sourceRow, intent:request } = stockFixture(t, { baseline:true, legacyUid:true });
  const original = { ...sourceRow, name:'Исходное название', catalogStore:'1', size:'100 × 20',
    sheetsInProduct:1, multiplicity:10, areaPerPiece:0.2, layout:'available' };
  open(dbFile, db => db.prepare('UPDATE printing_positions SET payload=?').run(JSON.stringify(original)));
  const source = { ...request.source, catalogStore:'1' };
  const target = { supplyId:source.supplyId, department:source.department,
    row:{ id:source.rowId, rawUid:source.rawUid, article, plan:source.plan, machine:' 2-go ', extension:'cbi',
      store:'1', size:'100 × 30', sheetsInProduct:1, plannedArea:source.plan * 0.3 } };
  return { dbFile, original, request:{ ...request, geometryOnly:true, source, target } };
}

test('updates exact stock geometry without changing the route, count, or other payload fields', t => {
  const { dbFile, original, request } = geometryFixture(t);
  const { source, target } = request;
  const probe = inspectPrintingRouteSource({ dbFile, source });
  assert.equal(probe.stockGeometrySupported,true);
  assert.equal(probe.catalogStore,'1');
  assert.equal(probe.size,'100 × 20');
  assert.equal(probe.areaPerPiece,0.2);
  assert.equal(readPrintingRouteReceipt({ dbFile, intent:request }),null);
  assert.deepEqual(applyPrintingRoute({ dbFile, intent:request }),
    { operationId:request.operationId, status:'applied', targetRowId:source.rowId });
  assert.deepEqual(readPrintingRouteReceipt({ dbFile, intent:request }),
    { operationId:request.operationId, status:'already-applied', targetRowId:source.rowId });
  const saved = open(dbFile,db => db.prepare('SELECT * FROM printing_positions').get());
  assert.deepEqual(JSON.parse(saved.payload),{ ...original, size:'100 × 30', areaPerPiece:0.3 });
  assert.deepEqual([saved.row_id,saved.plan,saved.printed,saved.cut,saved.cut_available,saved.revision],
    [source.rowId,16,0,0,null,1]);
  const reviewed = { ...request, geometryOnly:false, reviewedPlan:20,
    target:{ ...target, row:{ ...target.row,id:source.rawUid,plan:20,multiplicity:10 } } };
  assert.equal(applyPrintingRoute({ dbFile, intent:reviewed }).status,'operation-conflict');
  assert.equal(applyPrintingRoute({ dbFile, intent:request }).status,'already-applied');
  assert.equal(applyPrintingRoute({ dbFile, intent:{ ...request, operationId:randomUUID() } }).status,'source-changed');
});

test('blocks stock geometry changes for a different store, inconsistent area, and started work', t => {
  const { dbFile, original, request } = geometryFixture(t);
  const { source, target } = request;
  const apply = (sourceFields, targetFields) => applyPrintingRoute({ dbFile,
    intent:{ ...request, source:{ ...source,...sourceFields }, target:{ ...target,row:{ ...target.row,...targetFields } } } });
  assert.equal(apply({catalogStore:'2'},{store:'2'}).status,'source-changed');
  assert.equal(apply({},{plannedArea:0.2 * source.plan}).status,'source-changed');
  assert.equal(apply({},{sheetsInProduct:2}).status,'source-changed');
  assert.throws(() => apply({},{plan:17}),/реквизиты/);
  assert.throws(() => apply({},{rawUid:randomUUID()}),/реквизиты/);
  assert.throws(() => apply({},{machine:'УФ'}),/реквизиты/);
  assert.throws(() => apply({},{extension:'CP'}),/реквизиты/);
  open(dbFile,db => db.exec('UPDATE printing_positions SET printed=1'));
  assert.equal(apply().status,'source-work-exists');
  const saved = open(dbFile,db => db.prepare('SELECT payload,revision FROM printing_positions').get());
  assert.deepEqual(JSON.parse(saved.payload),original);
  assert.equal(saved.revision,0);
});

test('requires an explicit request to change stock sheets and preserves previously issued receipts', t => {
  const { dbFile, original, request } = geometryFixture(t);
  assert.equal(inspectPrintingRouteSource({ dbFile,source:request.source }).stockGeometrySheetsSupported,true);
  const newRow = { ...request.target.row, sheetsInProduct:2, plannedArea:request.source.plan * 0.6 };
  const updated = { ...request,target:{ ...request.target,row:newRow } };
  assert.equal(applyPrintingRoute({ dbFile,intent:updated }).status,'source-changed');
  const optedIn = { ...updated,updateSheets:true };
  assert.equal(applyPrintingRoute({ dbFile,intent:optedIn }).status,'applied');
  assert.equal(applyPrintingRoute({ dbFile,intent:optedIn }).status,'already-applied');
  assert.equal(applyPrintingRoute({ dbFile,intent:updated }).status,'operation-conflict');
  const saved = open(dbFile,db => db.prepare('SELECT payload FROM printing_positions').get());
  assert.deepEqual(JSON.parse(saved.payload),{ ...original,size:'100 × 30',areaPerPiece:0.6,
    widthM:1,heightM:0.3,sheetsInProduct:2 });
});

function supplyGeometryFixture(t) {
  const dbFile = fixture(t);
  const supplyName = 'WB Москва 1 магазин';
  const original = {
    id:source.rowId, rawUid:'roll-source', article, plan:18, machine:'2-GO', extension:'CBI', catalogStore:'1',
    name:'Изделие', printed:0, cut:0, rolls:[], size:'22 × 16', widthM:0.22, heightM:0.16,
    sheetsInProduct:3, multiplicity:18, areaPerPiece:0.1056, layout:'available',
  };
  open(dbFile, db => {
    db.prepare(`UPDATE printing_supplies SET name=?,market='WB' WHERE id=?`).run(supplyName,from);
    db.prepare('UPDATE printing_positions SET payload=?,plan=?').run(JSON.stringify(original),original.plan);
  });
  const current = { ...source, rawUid:original.rawUid, plan:original.plan, catalogStore:'1' };
  const row = { ...original, size:'22 × 30', sheetsInProduct:5, areaPerPiece:0.33 };
  return { dbFile, original, request:{
    operationId:randomUUID(), shipmentName:supplyName, market:'WB', kind:'supply', geometryOnly:true,
    source:current, target:{ supplyId:from, department:'roll', row },
  } };
}

test('updates exact Roll supply dimensions and sheet count in place, with a durable receipt', t => {
  const { dbFile, original, request } = supplyGeometryFixture(t);
  const { source } = request;
  const candidates = listPrintingSupplyGeometryCandidates({ dbFile });
  assert.deepEqual(candidates,[{
    supplyId:from, rowId:source.rowId, supplyName:request.shipmentName, market:'WB', department:'roll',
    rawUid:original.rawUid, catalogStore:'1', article, plan:18, machine:'2-GO', extension:'CBI',
    size:'22 × 16', sheetsInProduct:3, areaPerPiece:0.1056, revision:0,
  }]);
  const inspected = inspectPrintingRouteSource({ dbFile, source:{ ...source, kind:'supply' } });
  assert.equal(inspected.supplyGeometrySupported,true);
  assert.equal(inspected.hasWork,false);
  assert.equal(inspected.market,'WB');
  assert.equal(inspected.rawUid,original.rawUid);
  assert.equal(inspected.sheetsInProduct,3);
  const args = { dbFile, intent:request };
  assert.deepEqual(applyPrintingRoute(args),{ operationId:request.operationId,status:'applied',targetRowId:source.rowId });
  assert.equal(readPrintingRouteReceipt(args).status,'already-applied');
  assert.equal(cancelPrintingRoute(args).status,'already-applied');
  const saved = open(dbFile,db => db.prepare('SELECT * FROM printing_positions').get());
  assert.deepEqual(JSON.parse(saved.payload),{ ...original, size:'22 × 30', heightM:0.3,
    sheetsInProduct:5, areaPerPiece:0.33, supplyGeometryFromCatalog:true });
  assert.deepEqual([saved.row_id,saved.plan,saved.printed,saved.cut,saved.cut_available,saved.revision],
    [source.rowId,18,0,0,null,1]);
});

function assignedRollWithoutArea(t) {
  const { dbFile, original, request: base } = supplyGeometryFixture(t);
  const roll = { id:'roll-d2', name:'д2', number:1, quantity:15, printed:0, cut:0 };
  const saved = { ...original, article:'KD0026.A6999', plan:15, catalogStore:'2', rolls:[roll],
    widthM:null, heightM:null, sheetsInProduct:null, areaPerPiece:null };
  const shipmentName = 'WB МОСКВА (2 магазин)';
  const assignment = JSON.stringify([from, 'create', null,
    [{ rowId:saved.id, quantity:15, count:1, expectedPlan:15 }]]);
  open(dbFile, db => {
    db.prepare('UPDATE printing_supplies SET name=? WHERE id=?').run(shipmentName,from);
    db.prepare('UPDATE printing_positions SET payload=?,plan=?').run(JSON.stringify(saved),saved.plan);
    db.prepare("INSERT INTO printing_receipts VALUES(?, ?, '[]', 'allocation-receipt')").run(from,assignment);
  });
  const request = { ...base, shipmentName, fillMissing:true,
    source:{ ...base.source, article:saved.article, plan:15, catalogStore:'2' },
    target:{ ...base.target, row:{ ...saved, sheetsInProduct:2, areaPerPiece:0.0704 } } };
  return { dbFile, saved, request, roll, assignment };
}

test('fills only catalog dimensions in an allocated WB roll and enables the normal print operation', t => {
  const { dbFile, saved, request, roll, assignment } = assignedRollWithoutArea(t);
  const [candidate] = listPrintingSupplyGeometryCandidates({ dbFile, filter:{
    market:'WB', store:'2', article:saved.article, includeStarted:true,
  } });
  assert.equal(candidate.fillMissing,true);
  assert.equal(candidate.assigned,true);
  assert.equal(candidate.started,false);
  assert.equal(candidate.geometryEligible,true);
  assert.equal(listPrintingSupplyGeometryCandidates({ dbFile })[0].rowId,saved.id);
  const preview = (row, revision) => rollPlan({ id:from }, {
    command:'work', operation:'print', items:[{
      rowId:saved.id, rollId:roll.id, expectedQuantity:15, expectedActual:0, quantity:15,
    }],
  }, new Map([[saved.id, { row, revision }]]), '2026-12-23T12:00:00.000Z');
  assert.throws(() => preview(saved,0), /Проверьте листы/);
  assert.equal(applyPrintingRoute({ dbFile, intent:{ ...request, fillMissing:false } }).status,'source-work-exists');
  assert.equal(applyPrintingRoute({ dbFile, intent:request }).status,'applied');
  assert.equal(applyPrintingRoute({ dbFile, intent:request }).status,'already-applied');
  const stored = open(dbFile, db => {
    assert.equal(db.prepare('SELECT payload FROM printing_receipts').get().payload,assignment);
    return db.prepare('SELECT * FROM printing_positions').get();
  });
  const row = JSON.parse(stored.payload);
  assert.deepEqual(row,{ ...saved,widthM:0.22,heightM:0.16,sheetsInProduct:2,areaPerPiece:0.0704,supplyGeometryFromCatalog:true });
  assert.deepEqual([stored.plan,stored.printed,stored.cut,stored.revision],[15,0,0,1]);
  const { facts } = preview(row,stored.revision);
  assert.equal(facts[0].pieces,15);
  assert.ok(Math.abs(facts[0].area - 1.056) < 1e-9);
});

test('rejects a catalog gap fill with conflicting fields, unverified assignments or production history', t => {
  const { dbFile, saved, request } = assignedRollWithoutArea(t);
  const apply = () => applyPrintingRoute({ dbFile, intent:request }).status;
  const store = row => open(dbFile, db => db.prepare('UPDATE printing_positions SET payload=?').run(JSON.stringify(row)));
  store({ ...saved, sheetsInProduct:4 });
  assert.equal(apply(),'source-changed');
  store({ ...saved, widthM:0.3 });
  assert.equal(apply(),'source-changed');
  store({ ...saved, printed:1 });
  assert.equal(apply(),'source-work-exists');
  store(saved);
  open(dbFile, db => {
    const work = JSON.stringify([from, 'work', 'print', [{ rowId:saved.id, quantity:1 }]]);
    db.prepare("INSERT INTO printing_receipts VALUES(?, ?, '[]', 'work-receipt')").run(from,work);
  });
  assert.equal(apply(),'source-work-exists');
  assert.deepEqual(listPrintingSupplyGeometryCandidates({ dbFile }),[]);
  open(dbFile, db => db.exec('DELETE FROM printing_receipts'));
  assert.equal(apply(),'source-work-exists');
  assert.deepEqual(listPrintingSupplyGeometryCandidates({ dbFile }),[]);
  assert.equal(open(dbFile, db => JSON.parse(db.prepare('SELECT payload FROM printing_positions').get().payload)).areaPerPiece,null);
});

test('refuses different markets, stores, duplicates and started or indeterminate Roll jobs', t => {
  const { dbFile, original, request } = supplyGeometryFixture(t);
  const apply = intent => applyPrintingRoute({ dbFile,intent });
  assert.equal(apply({ ...request, market:'OZON' }).status,'source-unavailable');
  const otherStore = { ...request, source:{ ...request.source,catalogStore:'2' },
    target:{ ...request.target,row:{ ...request.target.row,catalogStore:'2' } } };
  assert.equal(apply(otherStore).status,'source-changed');
  assert.throws(() => apply({ ...request,target:{ ...request.target,row:{ ...request.target.row,rawUid:'other' } } }),/реквизиты/);
  open(dbFile,db => {
    const duplicate = { ...original, id:'duplicate', rawUid:'duplicate' };
    db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut)
      VALUES(?,?,1,?,18,0,0)`).run(from,duplicate.id,JSON.stringify(duplicate));
  });
  assert.equal(apply(request).status,'counterpart-article-exists');
  open(dbFile,db => {
    db.exec("DELETE FROM printing_positions WHERE row_id='duplicate'");
    db.exec("UPDATE printing_positions SET payload=json_set(payload,'$.rolls',NULL)");
  });
  assert.deepEqual(listPrintingSupplyGeometryCandidates({ dbFile }),[]);
  assert.equal(apply(request).status,'source-changed');
  open(dbFile,db => {
    db.prepare('UPDATE printing_positions SET payload=?').run(JSON.stringify(original));
    db.prepare("INSERT INTO printing_receipts VALUES(?, ?, '[]', 'sqlite-import')").run(from,JSON.stringify({ position:original.rawUid }));
  });
  assert.equal(apply(request).status,'source-work-exists');
  assert.equal(inspectPrintingRouteSource({ dbFile,source:{ ...request.source,kind:'supply' } }).hasWork,true);
  assert.deepEqual(JSON.parse(open(dbFile,db => db.prepare('SELECT payload FROM printing_positions').get()).payload),original);
});

test('filters supply candidates by catalog identity and updates an untouched Box with safe Xerox conversion', t => {
  const { dbFile, request:roll } = supplyGeometryFixture(t);
  const row = { ...target.row,id:'502::box-source:5',rawUid:'box-source',fingerprint:'a'.repeat(64),
    printed:0,cut:0,taken:0,sheetsInProduct:4,areaPerPiece:0.1408,catalogStore:'2' };
  open(dbFile,db => db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut)
    VALUES(?,?,0,?,?,0,0)`).run(to,row.id,JSON.stringify(row),row.plan));
  const by = (market, store, article) => listPrintingSupplyGeometryCandidates({ dbFile,filter:{ market,store,article } })
    .map(candidate => [candidate.supplyId,candidate.department,candidate.catalogStore]);
  assert.deepEqual(by('WB','1',article.toLowerCase()),[[from,'roll','1']]);
  assert.deepEqual(by('WB','1',article+'(OZ)'),[]);
  assert.deepEqual(by('OZON','1',article),[]);
  assert.deepEqual(by('OZON','2',article+'(OZ)'),[[to,'box','2']]);
  assert.deepEqual(by('OZON','2','OTHER-ARTICLE'),[]);
  assert.throws(() => listPrintingSupplyGeometryCandidates({dbFile,filter:{market:'WB',article}}),/реквизиты/);
  const source = { supplyId:to,department:'box',rowId:row.id,rawUid:row.rawUid,article,plan:row.plan,
    machine:row.machine,extension:row.extension,expectedRevision:0,catalogStore:'2' };
  assert.equal(inspectPrintingRouteSource({ dbFile,source:{ ...source,kind:'supply' } }).supplyGeometrySupported,true);
  const request = { ...roll,market:'OZON',shipmentName:shipment,source,
    target:{ supplyId:to,department:'box',row:{ ...row,size:'22 × 30',sheetsInProduct:5,areaPerPiece:0.33 } } };
  assert.equal(applyPrintingRoute({ dbFile,intent:request }).status,'geometry-plan-incompatible');
  const whole = { ...request,target:{ ...request.target,row:{ ...request.target.row,sheetsInProduct:8,areaPerPiece:0.528 } } };
  open(dbFile,db => db.prepare(`UPDATE printing_positions SET payload=json_set(payload,'$.taken',1) WHERE row_id=?`).run(row.id));
  assert.deepEqual(by('OZON','2',article),[]);
  assert.equal(applyPrintingRoute({ dbFile,intent:whole }).status,'source-work-exists');
  open(dbFile,db => db.prepare('UPDATE printing_positions SET payload=? WHERE row_id=?').run(JSON.stringify(row),row.id));
  assert.equal(applyPrintingRoute({ dbFile,intent:whole }).status,'applied');
  assert.equal(readPrintingRouteReceipt({ dbFile,intent:whole }).status,'already-applied');
  const saved = open(dbFile,db => db.prepare('SELECT payload,revision,plan,printed,cut FROM printing_positions WHERE row_id=?').get(row.id));
  const { fingerprint, ...data } = JSON.parse(saved.payload);
  const { fingerprint:priorFingerprint, ...previous } = row;
  assert.match(fingerprint,/^[a-f0-9]{64}$/);
  assert.notEqual(fingerprint,priorFingerprint);
  assert.deepEqual(data,{ ...previous,size:'22 × 30',widthM:0.22,heightM:0.3,sheetsInProduct:8,
    areaPerPiece:0.528,supplyGeometryFromCatalog:true });
  assert.deepEqual([saved.plan,saved.revision,saved.printed,saved.cut],[row.plan,1,0,0]);
});

test('reports started jobs for one exact catalog card without weakening route guards', t => {
  const { dbFile, original, request } = supplyGeometryFixture(t);
  const boxTitle = 'WB Самара 1 магазин';
  const startedBox = { ...original, id:'taken-box', rawUid:'taken-box', machine:'XEROX', extension:'X',
    taken:18, fingerprint:'a'.repeat(64) };
  open(dbFile, db => {
    db.prepare(`UPDATE printing_supplies SET name=?,market='WB' WHERE id=?`).run(boxTitle,to);
    const insert = db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,stock_archived)
      VALUES(?,?,1,?,18,0,0,?)`);
    insert.run(to,startedBox.id,JSON.stringify(startedBox),0);
    for (const [id, properties, archived] of [
      ['different-store',{ catalogStore:'2' },0],
      ['different-article',{ article:'OTHER-ARTICLE' },0],
      ['archived',{},1],
      ['eligible',{},0],
      ['unknown-identity',{ rawUid:null },0],
      ['assigned-roll',{ rolls:[{ id:'assigned' }] },0],
      ['recorded-cut',{ cut:1 },0],
    ]) {
      insert.run(from,id,JSON.stringify({ ...original,id,rawUid:id,...properties }),archived);
    }
    db.prepare("INSERT INTO printing_receipts VALUES(?, ?, '[]', 'sqlite-import')").run(from,JSON.stringify({ position:original.rawUid }));
  });
  const filter = { market:'WB', store:'1', article:article.toLowerCase() };
  const report = () => listPrintingSupplyGeometryCandidates({ dbFile,filter:{ ...filter,includeStarted:true } });
  const snapshot = () => open(dbFile,db => db.prepare('SELECT * FROM printing_positions ORDER BY supply_id,row_id').all());
  const before = snapshot();
  assert.deepEqual(report().map(row => [row.rowId,row.supplyName,row.started,row.geometryEligible]).sort(),[
    [original.id,request.shipmentName,true,false],
    ['assigned-roll',request.shipmentName,true,false],
    ['eligible',request.shipmentName,false,true],
    ['recorded-cut',request.shipmentName,true,false],
    [startedBox.id,boxTitle,true,false],
    ['unknown-identity',request.shipmentName,false,false],
  ].sort());
  assert.deepEqual(snapshot(),before);
  assert.deepEqual(listPrintingSupplyGeometryCandidates({ dbFile,filter }).map(row => row.rowId).sort(),[original.id,'eligible'].sort());
  assert.throws(() => listPrintingSupplyGeometryCandidates({ dbFile,filter:{ includeStarted:true } }),/реквизиты/);
  assert.throws(() => listPrintingSupplyGeometryCandidates({ dbFile,filter:{ ...filter,includeStarted:'yes' } }),/реквизиты/);
  assert.equal(applyPrintingRoute({ dbFile,intent:request }).status,'source-work-exists');
});

test('moving an untouched stock row creates its counterpart, archives source, and survives subsequent stock sync',t => {
  const { dbFile, intent:request, sourceRow } = stockFixture(t);
  const { source:fromStock, target:toStock } = request;
  const probe = inspectPrintingRouteSource({ dbFile, source:{ ...fromStock, kind:'stock' } });
  assert.deepEqual(probe,{ article, plan:16, machine:source.machine, extension:'CBI', expectedRevision:0, hasWork:false,
    kind:'stock', destination:'warehouse', listName:request.shipmentName, createdAt:stockCreatedAt,
    sortOrder:-6, rawUid:fromStock.rawUid, stockGeometrySupported:true, catalogStore:'',
    size:'', sheetsInProduct:null, areaPerPiece:null });
  const args = { dbFile, intent:request };
  assert.deepEqual(applyPrintingRoute(args),{ operationId:request.operationId, status:'applied', targetRowId:toStock.row.id });
  assert.equal(applyPrintingRoute(args).status,'already-applied');
  assert.equal(cancelPrintingRoute(args).status,'already-applied');
  const read = supplyId => open(dbFile, db => ({
    group:{ ...db.prepare('SELECT * FROM printing_supplies WHERE id=?').get(supplyId) },
    rows:db.prepare('SELECT payload,stock_archived,revision FROM printing_positions WHERE supply_id=?').all(supplyId),
  }));
  const old = read(fromStock.supplyId), moved = read(toStock.supplyId);
  assert.equal(old.group.status,'completed');
  assert.equal(old.group.stock_source_revision,stockRevision);
  assert.deepEqual(old.rows.map(row => ({ ...row })),[{ payload:JSON.stringify(sourceRow), stock_archived:1, revision:1 }]);
  assert.equal(moved.group.status,'open');
  assert.equal(moved.group.stock_created_at,stockCreatedAt);
  assert.equal(moved.group.sort_order,-6);
  const work = JSON.parse(moved.rows[0].payload);
  assert.equal(work.plan,16);
  assert.equal(work.machine,'XEROX');
  assert.equal(work.extension,'X');
  assert.equal(work.rawUid,sourceRow.rawUid);
  assert.equal(inspectPrintingRouteSource({ dbFile, source:fromStock }),null);

  const sync = ({ supplyId, department }, rows, archivedUids, sourceRevision) => syncPrintingStock({
    dbFile, department, stockMode:'local', sourceRevision, rows, archivedUids,
    supply:{ id:supplyId, department, market:'OZON', kind:'stock', destination:'warehouse',
      name:request.shipmentName, count:rows.length, createdAt:stockCreatedAt },
  });
  assert.deepEqual(sync(fromStock,[sourceRow],[],stockRevision),{ changed:0 });
  assert.throws(() => sync(fromStock,[sourceRow],[],stockRevision+1),/Артикул или состояние/);
  assert.deepEqual(read(fromStock.supplyId),old);
  assert.deepEqual(sync(fromStock,[],[sourceRow.rawUid],stockRevision+2),{ changed:0 });
  assert.deepEqual(sync(toStock,[toStock.row],[],stockRevision+2),{ changed:0 });
  assert.equal(read(fromStock.supplyId).group.status,'completed');
  assert.equal(read(toStock.supplyId).group.stock_source_revision,stockRevision+2);
  assert.deepEqual(read(toStock.supplyId).rows,moved.rows);
});

test('moving an article keeps its stock priority when an older route omits it and accepts an explicit override', t => {
  for (const urgent of [undefined,false]) {
    const { dbFile, sourceRow, intent } = stockFixture(t);
    open(dbFile, db => db.prepare('UPDATE printing_positions SET payload=?')
      .run(JSON.stringify({...sourceRow,urgent:true})));
    const target = {...intent.target,row:{...intent.target.row,urgent}};
    const args = {dbFile,intent:{...intent,target}};
    assert.equal(applyPrintingRoute(args).status,'applied');
    assert.equal(applyPrintingRoute(args).status,'already-applied');
    const moved=open(dbFile,db=>db.prepare('SELECT payload FROM printing_positions WHERE supply_id=?').get(target.supplyId));
    assert.equal(JSON.parse(moved.payload).urgent,urgent ?? true);
  }
});

test('stock routing checks the legacy UID and existing destination before reopening a counterpart', t => {
  const { dbFile, intent:request } = stockFixture(t,{ baseline:true, legacyUid:true });
  const {source:fromStock,target:toStock} = request;
  const apply = intent => applyPrintingRoute({ dbFile, intent });
  open(dbFile, db => db.prepare('UPDATE printing_supplies SET stock_destination=? WHERE id=?').run('urgent',toStock.supplyId));
  assert.equal(apply(request).status,'counterpart-unavailable');
  open(dbFile, db => db.prepare('UPDATE printing_supplies SET stock_destination=? WHERE id=?').run('warehouse',toStock.supplyId));
  assert.throws(() => apply({ ...request, source:{ ...fromStock, rawUid:undefined } }),/реквизиты переноса задания запасов/);
  assert.equal(apply({ ...request, source:{ ...fromStock, rawUid:'other' },
    target:{ ...toStock, row:{ ...toStock.row, id:'other', rawUid:'other' } } }).status,'source-changed');
  assert.throws(() => apply({ ...request, target:{ ...toStock, row:{ ...toStock.row, multiplicity:7 } } }),/целому числу листов Xerox/);
  assert.equal(apply(request).status,'applied');
  assert.equal(open(dbFile,db => db.prepare('SELECT status FROM printing_supplies WHERE id=?').get(toStock.supplyId).status),'open');
});

test('stock routing protects work linked by the UID and cancellation leaves both lists intact', t => {
  const { dbFile, intent:request } = stockFixture(t,{ legacyUid:true });
  const args = { dbFile, intent:request };
  open(dbFile, db => db.prepare(`INSERT INTO printing_receipts VALUES(?, '[]', ?, 'sqlite-import')`)
    .run(request.source.supplyId,JSON.stringify([{ rawUid:request.source.rawUid }])));
  assert.equal(inspectPrintingRouteSource({ dbFile, source:request.source }).hasWork,true);
  assert.equal(applyPrintingRoute(args).status,'source-work-exists');
  assert.equal(cancelPrintingRoute(args).status,'cancelled');
  assert.equal(applyPrintingRoute(args).status,'cancelled');
  assert.deepEqual(counts(dbFile),[[request.source.supplyId,1]]);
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

test('reviewed roll to X transfer can wait without changing the piece count', t => {
  const dbFile = fixture(t);
  const request = { ...intent(), reviewedPlan:15, target:{ ...target, row:{...target.row,
    layoutCheckPending:true, layoutMultiplicityPending:true, sheetsInProduct:null, multiplicity:null} } };
  assert.throws(()=>applyPrintingRoute({dbFile,intent:{...request, reviewedPlan:16, target:{...target,
    row:{...request.target.row,plan:16}}}}));
  assert.equal(applyPrintingRoute({dbFile,intent:request}).status,'applied');
  const box=open(dbFile,db=>JSON.parse(db.prepare('SELECT payload FROM printing_positions').get().payload));
  assert.equal(box.plan,15);
  assert.equal(box.layoutMultiplicityPending,true);
  assert.equal(box.layoutCheckPending,true);
  assert.equal(box.multiplicity,null);
});

import {insertPrintingSupply,missingPrintingSupplies} from '../scripts/office-print-inbox.mjs';
test('amendment appends once, preserves work and rejects stale versions',t=>{
 const dbFile=fixture(t),department='roll';
 open(dbFile,db=>db.exec("update printing_positions set printed=7,payload=json_set(payload,'$.rawUid','roll-source','$.printed',7)"));
 const supply={department,id:from,status:'completed',market:'OZON',name:shipment,count:2,shipmentEdit:20};
 const rows=[{...source,id:source.rowId,rawUid:'roll-source',plan:17,urgent:true},{...source,id:'501::new:6',rawUid:'new',article:'EXTRA',addedAt:20,printed:0,cut:0}];
 const apply=()=>insertPrintingSupply({dbFile,department,supply,rows});
 assert.equal(apply().positions,2);
 assert.equal(apply().positions,0);
 assert.equal(missingPrintingSupplies({dbFile,supplies:[supply],department}).length,0);
 supply.shipmentEdit=19;assert.throws(apply);
 supply.shipmentEdit=21;rows[0].plan=3;assert.throws(apply);
 const result=open(dbFile,db=>db.prepare("select plan,printed,payload from printing_positions where row_id=?").get(source.rowId));
 assert.deepEqual([result.plan,result.printed,JSON.parse(result.payload).urgent],[17,7,true]);
});
test('catalog route keeps the exact source plan without rounding or double posting', t => {
  const dbFile = fixture(t);
  const request = {...intent(), catalogPlan:15};
  assert.throws(()=>applyPrintingRoute({dbFile,intent:{...request,catalogPlan:16}}));
  assert.equal(applyPrintingRoute({dbFile,intent:request}).status,'applied');
  assert.equal(applyPrintingRoute({dbFile,intent:request}).status,'already-applied');
  assert.deepEqual(counts(dbFile),[[to,1]]);
  assert.equal(open(dbFile,db=>db.prepare('SELECT plan FROM printing_positions').get().plan),15);
});
test('fully reversed roll allocation preserves the journal and permits a catalog move',t=>{
  const dbFile=fixture(t);
  const {rowId}=source;
  const rollId=randomUUID();
  const insert=(payload,facts)=>open(dbFile,db=>db.prepare("INSERT INTO printing_receipts VALUES(?, ?, ?, 'employee')")
    .run(from,JSON.stringify(payload),JSON.stringify(facts)));
  insert([from,'create',null,[{rowId,expectedPlan:15,quantity:15,count:1}]],[]);
  const probe=()=>inspectPrintingRouteSource({dbFile,source:{supplyId:from,rowId}});
  assert.equal(probe().hasWork,true);
  insert([from,'delete-roll',[{rowId,rollId}],'articles'],[{article,rollId,operation:'roll-remove-article',
    correction:true,quantity:15,before:15,after:0}]);
  assert.equal(probe().hasWork,false);
  assert.equal(applyPrintingRoute({dbFile,intent:{...intent(),catalogPlan:15}}).status,'applied');
  assert.equal(open(dbFile,db=>db.prepare("SELECT count(*) n FROM printing_receipts").get().n),2);
});
