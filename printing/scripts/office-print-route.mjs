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
const supplyArticleKey = (value, market) => market === 'OZON' ? articleKey(value)
  : String(value ?? '').trim().normalize('NFC').toUpperCase();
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

function prepareStock({ shipmentName, market, source, target, destination, geometryOnly, catalogBackfill }) {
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
      !validUid(source.rowId) || !validUid(uid) || target.row.id !== (geometryOnly || catalogBackfill ? source.rowId : uid) ||
      target.row.rawUid !== uid ||
      (createdAt !== null && (!batch || !validDate(createdAt))) ||
      (sortOrder !== null && !Number.isSafeInteger(sortOrder))) {
    throw new Error('Не подтверждены реквизиты переноса задания запасов.');
  }
  return { destination, uid, batch: Boolean(batch), createdAt, sortOrder };
}

function routeGeometry(source, row) {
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
    throw new Error('Не подтверждены размер, площадь или реквизиты задания Печати.');
  }
  return { store, size, areaPerPiece, unitArea, sheetsInProduct:row.sheetsInProduct ?? null };
}

function prepare(intent) {
  const { operationId, shipmentName, market, source, target, kind = 'supply', reviewedPlan,
    geometryOnly = false, updateSheets = false, catalogBackfill = false, fillMissing = false } = intent || {};
  const row = target?.row;
  const sameList = source?.supplyId === target?.supplyId;
  const reviewed = positiveInt(reviewedPlan) && reviewedPlan === row?.plan;
  const catalogPlan = kind === 'supply' && positiveInt(intent.catalogPlan) &&
    intent.catalogPlan === source?.plan && row?.plan === source.plan && !geometryOnly &&
    reviewedPlan === undefined && (source.machine !== row.machine || source.extension !== row.extension);
  if (intent?.catalogPlan !== undefined && !catalogPlan) throw Error('Не подтверждён исходный тираж.');
  const updateStock = sameList && kind === 'stock';
  const updateSupplyGeometry = geometryOnly && kind === 'supply' && sameList;
  if (!row || !uuid.test(operationId || '') || typeof shipmentName !== 'string' || !titleKey(shipmentName) ||
      !['OZON', 'WB'].includes(market) || !['supply', 'stock'].includes(kind) ||
      typeof geometryOnly !== 'boolean' || (geometryOnly && ((!updateStock && !updateSupplyGeometry) || reviewedPlan !== undefined)) ||
      typeof fillMissing !== 'boolean' || (fillMissing && (!updateSupplyGeometry || source.department !== 'roll')) ||
      typeof catalogBackfill !== 'boolean' || (catalogBackfill && (!updateStock || geometryOnly || reviewedPlan !== undefined)) ||
      typeof updateSheets !== 'boolean' || (updateSheets && (!geometryOnly || !updateStock || !positiveInt(row.sheetsInProduct))) ||
      !departments.has(source?.department) || !departments.has(target?.department) ||
      (source.department === target.department) !== sameList || (sameList && !reviewed && !catalogPlan && !geometryOnly && !catalogBackfill) ||
      !supplyId.test(source.supplyId || '') || !supplyId.test(target.supplyId || '') ||
      !source.rowId || source.rowId.length > 240 || typeof source.machine !== 'string' ||
      typeof source.extension !== 'string' || !Number.isSafeInteger(source.expectedRevision) || source.expectedRevision < 0 ||
      !articleKey(source.article) || !positiveInt(source.plan) || (!reviewed && row?.plan !== source.plan) ||
      (reviewedPlan !== undefined && !reviewed) || (sameList && !updateStock && !updateSupplyGeometry && row.id === source.rowId) ||
      articleKey(row.article) !== articleKey(source.article) || typeof row.rawUid !== 'string' || !row.rawUid.trim() ||
      !row.machine?.trim() || (target.department === 'roll' && !row.extension?.trim())) {
    throw new Error('Не подтверждены реквизиты переноса задания Печати.');
  }
  if (updateSupplyGeometry && (row.id !== source.rowId || !validUid(source.rawUid) ||
      row.rawUid !== source.rawUid || !positiveInt(row.sheetsInProduct))) {
    throw new Error('Не подтверждены реквизиты обновления размера поставки.');
  }
  const stock = kind === 'stock' ? prepareStock(intent) : null;
  const geometry = geometryOnly ? routeGeometry(source, row) : null;
  if (catalogBackfill && (!stockStore(row.store) || row.article !== source.article || row.machine !== source.machine ||
      row.extension !== source.extension || row.catalogMissing === true ||
      (row.catalogMarket !== undefined && row.catalogMarket !== 'WB'))) {
    throw new Error('Для обновления карточки должны совпасть артикул, станок, расширение и план.');
  }
  const xerox = !geometry && target.department === 'box' && /^(?:xerox|ксерокс|x|х)$/iu.test(row.machine.trim());
  const waiting = row.layoutMultiplicityPending === true && row.layoutCheckPending === true &&
    xerox && kind === 'supply' && (reviewed || catalogPlan) && source.department === 'roll' && source.plan === row.plan &&
    row.extension === 'X' && row.multiplicity === null &&
    (row.sheetsInProduct === null || positiveInt(row.sheetsInProduct));
  if (xerox && !waiting && (!positiveInt(row.sheetsInProduct) || !positiveInt(row.multiplicity))) {
    throw new Error('Для задания Xerox нужны подтверждённые листы на изделие и кратность.');
  }
  if ((stock || reviewed) && xerox && !waiting && BigInt(row.plan) * BigInt(row.sheetsInProduct) % BigInt(row.multiplicity) !== 0n) {
    throw new Error(stock ? 'План задания запасов не соответствует целому числу листов Xerox.' : 'Количество не соответствует кратности Xerox.');
  }
  if (reviewed && target.department === 'roll' && (!positiveInt(row.multiplicity) || row.plan % row.multiplicity !== 0)) {
    throw new Error('Количество не соответствует кратности рулонной печати.');
  }
  const normalized = geometry ? { id:source.rowId, rawUid:stock?.uid ?? source.rawUid } :
    normalizedRow({ ...row, ...(updateStock && { id: source.rowId }), printed: 0, cut: 0, taken: 0,
      rolls: target.department === 'roll' ? [] : undefined }, { id: target.supplyId, kind }, target.department);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    shipmentName, market, source.supplyId, source.rowId, source.department, source.article, source.plan,
    source.expectedRevision, source.machine, source.extension, target.supplyId, target.department, normalized,
    ...(stock ? [kind, stock.destination, stock.createdAt, stock.sortOrder] : []),
    ...(reviewed ? [reviewedPlan] : []),
    ...(catalogPlan ? ["catalog-plan",intent.catalogPlan] : []),
    ...(geometry ? [stock ? (updateSheets ? 'stock-measurements-v1' : 'stock-geometry-v1') : 'supply-geometry-v1', geometry] : []),
    ...(fillMissing ? ['fill-missing-roll-area'] : []),
    ...(catalogBackfill ? ['stock-card-v1'] : []),
  ])).digest('hex');
  return { operationId, shipmentName, market, source, target, normalized, fingerprint, stock, sameList, updateStock,
    geometry, catalogBackfill, fillMissing, writeSheets:!stock || updateSheets };
}

