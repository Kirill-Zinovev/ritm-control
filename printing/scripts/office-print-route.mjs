import { createHash } from 'node:crypto';
import { availableToCut, normalizedRow, printDatabase } from './office-print-inbox.mjs';

export const supportsStockRoutes = true;

const departments = new Set(['box', 'roll']);
const supplyId = /^[\w-]{20,100}:\d{1,16}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const stockBatch = /^(ritm-stock-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([12])$/i;
const stockTitles = { warehouse: 'Запасы склад', urgent: 'Срочные 2 этаж' };
const articleKey = value => String(value ?? '').trim().normalize('NFC').toUpperCase()
  .replace(/\(OZ\)$/iu, '').trim();
const titleKey = value => String(value ?? '').trim().normalize('NFC').toLocaleLowerCase('ru').replace(/\s+/gu, ' ');
const empty = value => value == null || value === 0;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const positive = value => Number.isFinite(value) && value > 0;
const stockStore = value => /^[12]$/.test(String(value ?? '')) ? String(value) : '';
const formatKey = value => String(value ?? '').normalize('NFC').trim().toUpperCase().replace(/\s+/gu, ' ');
const validUid = value => typeof value === 'string' && value.length > 0 && value.length <= 240 &&
  value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function prepareStock({ shipmentName, market, source, target, destination, geometryOnly }) {
  const sourceBatch = stockBatch.exec(source.supplyId);
  const targetBatch = stockBatch.exec(target.supplyId);
  const prefix = stockTitles[destination] + ' · Заявка №';
  const number = shipmentName.startsWith(prefix) ? shipmentName.slice(prefix.length) : '';
  const batch = sourceBatch && targetBatch && sourceBatch[1] === targetBatch[1] &&
    sourceBatch[2] === (source.department === 'roll' ? '1' : '2') &&
    targetBatch[2] === (target.department === 'roll' ? '1' : '2') &&
    /^[1-9]\d*$/.test(number) && positiveInt(Number(number));
  const baseline = ![source, target].some(item => /^ritm-stock-/i.test(item.supplyId)) &&
    shipmentName === stockTitles[destination];
  const uid = source.rawUid ?? source.rowId;
  const createdAt = target.list?.createdAt ?? null;
  const sortOrder = target.list?.sortOrder ?? null;
  if (market !== 'OZON' || !Object.hasOwn(stockTitles, destination) || (!batch && !baseline) ||
      !validUid(source.rowId) || !validUid(uid) || target.row.id !== (geometryOnly ? source.rowId : uid) ||
      target.row.rawUid !== uid ||
      (createdAt !== null && (!batch || !validDate(createdAt))) ||
      (sortOrder !== null && !Number.isSafeInteger(sortOrder))) {
    throw new Error('Не подтверждены реквизиты переноса задания запасов.');
  }
  return { destination, uid, batch: Boolean(batch), createdAt, sortOrder };
}

function stockGeometry(source, row) {
  const store = stockStore(source.catalogStore);
  const size = typeof row.size === 'string' ? row.size.trim() : '';
  const [width, height] = size.length <= 160 ? sizeInMeters(size) : [];
  const unitArea = width * height;
  const areaPerPiece = row.areaPerPiece ?? row.plannedArea / source.plan;
  const planArea = row.plannedArea ?? areaPerPiece * source.plan;
  if (!store || stockStore(row.catalogStore ?? row.store) !== store ||
      (row.store !== undefined && stockStore(row.store) !== store) ||
      (row.sheetsInProduct !== undefined && !positiveInt(row.sheetsInProduct)) ||
      !positive(width) || !positive(height) || !positive(unitArea) || !positive(areaPerPiece) ||
      !positive(planArea) || planArea > Number.MAX_SAFE_INTEGER ||
      !sameMeasurement(areaPerPiece, planArea / source.plan) ||
      row.article !== source.article || row.plan !== source.plan || typeof row.extension !== 'string' ||
      formatKey(row.machine) !== formatKey(source.machine) || formatKey(row.extension) !== formatKey(source.extension)) {
    throw new Error('Не подтверждены размер, площадь или реквизиты задания запасов.');
  }
  return { store, size, areaPerPiece, unitArea, sheetsInProduct:row.sheetsInProduct ?? null };
}

function prepare(intent) {
  const { operationId, shipmentName, market, source, target, kind = 'supply', reviewedPlan, geometryOnly = false } = intent || {};
  const row = target?.row;
  const sameList = source?.supplyId === target?.supplyId;
  const reviewed = positiveInt(reviewedPlan) && reviewedPlan === row?.plan;
  const updateStock = sameList && kind === 'stock';
  if (!row || !uuid.test(operationId || '') || typeof shipmentName !== 'string' || !titleKey(shipmentName) ||
      !['OZON', 'WB'].includes(market) || !['supply', 'stock'].includes(kind) ||
      typeof geometryOnly !== 'boolean' || (geometryOnly && (!updateStock || reviewedPlan !== undefined)) ||
      !departments.has(source?.department) || !departments.has(target?.department) ||
      (source.department === target.department) !== sameList || (sameList && !reviewed && !geometryOnly) ||
      !supplyId.test(source.supplyId || '') || !supplyId.test(target.supplyId || '') ||
      !source.rowId || source.rowId.length > 240 || typeof source.machine !== 'string' ||
      typeof source.extension !== 'string' || !Number.isSafeInteger(source.expectedRevision) || source.expectedRevision < 0 ||
      !articleKey(source.article) || !positiveInt(source.plan) || (!reviewed && row?.plan !== source.plan) ||
      (reviewedPlan !== undefined && !reviewed) || (sameList && !updateStock && row.id === source.rowId) ||
      articleKey(row.article) !== articleKey(source.article) || typeof row.rawUid !== 'string' || !row.rawUid.trim() ||
      !row.machine?.trim() || (target.department === 'roll' && !row.extension?.trim())) {
    throw new Error('Не подтверждены реквизиты переноса задания Печати.');
  }
  const stock = kind === 'stock' ? prepareStock(intent) : null;
  const geometry = geometryOnly ? stockGeometry(source, row) : null;
  const xerox = !geometry && target.department === 'box' && /^(?:xerox|ксерокс|x|х)$/iu.test(row.machine.trim());
  if (xerox && (!positiveInt(row.sheetsInProduct) || !positiveInt(row.multiplicity))) {
    throw new Error('Для задания Xerox нужны подтверждённые листы на изделие и кратность.');
  }
  if ((stock || reviewed) && xerox && BigInt(row.plan) * BigInt(row.sheetsInProduct) % BigInt(row.multiplicity) !== 0n) {
    throw new Error(stock ? 'План задания запасов не соответствует целому числу листов Xerox.' : 'Количество не соответствует кратности Xerox.');
  }
  if (reviewed && target.department === 'roll' && (!positiveInt(row.multiplicity) || row.plan % row.multiplicity !== 0)) {
    throw new Error('Количество не соответствует кратности рулонной печати.');
  }
  const normalized = geometry ? { id:source.rowId, rawUid:stock.uid } :
    normalizedRow({ ...row, ...(updateStock && { id: source.rowId }), printed: 0, cut: 0, taken: 0,
      rolls: target.department === 'roll' ? [] : undefined }, { id: target.supplyId }, target.department);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    shipmentName, market, source.supplyId, source.rowId, source.department, source.article, source.plan,
    source.expectedRevision, source.machine, source.extension, target.supplyId, target.department, normalized,
    ...(stock ? [kind, stock.destination, stock.createdAt, stock.sortOrder] : []),
    ...(reviewed ? [reviewedPlan] : []),
    ...(geometry ? ['stock-geometry-v1', geometry] : []),
  ])).digest('hex');
  return { operationId, shipmentName, market, source, target, normalized, fingerprint, stock, sameList, updateStock, geometry };
}

