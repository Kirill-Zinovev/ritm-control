import { createHash } from 'node:crypto';
import { availableToCut, normalizedRow, printDatabase } from './office-print-inbox.mjs';

const departments = new Set(['box', 'roll']);
const supplyId = /^[\w-]{20,100}:\d{1,16}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const articleKey = value => String(value ?? '').trim().normalize('NFC').toUpperCase()
  .replace(/\(OZ\)$/iu, '').trim();
const titleKey = value => String(value ?? '').trim().normalize('NFC').toLocaleLowerCase('ru').replace(/\s+/gu, ' ');
const empty = value => value == null || value === 0;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;

function prepare(intent) {
  const { operationId, shipmentName, market, source, target } = intent || {};
  const row = target?.row;
  if (!uuid.test(operationId || '') || !titleKey(shipmentName) || !['OZON', 'WB'].includes(market) ||
      !departments.has(source?.department) || !departments.has(target?.department) ||
      source.department === target.department || !supplyId.test(source.supplyId || '') ||
      !supplyId.test(target.supplyId || '') || source.supplyId === target.supplyId ||
      !source.rowId || source.rowId.length > 240 || typeof source.machine !== 'string' ||
      typeof source.extension !== 'string' || !Number.isSafeInteger(source.expectedRevision) || source.expectedRevision < 0 ||
      !articleKey(source.article) || !positiveInt(source.plan) || row?.plan !== source.plan ||
      articleKey(row.article) !== articleKey(source.article) || typeof row.rawUid !== 'string' || !row.rawUid.trim() ||
      !row.machine?.trim() || (target.department === 'roll' && !row.extension?.trim())) {
    throw new Error('Не подтверждены реквизиты переноса задания Печати.');
  }
  if (target.department === 'box' && /^(?:xerox|ксерокс|x|х)$/iu.test(row.machine.trim()) &&
      (!positiveInt(row.sheetsInProduct) || !positiveInt(row.multiplicity))) {
    throw new Error('Для задания Xerox нужны подтверждённые листы на изделие и кратность.');
  }
  const normalized = normalizedRow({ ...row, printed: 0, cut: 0, taken: 0,
    rolls: target.department === 'roll' ? [] : undefined }, { id: target.supplyId }, target.department);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    shipmentName, market, source.supplyId, source.rowId, source.department, source.article, source.plan,
    source.expectedRevision, source.machine, source.extension, target.supplyId, target.department, normalized,
  ])).digest('hex');
  return { operationId, shipmentName, market, source, target, normalized, fingerprint };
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
    return referencesRow(JSON.parse(payload),source.rowId) || referencesRow(records,source.rowId) ||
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
    const work = hasProductionWork(db,{ ...source, article:row.article },stored,row);
    db.exec('COMMIT');
    return { article:row.article, plan:stored.plan, machine:row.machine, extension:row.extension ?? '',
      expectedRevision:stored.revision, hasWork:work };
  } finally { db.close(); }
}

export function readPrintingRouteReceipt({ dbFile, intent }) {
  const { operationId, fingerprint } = prepare(intent);
  const db = printDatabase(dbFile,true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='printing_route_receipts' AND type='table'").get()) return null;
    const row = db.prepare('SELECT fingerprint,target_row_id FROM printing_route_receipts WHERE operation_id=?').get(operationId);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) throw new Error('Сохранён другой перенос с тем же идентификатором.');
    return { operationId, status:'already-applied', targetRowId:row.target_row_id };
  } finally { db.close(); }
}

function checkQueue(db, { shipmentName, market, source, target, normalized }) {
  const findSupply = db.prepare(`SELECT id,name,market,department,status,kind,retired
    FROM printing_supplies WHERE id=?`);
  const from = findSupply.get(source.supplyId);
  const to = findSupply.get(target.supplyId);
  const titled = row => row?.kind === 'supply' && row.retired === 0 && row.status === 'open' &&
    row.market === market && titleKey(row.name) === titleKey(shipmentName);
  if (!titled(from) || from.department !== source.department) return { status:'source-unavailable' };
  if (!titled(to) || to.department !== target.department) return { status:'counterpart-unavailable' };
  const sameTitle = db.prepare(`SELECT name FROM printing_supplies
    WHERE department=? AND market=? AND status='open' AND retired=0 AND kind='supply'`).all(to.department,market);
  if (sameTitle.filter(row => titleKey(row.name) === titleKey(shipmentName)).length !== 1) {
    return { status:'counterpart-ambiguous' };
  }
  const old = getPosition(db,source.supplyId,source.rowId);
  if (!old || old.stock_archived || old.plan !== source.plan || old.revision !== source.expectedRevision) {
    return { status:'source-changed' };
  }
  const row = JSON.parse(old.payload);
  if (row.id !== source.rowId || articleKey(row.article) !== articleKey(source.article) ||
      row.plan !== source.plan || row.machine !== source.machine || (row.extension ?? '') !== source.extension) {
    return { status:'source-changed' };
  }
  if (hasProductionWork(db,source,old,row)) {
    return { status:'source-work-exists' };
  }
  const destination = db.prepare('SELECT row_id,payload FROM printing_positions WHERE supply_id=?').all(target.supplyId);
  if (destination.some(item => {
    const row = JSON.parse(item.payload);
    return item.row_id === normalized.id || row.rawUid === normalized.rawUid ||
      articleKey(row.article) === articleKey(source.article);
  })) {
    return { status:'counterpart-article-exists' };
  }
  return { status:'ready', old };
}

export function applyPrintingRoute({ dbFile, intent }) {
  const change = prepare(intent);
  const { operationId, fingerprint, source, target, normalized } = change;
  const db = printDatabase(dbFile, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS printing_route_receipts (
        operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, recorded_at TEXT NOT NULL,
        source_supply_id TEXT NOT NULL, source_row_id TEXT NOT NULL, source_payload TEXT NOT NULL,
        target_supply_id TEXT NOT NULL, target_row_id TEXT NOT NULL
      )`);
      const prior = db.prepare('SELECT fingerprint,target_row_id FROM printing_route_receipts WHERE operation_id=?').get(operationId);
      if (prior) {
        db.exec('COMMIT');
        return prior.fingerprint === fingerprint
          ? { operationId, status:'already-applied', targetRowId:prior.target_row_id }
          : { operationId, status:'operation-conflict' };
      }
      const checked = checkQueue(db,change);
      if (checked.status !== 'ready') {
        db.exec('COMMIT');
        return { operationId, status:checked.status };
      }
      db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
        VALUES(?,?,(SELECT ifnull(max(sort_order),-1)+1 FROM printing_positions WHERE supply_id=?),?,?,?,?,?)`)
        .run(target.supplyId,normalized.id,target.supplyId,JSON.stringify(normalized),normalized.plan,
          normalized.printed,normalized.cut,availableToCut(normalized,target.department));
      const removed = db.prepare(`DELETE FROM printing_positions
        WHERE supply_id=? AND row_id=? AND revision=? AND payload=?`)
        .run(source.supplyId,source.rowId,source.expectedRevision,checked.old.payload);
      if (removed.changes !== 1) throw new Error('Исходное задание изменилось во время переноса.');
      db.prepare(`INSERT INTO printing_route_receipts VALUES(?,?,?,?,?,?,?,?)`)
        .run(operationId,fingerprint,new Date().toISOString(),source.supplyId,source.rowId,JSON.stringify(checked.old),
          target.supplyId,normalized.id);
      db.exec('COMMIT');
      return { operationId, status:'applied', targetRowId:normalized.id };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