function referencesRow(value, rowId) {
  if (value === rowId) return true;
  return value !== null && typeof value === 'object' && Object.values(value).some(item => referencesRow(item,rowId));
}

function printingJournal(db, supplyId) {
  return db.prepare(`SELECT payload,facts,commit_token FROM printing_receipts
    WHERE supply_id=?`).all(supplyId).map(({ payload, facts, commit_token }) => ({
    details: JSON.parse(payload), records: JSON.parse(facts), commitToken: commit_token,
  }));
}

function hasJournalWork(db, source, assignments = [], journal = printingJournal(db, source.supplyId)) {
  // Only ignore assignments accounted for by reversals or the verified rolls
  // still on this row. Every printing or cutting receipt remains work.
  const rollSupply = source.supplyId.startsWith('RITM_LOCAL_D1_ROLL_PRINTING:');
  const balance = new Map();
  const removed = new Set();
  const identity = [source.rowId, ...(source.rawUid && source.rawUid !== source.rowId ? [source.rawUid] : [])];
  const article = articleKey(source.article);
  for (const { details, records, commitToken } of journal) {
    const relevant = records.filter(item => articleKey(item.article) === article);
    if (!identity.some(id => referencesRow(details,id) || referencesRow(records,id)) &&
        (commitToken === 'sqlite-import' || !relevant.length)) continue;
    if (!rollSupply || commitToken === 'sqlite-import' || details[0] !== source.supplyId) return true;
    if (details[1] === 'create' && !records.length && Array.isArray(details[3])) {
      const items = details[3].filter(i => i.rowId === source.rowId);
      if (items.length !== 1) return true;
      const { quantity, count, expectedPlan } = items[0];
      if (!positiveInt(quantity) || !positiveInt(count) || expectedPlan !== source.plan) return true;
      balance.set(quantity,(balance.get(quantity) || 0) + count);
    } else if (details[1] === 'delete-roll' && Array.isArray(details[2]) && relevant.length) {
      const items = details[2].filter(i => i.rowId === source.rowId);
      if (items.length !== relevant.length) return true;
      for (const fact of relevant) {
        if (!['roll-remove-article','roll-delete'].includes(fact.operation) || fact.correction !== true ||
            !positiveInt(fact.quantity) || fact.before !== fact.quantity || fact.after !== 0 ||
            !validUid(fact.rollId) || removed.has(fact.rollId) || !items.some(i=>i.rollId === fact.rollId)) return true;
        removed.add(fact.rollId);
        balance.set(fact.quantity,(balance.get(fact.quantity) || 0) - 1);
      }
    } else return true;
  }
  for (const { quantity } of assignments) balance.set(quantity, (balance.get(quantity) || 0) - 1);
  return [...balance.values()].some(value => value !== 0);
}
function getPosition(db, id, rowId) {
  return db.prepare(`SELECT row_id,payload,plan,printed,cut,cut_available,sort_order,revision,stock_archived
    FROM printing_positions WHERE supply_id=? AND row_id=?`).get(id,rowId);
}