function referencesRow(value, rowId) {
  if (value === rowId) return true;
  return value !== null && typeof value === 'object' && Object.values(value).some(item => referencesRow(item,rowId));
}

function hasJournalWork(db, source) {
  const rows = db.prepare(`SELECT payload,facts,commit_token FROM printing_receipts
    WHERE supply_id=?`).all(source.supplyId);
  return rows.some(({ payload, facts, commit_token }) => {
    const records = JSON.parse(facts);
    const identity = [source.rowId, ...(source.rawUid && source.rawUid !== source.rowId ? [source.rawUid] : [])];
    const details = JSON.parse(payload);
    return identity.some(id => referencesRow(details,id) || referencesRow(records,id)) ||
      (commit_token !== 'sqlite-import' && records.some(item => articleKey(item.article) === articleKey(source.article)));
  });
}

function getPosition(db, id, rowId) {
  return db.prepare(`SELECT row_id,payload,plan,printed,cut,cut_available,sort_order,revision,stock_archived
    FROM printing_positions WHERE supply_id=? AND row_id=?`).get(id,rowId);
}

function hasProductionWork(db, source, old, row) {
  return !empty(old.printed) || !empty(old.cut) || !empty(row.printed) || !empty(row.cut) || !empty(row.taken) ||
    (row.rolls != null && (!Array.isArray(row.rolls) || row.rolls.length > 0)) || hasJournalWork(db, source);
}