function hasProductionWork(db, source, old, row) {
  return !empty(old.printed) || !empty(old.cut) || !empty(row.printed) || !empty(row.cut) || !empty(row.taken) ||
    (row.rolls != null && (!Array.isArray(row.rolls) || row.rolls.length > 0)) || hasJournalWork(db, source);
}

function positionGeometryFields(position, row) {
  const catalogStore = stockStore(row.catalogStore);
  if (!catalogStore || catalogStore !== observedStore(row) || row.id !== position.row_id ||
      row.plan !== position.plan || !positiveInt(position.plan) || !validUid(row.article)) return null;
  return {
    rawUid:validUid(row.rawUid) ? row.rawUid : null, catalogStore, size:typeof row.size === 'string' ? row.size : '',
    sheetsInProduct:positiveInt(row.sheetsInProduct) ? row.sheetsInProduct : null,
    areaPerPiece:positive(row.areaPerPiece) ? row.areaPerPiece : null,
  };
}

function confirmedGeometryFields(position, row, department) {
  const fields = positionGeometryFields(position, row);
  const emptyRolls = Array.isArray(row.rolls) && row.rolls.length === 0;
  const untouched = department === 'box' ? row.taken === 0 && (row.rolls == null || emptyRolls) &&
    typeof row.fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(row.fingerprint)
    : empty(row.taken) && emptyRolls;
  if (!fields?.rawUid || !validUid(row.machine) ||
      !(validUid(row.extension) || department === 'box' && row.extension === '') ||
      position.printed !== 0 || position.cut !== 0 || row.printed !== 0 || row.cut !== 0 ||
      !untouched) return null;
  return fields;
}

function missingRollGeometryFields(position, row, department) {
  if (department !== 'roll' || !empty(row.areaPerPiece) || position.printed !== 0 || position.cut !== 0 ||
      row.printed !== 0 || row.cut !== 0 || !empty(row.taken) || !Array.isArray(row.rolls) ||
      (!empty(row.widthM) && !positive(row.widthM)) || (!empty(row.heightM) && !positive(row.heightM)) ||
      (!empty(row.sheetsInProduct) && !positiveInt(row.sheetsInProduct)) ||
      row.rolls.some(roll => !roll || !validUid(roll.id) || !positiveInt(roll.quantity) || roll.printed !== 0 || roll.cut !== 0 ||
        roll.legacyOnly || roll.cutterStart) ||
      row.rolls.reduce((sum, roll) => sum + roll.quantity, 0) > position.plan) return null;
  const fields = positionGeometryFields(position, row);
  if (!fields?.rawUid || !validUid(row.machine) || !validUid(row.extension)) return null;
  return { ...fields, fillMissing: true, assigned: row.rolls.length > 0,
    widthM: positive(row.widthM) ? row.widthM : null, heightM: positive(row.heightM) ? row.heightM : null };
}

function activeGeometrySupply(supply) {
  return supply?.kind === 'supply' && departments.has(supply.department) && supply.status === 'open' &&
    supply.retired === 0 && ['WB', 'OZON'].includes(supply.market);
}