export function inspectPrintingRouteSource({ dbFile, source }) {
  if (!supplyId.test(source?.supplyId || '') || typeof source.rowId !== 'string' || source.rowId.length > 240) {
    throw new Error('Не подтверждён исходный идентификатор задания.');
  }
  const db = printDatabase(dbFile,true);
  try {
    db.exec('BEGIN');
    const stored = getPosition(db,source.supplyId,source.rowId);
    if (!stored || stored.stock_archived) return null;
    const row = JSON.parse(stored.payload);
    const supply = db.prepare('SELECT * FROM printing_supplies WHERE id=?').get(source.supplyId);
    if (source.kind === 'stock' && (supply?.kind !== 'stock' || supply.retired !== 0 || supply.status !== 'open')) return null;
    const stock = supply?.kind === 'stock' ? { kind:'stock', destination:supply.stock_destination, listName:supply.name,
      createdAt:supply.stock_created_at ?? null, sortOrder:supply.sort_order, rawUid:row.rawUid || row.id,
      stockGeometrySupported:true, catalogStore:stockStore(row.catalogStore),
      size:typeof row.size === 'string' ? row.size : '', sheetsInProduct:row.sheetsInProduct ?? null,
      areaPerPiece:positive(row.areaPerPiece) ? row.areaPerPiece : null } : null;
    const work = hasProductionWork(db,{ ...source, article:row.article, rawUid:stock?.rawUid },stored,row);
    db.exec('COMMIT');
    return { article:row.article, plan:stored.plan, machine:row.machine, extension:row.extension ?? '',
      expectedRevision:stored.revision, hasWork:work, ...stock };
  } finally { db.close(); }
}

function routeOutcome(db, { operationId, fingerprint }) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'");
  const applied = exists.get('printing_route_receipts') && db.prepare(
    'SELECT fingerprint,target_row_id FROM printing_route_receipts WHERE operation_id=?').get(operationId);
  const cancelled = exists.get('printing_route_cancellations') && db.prepare(
    'SELECT fingerprint FROM printing_route_cancellations WHERE operation_id=?').get(operationId);
  if ((applied && cancelled) || (applied && applied.fingerprint !== fingerprint) ||
      (cancelled && cancelled.fingerprint !== fingerprint)) return { operationId, status:'operation-conflict' };
  if (applied) return { operationId, status:'already-applied', targetRowId:applied.target_row_id };
  return cancelled ? { operationId, status:'cancelled' } : null;
}