export function listPrintingSupplyGeometryCandidates({ dbFile, filter }) {
  if (filter !== undefined && (!filter || !['WB', 'OZON'].includes(filter.market) ||
      !['1', '2'].includes(filter.store) || !validUid(filter.article) ||
      (filter.includeStarted !== undefined && typeof filter.includeStarted !== 'boolean'))) {
    throw new Error('Не подтверждены реквизиты справочника для сверки размеров.');
  }
  const includeStarted = filter?.includeStarted === true;
  return routeTransaction(dbFile, true, db => {
    const limit = 4000;
    const filterSql = filter ? `AND s.market=? AND json_extract(p.payload,'$.catalogStore')=?
      AND printing_geometry_article(json_extract(p.payload,'$.article'),s.market)=?` : '';
    const filterArgs = filter ? [filter.market, filter.store, supplyArticleKey(filter.article, filter.market)] : [];
    if (filter) db.function('printing_geometry_article', { deterministic:true }, supplyArticleKey);
    const untouchedSql = includeStarted ? '' : `AND p.printed=0 AND p.cut=0
      AND json_extract(p.payload,'$.printed')=0 AND json_extract(p.payload,'$.cut')=0
      AND ((s.department='box' AND json_extract(p.payload,'$.taken')=0)
        OR (s.department='roll' AND coalesce(json_extract(p.payload,'$.taken'),0)=0
          AND json_type(p.payload,'$.rolls')='array' AND (json_array_length(p.payload,'$.rolls')=0
            OR coalesce(json_extract(p.payload,'$.areaPerPiece'),0)=0)))`;
    const positions = db.prepare(`SELECT p.supply_id, p.row_id, p.plan, p.revision, p.printed, p.cut, p.payload,
      s.name, s.market, s.department FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      WHERE s.kind='supply' AND s.department IN ('roll','box') AND s.status='open' AND s.retired=0 AND s.market IN ('WB','OZON')
      AND p.stock_archived=0 AND p.plan>0 AND json_extract(p.payload,'$.catalogStore') IN ('1','2')
      ${filterSql} ${untouchedSql} LIMIT ?`).all(...filterArgs, limit + 1);
    if (positions.length > limit) throw new Error('Слишком много заданий для сверки размеров.');
    const journals = new Map();
    return positions.flatMap(position => {
      const row = JSON.parse(position.payload);
      const confirmed = confirmedGeometryFields(position, row, position.department);
      const missing = missingRollGeometryFields(position, row, position.department);
      const fields = missing ?? confirmed ?? (includeStarted ? positionGeometryFields(position, row) : null);
      if (!fields) return [];
      const candidate = {
        ...fields, supplyId:position.supply_id, rowId:position.row_id, supplyName:position.name,
        market:position.market, department:position.department, article:row.article, plan:position.plan, machine:row.machine,
        extension:row.extension, revision:position.revision,
      };
      if (missing && !journals.has(position.supply_id)) {
        journals.set(position.supply_id, printingJournal(db, position.supply_id));
      }
      const started = missing ? hasJournalWork(db, candidate, row.rolls, journals.get(position.supply_id)) :
        includeStarted && hasProductionWork(db, candidate, position, row);
      if (!includeStarted) return started ? [] : [candidate];
      return [{ ...candidate, started, geometryEligible:!!(confirmed || missing) && !started }];
    });
  });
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
    if (source.kind === 'supply' && !activeGeometrySupply(supply)) return null;
    const stock = supply?.kind === 'stock' ? { kind:'stock', destination:supply.stock_destination, listName:supply.name,
      createdAt:supply.stock_created_at ?? null, sortOrder:supply.sort_order, rawUid:row.rawUid || row.id,
      stockGeometrySupported:true, catalogStore:stockStore(row.catalogStore),
      size:typeof row.size === 'string' ? row.size : '', sheetsInProduct:row.sheetsInProduct ?? null,
      areaPerPiece:positive(row.areaPerPiece) ? row.areaPerPiece : null,
      ...(supply.status === 'open' && supply.retired === 0 && departments.has(supply.department) &&
        confirmedGeometryFields(stored, row, supply.department) && { stockGeometrySheetsSupported:true }) } : null;
    const supplyFields = source.kind === 'supply' ? confirmedGeometryFields(stored, row, supply.department) : null;
    const supplyGeometry = supplyFields ? {
      ...supplyFields, kind:'supply', supplyGeometrySupported:true, market:supply.market, department:supply.department,
    } : null;
    if (source.kind === 'supply' && !supplyGeometry) return null;
    const work = hasProductionWork(db,{ ...source, article:row.article, plan:stored.plan, rawUid:stock?.rawUid ?? supplyGeometry?.rawUid },stored,row);
    db.exec('COMMIT');
    return { article:row.article, plan:stored.plan, machine:row.machine, extension:row.extension ?? '',
      expectedRevision:stored.revision, hasWork:work, ...stock, ...supplyGeometry };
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

function fitsPhysicalSheets(row, sheets) {
  if (!positiveInt(row.multiplicity)) return false;
  const total = BigInt(row.plan) * BigInt(sheets), multiple = BigInt(row.multiplicity);
  return total % multiple === 0n && total / multiple <= BigInt(Number.MAX_SAFE_INTEGER);
}

function checkQueue(db, change) {
  const { shipmentName, market, source, target, normalized, stock, sameList, geometry, catalogBackfill, fillMissing, writeSheets } = change;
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
  const missing = fillMissing ? missingRollGeometryFields(old, row, source.department) : null;
  const work = missing ? hasJournalWork(db, source, row.rolls) : hasProductionWork(db, source, old, row);
  if (work) return { status:'source-work-exists' };
  if (fillMissing) {
    if (!missing) return { status:'source-changed' };
    const [widthM, heightM] = sizeInMeters(geometry.size);
    const [knownWidth, knownHeight] = sizeInMeters(missing.size);
    if ((missing.size && (!sameMeasurement(knownWidth, widthM) || !sameMeasurement(knownHeight, heightM))) ||
        !agreesWith(missing.widthM, widthM) || !agreesWith(missing.heightM, heightM) ||
        (missing.sheetsInProduct != null && missing.sheetsInProduct !== geometry.sheetsInProduct))
      return { status:'source-changed' };
  }
  if (catalogBackfill && (row.catalogMissing !== true ||
      (row.catalogStore && row.catalogStore !== normalized.catalogStore))) return { status:'source-changed' };
  if (geometry) {
    const sheets = writeSheets ? geometry.sheetsInProduct : row.sheetsInProduct;
    if (stockStore(row.catalogStore) !== geometry.store || observedStore(row) !== geometry.store ||
        !positiveInt(sheets) || (geometry.sheetsInProduct !== null && geometry.sheetsInProduct !== sheets) ||
        !sameMeasurement(geometry.areaPerPiece, geometry.unitArea * sheets)) return { status:'source-changed' };
    if (writeSheets) {
      if (!(missing || confirmedGeometryFields(old, row, source.department)) ||
          row.rawUid !== source.rawUid || row.article !== source.article)
        return { status:'source-changed' };
      if (source.department === 'box' && /^(?:xerox|ксерокс|x|х)$/iu.test(row.machine.trim()) && !fitsPhysicalSheets(row, sheets))
        return { status:'geometry-plan-incompatible' };
      const peers = db.prepare(`SELECT payload FROM printing_positions
        WHERE supply_id=? AND row_id<>? AND stock_archived=0`).all(source.supplyId, source.rowId);
      if (peers.some(({ payload }) => {
        const peer = JSON.parse(payload);
        return peer.rawUid === source.rawUid || supplyArticleKey(peer.article, market) === supplyArticleKey(row.article, market);
      })) return { status:'counterpart-article-exists' };
    }
    return { status:'ready', old, row };
  }
  const destination = db.prepare('SELECT row_id,payload,stock_archived FROM printing_positions WHERE supply_id=?').all(target.supplyId);
  if (destination.some(item => {
    if (sameList && item.row_id === source.rowId) return false;
    const row = JSON.parse(item.payload);
    return item.row_id === normalized.id || row.rawUid === normalized.rawUid ||
      (!item.stock_archived && articleKey(row.article) === articleKey(source.article));
  })) {
    return { status:'counterpart-article-exists' };
  }
  return { status:'ready', old, row, counterpart };
}

export function applyPrintingRoute({ dbFile, intent }) {
  const change = prepare(intent);
  const { operationId, fingerprint, source, target, normalized, stock, updateStock, shipmentName, market,
    geometry, catalogBackfill, writeSheets } = change;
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
      const [widthM, heightM] = sizeInMeters(size);
      const row = checked.row;
      const nextFingerprint = writeSheets && source.department === 'box'
        ? createHash('sha256').update(JSON.stringify([
          'catalog-geometry-v1', row.fingerprint, row.plan, geometry.sheetsInProduct, row.multiplicity, size, areaPerPiece,
        ])).digest('hex') : null;
      const payload = JSON.stringify({ ...checked.row, size, areaPerPiece,
        ...(writeSheets && { widthM, heightM, sheetsInProduct:geometry.sheetsInProduct }),
        ...(!stock && { supplyGeometryFromCatalog:true }),
        ...(nextFingerprint && { fingerprint:nextFingerprint }) });
      updated = db.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1 ${sourceWhere}`)
        .run(payload,...sourceArgs);
    } else if (catalogBackfill) {
      const { catalogMissing: _missing, ...existing } = checked.row;
      const { catalogStore, catalogMarket, name, photo, size, areaPerPiece, sheetsInProduct, multiplicity } = normalized;
      const next = { ...existing, catalogStore, ...(catalogMarket && { catalogMarket }),
        name: name || existing.name, photo: photo || existing.photo, size: size || existing.size,
        areaPerPiece: areaPerPiece ?? existing.areaPerPiece, sheetsInProduct: sheetsInProduct ?? existing.sheetsInProduct,
        multiplicity: multiplicity ?? existing.multiplicity };
      if (source.department === 'box') next.fingerprint = createHash('sha256')
        .update(JSON.stringify(['stock-card-v1', existing.fingerprint, next.areaPerPiece, next.sheetsInProduct, next.multiplicity])).digest('hex');
      updated = db.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1 ${sourceWhere}`)
        .run(JSON.stringify(next),...sourceArgs);
    } else {
      const priority = normalized.urgent === undefined && typeof checked.row.urgent === 'boolean'
        ? { urgent: checked.row.urgent } : {};
      const payload = JSON.stringify({ ...normalized, ...priority });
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