function routeTransaction(dbFile, readOnly, work) {
  const db = printDatabase(dbFile,readOnly);
  try {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = work(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}

function areaTargetIds(target) {
  return typeof target?.supplyId === 'string' && supplyId.test(target.supplyId) &&
    typeof target.rowId === 'string' && target.rowId.length > 0 &&
    target.rowId.length <= 240 && target.rowId.trim() === target.rowId;
}

function observedStore(row) {
  const store = value => value === 1 || value === '1' ? '1' : value === 2 || value === '2' ? '2' : '';
  const assigned = store(row.catalogStore);
  const source = store(row.store);
  return assigned && source && assigned !== source ? null : assigned || source;
}

function areaRepairState(db, { supplyId, rowId }) {
  const supply = db.prepare(`SELECT name,market,department,status,kind,retired FROM printing_supplies WHERE id=?`).get(supplyId);
  if (supply?.department !== 'roll' || supply.retired !== 0 || supply.status !== 'open' ||
      !['stock', 'supply'].includes(supply.kind) || !['OZON', 'WB'].includes(supply.market)) return null;
  const position = getPosition(db, supplyId, rowId);
  if (!position || position.stock_archived || !positiveInt(position.plan)) return null;
  const row = JSON.parse(position.payload);
  const store = observedStore(row);
  if (store === null || row.id !== rowId || row.plan !== position.plan ||
      typeof row.article !== 'string' || !row.article.trim() ||
      typeof row.machine !== 'string' || !row.machine.trim()) return null;
  return {
    payload: position.payload,
    row,
    target: {
      supplyId, rowId, rawUid: typeof row.rawUid === 'string' ? row.rawUid : '',
      revision: position.revision, supplyName: supply.name, department: supply.department,
      kind: supply.kind, market: supply.market, store, article: row.article, machine: row.machine,
      extension: typeof row.extension === 'string' ? row.extension : '', plan: position.plan,
      size: typeof row.size === 'string' ? row.size : '',
      widthM: positive(row.widthM) ? row.widthM : null,
      heightM: positive(row.heightM) ? row.heightM : null,
      sheetsInProduct: positiveInt(row.sheetsInProduct) ? row.sheetsInProduct : null,
      areaPerPiece: positive(row.areaPerPiece) ? row.areaPerPiece : null,
    },
  };
}

export function inspectPrintingAreaRepair({ dbFile, target }) {
  if (!areaTargetIds(target)) return { status:'unavailable' };
  return routeTransaction(dbFile, true, db => {
    const state = areaRepairState(db, target);
    return state ? { status:'ready', target:state.target } : { status:'unavailable' };
  });
}

function sizeInMeters(size) {
  const match = /^(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)(?:\s*см)?$/iu.exec(size.trim());
  if (!match) return [];
  return match.slice(1).map(value => Number(value.replace(',', '.')) / 100);
}

const sameMeasurement = (stored, confirmed) => Math.abs(stored - confirmed) < 1e-9;
const agreesWith = (stored, confirmed) => stored == null || sameMeasurement(stored, confirmed);
const areaIdentity = ['supplyId', 'rowId', 'rawUid', 'supplyName', 'department', 'kind', 'market', 'store', 'article', 'machine', 'extension', 'plan'];

export function applyPrintingAreaRepair({ dbFile, target, dimensions }) {
  const { widthM, heightM, sheetsInProduct } = dimensions ?? {};
  if (!areaTargetIds(target) || !Number.isSafeInteger(target.revision) || target.revision < 0 ||
      !positive(widthM) || !positive(heightM) || !positiveInt(sheetsInProduct)) {
    return { status:'conflict' };
  }
  const areaPerPiece = widthM * heightM * sheetsInProduct;
  if (!positive(areaPerPiece)) return { status:'conflict' };
  return routeTransaction(dbFile, false, db => {
    const state = areaRepairState(db, target);
    if (!state) return { status:'unavailable' };
    const current = state.target;
    if (areaIdentity.some(field => current[field] !== target[field])) return { status:'stale' };

    const [existingWidth, existingHeight] = sizeInMeters(current.size);
    if (!agreesWith(current.widthM, widthM) || !agreesWith(current.heightM, heightM) ||
        !agreesWith(existingWidth, widthM) || !agreesWith(existingHeight, heightM) ||
        (current.sheetsInProduct != null && current.sheetsInProduct !== sheetsInProduct)) return { status:'conflict' };
    if (current.areaPerPiece != null) {
      const applied = current.widthM != null && current.heightM != null &&
        current.sheetsInProduct === sheetsInProduct && sameMeasurement(current.areaPerPiece, areaPerPiece);
      return applied ? { status:'unchanged', target:current } : { status:'conflict' };
    }
    if (current.revision !== target.revision) return { status:'stale' };

    const fields = { widthM, heightM, sheetsInProduct, areaPerPiece };
    const update = db.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1
      WHERE supply_id=? AND row_id=? AND revision=? AND payload=? AND stock_archived=0`);
    const saved = update.run(JSON.stringify({ ...state.row, ...fields }), current.supplyId, current.rowId,
      current.revision, state.payload);
    return saved.changes === 1 ? { status:'applied', target:{ ...current, ...fields, revision:current.revision+1 } }
      : { status:'stale' };
  });
}

export function readPrintingRouteReceipt({ dbFile, intent }) {
  const change = prepare(intent);
  const result = routeTransaction(dbFile,true,db => routeOutcome(db,change));
  if (result?.status === 'operation-conflict') throw new Error('Сохранён другой перенос с тем же идентификатором.');
  return result;
}

export function cancelPrintingRoute({ dbFile, intent }) {
  const change = prepare(intent);
  return routeTransaction(dbFile,false,db => {
    const prior = routeOutcome(db,change);
    if (prior) return prior;
    db.exec(`CREATE TABLE IF NOT EXISTS printing_route_cancellations (
      operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, recorded_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO printing_route_cancellations(operation_id,fingerprint,recorded_at)
      VALUES(?,?,?)`).run(change.operationId,change.fingerprint,new Date().toISOString());
    return { operationId:change.operationId, status:'cancelled' };
  });
}

function stockCounterpart(db, { shipmentName, market, source, target, stock }, from, to) {
  const sameList = (list, department) => list?.kind === 'stock' && list.retired === 0 &&
    list.market === market && list.department === department && list.name === shipmentName &&
    list.stock_destination === stock.destination;
  if (!sameList(from, source.department) || from.status !== 'open') return { status:'source-unavailable' };
  if (to ? !sameList(to, target.department) || !['open', 'completed'].includes(to.status) : !stock.batch) {
    return { status:'counterpart-unavailable' };
  }
  if (db.prepare('SELECT 1 FROM printing_supplies WHERE department=? AND name=? AND id<>?')
      .get(target.department, shipmentName, target.supplyId)) return { status:'counterpart-ambiguous' };
  const dates = [from.stock_created_at, to?.stock_created_at, stock.createdAt].filter(date => date != null);
  if (new Set(dates).size > 1 || (stock.sortOrder !== null && stock.sortOrder !== from.sort_order)) {
    return { status:'counterpart-changed' };
  }
  return { status:'ready', exists:Boolean(to), createdAt:dates[0] ?? null, sortOrder:from.sort_order };
}

function checkQueue(db, change) {
  const { shipmentName, market, source, target, normalized, stock, sameList, geometry } = change;
  const findSupply = db.prepare('SELECT * FROM printing_supplies WHERE id=?');
  const from = findSupply.get(source.supplyId);
  const to = findSupply.get(target.supplyId);
  const counterpart = stock ? stockCounterpart(db, change, from, to) : null;
  if (counterpart) {
    if (counterpart.status !== 'ready') return counterpart;
  } else {
    const titled = row => row?.kind === 'supply' && row.retired === 0 && row.status === 'open' &&
      row.market === market && titleKey(row.name) === titleKey(shipmentName);
    if (!titled(from) || from.department !== source.department) return { status:'source-unavailable' };
    if (!titled(to) || to.department !== target.department) return { status:'counterpart-unavailable' };
    const sameTitle = db.prepare(`SELECT name FROM printing_supplies
      WHERE department=? AND market=? AND status='open' AND retired=0 AND kind='supply'`).all(to.department,market);
    if (sameTitle.filter(row => titleKey(row.name) === titleKey(shipmentName)).length !== 1) {
      return { status:'counterpart-ambiguous' };
    }
  }
  const old = getPosition(db,source.supplyId,source.rowId);
  if (!old || old.stock_archived || old.plan !== source.plan || old.revision !== source.expectedRevision) {
    return { status:'source-changed' };
  }
  const row = JSON.parse(old.payload);
  if (row.id !== source.rowId || articleKey(row.article) !== articleKey(source.article) ||
      row.plan !== source.plan || row.machine !== source.machine || (row.extension ?? '') !== source.extension ||
      (stock && (row.rawUid || row.id) !== stock.uid)) {
    return { status:'source-changed' };
  }
  if (hasProductionWork(db,source,old,row)) {
    return { status:'source-work-exists' };
  }
  if (geometry) {
    const sheets = row.sheetsInProduct;
    if (stockStore(row.catalogStore) !== geometry.store || observedStore(row) !== geometry.store ||
        !positiveInt(sheets) || (geometry.sheetsInProduct !== null && geometry.sheetsInProduct !== sheets) ||
        !sameMeasurement(geometry.areaPerPiece, geometry.unitArea * sheets)) return { status:'source-changed' };
    return { status:'ready', old, row };
  }
  const destination = db.prepare('SELECT row_id,payload FROM printing_positions WHERE supply_id=?').all(target.supplyId);
  if (destination.some(item => {
    if (sameList && item.row_id === source.rowId) return false;
    const row = JSON.parse(item.payload);
    return item.row_id === normalized.id || row.rawUid === normalized.rawUid ||
      articleKey(row.article) === articleKey(source.article);
  })) {
    return { status:'counterpart-article-exists' };
  }
  return { status:'ready', old, counterpart };
}

export function applyPrintingRoute({ dbFile, intent }) {
  const change = prepare(intent);
  const { operationId, fingerprint, source, target, normalized, stock, updateStock, shipmentName, market, geometry } = change;
  return routeTransaction(dbFile,false,db => {
    const prior = routeOutcome(db,change);
    if (prior) return prior;
    const checked = checkQueue(db,change);
    if (checked.status !== 'ready') return { operationId, status:checked.status };
    db.exec(`CREATE TABLE IF NOT EXISTS printing_route_receipts (
      operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, recorded_at TEXT NOT NULL,
      source_supply_id TEXT NOT NULL, source_row_id TEXT NOT NULL, source_payload TEXT NOT NULL,
      target_supply_id TEXT NOT NULL, target_row_id TEXT NOT NULL
    )`);
    if (stock && !updateStock) {
      const { exists, createdAt, sortOrder } = checked.counterpart;
      if (exists) {
        db.prepare(`UPDATE printing_supplies SET status='open',stock_created_at=coalesce(stock_created_at,?) WHERE id=?`)
          .run(createdAt, target.supplyId);
      } else {
        db.prepare(`INSERT INTO printing_supplies(id,name,department,status,sort_order,market,kind,stock_destination,stock_created_at)
          VALUES(?,?,?,'open',?,?,'stock',?,?)`).run(target.supplyId, shipmentName, target.department,
          sortOrder, market, stock.destination, createdAt);
      }
    }
    const sourceWhere = `WHERE supply_id=? AND row_id=? AND revision=? AND payload=?${stock ? ' AND stock_archived=0' : ''}`;
    const sourceArgs = [source.supplyId,source.rowId,source.expectedRevision,checked.old.payload];
    let updated;
    if (geometry) {
      const { size, areaPerPiece } = geometry;
      const payload = JSON.stringify({ ...checked.row, size, areaPerPiece });
      updated = db.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1 ${sourceWhere}`)
        .run(payload,...sourceArgs);
    } else {
      const payload = JSON.stringify(normalized);
      const cutAvailable = availableToCut(normalized,target.department);
      if (updateStock) {
        updated = db.prepare(`UPDATE printing_positions SET payload=?,plan=?,cut_available=?,revision=revision+1 ${sourceWhere}`)
          .run(payload,normalized.plan,cutAvailable,...sourceArgs);
      } else {
        db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
          VALUES(?,?,(SELECT ifnull(max(sort_order),-1)+1 FROM printing_positions WHERE supply_id=?),?,?,?,?,?)`)
          .run(target.supplyId,normalized.id,target.supplyId,payload,normalized.plan,normalized.printed,normalized.cut,cutAvailable);
        const removeSource = stock ? 'UPDATE printing_positions SET stock_archived=1,revision=revision+1' : 'DELETE FROM printing_positions';
        updated = db.prepare(`${removeSource} ${sourceWhere}`).run(...sourceArgs);
      }
    }
    if (updated.changes !== 1) throw new Error('Исходное задание изменилось во время переноса.');
    if (stock && !updateStock) {
      db.prepare(`UPDATE printing_supplies SET status='completed' WHERE id=? AND NOT EXISTS
        (SELECT 1 FROM printing_positions WHERE supply_id=? AND stock_archived=0)`).run(source.supplyId, source.supplyId);
    }
    db.prepare(`INSERT INTO printing_route_receipts
      (operation_id,fingerprint,recorded_at,source_supply_id,source_row_id,source_payload,target_supply_id,target_row_id)
      VALUES(?,?,?,?,?,?,?,?)`)
      .run(operationId,fingerprint,new Date().toISOString(),source.supplyId,source.rowId,JSON.stringify(checked.old),
        target.supplyId,normalized.id);
    return { operationId, status:'applied', targetRowId:normalized.id };
  });
}
