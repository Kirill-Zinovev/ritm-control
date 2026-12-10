import { createHash } from 'node:crypto';
import { availableToCut, normalizedRow, printDatabase } from './office-print-inbox.mjs';

const destinations = { warehouse: 'Запасы склад', urgent: 'Срочные 2 этаж' };
const supplyIdPattern = /^[\w-]{20,100}:\d{1,16}$/;
const batchIdPattern = /^ritm-stock-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:([12])$/i;
const validUid = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 240;
const key = value => value.trim().normalize('NFC').toUpperCase();
const positive = value => Number.isFinite(value) && value > 0;

function stockListNumber(supply, department, stockMode) {
  const invalid = () => new Error('Источник списка запасов не подтверждён.');
  if (!['box', 'roll'].includes(department) || supply?.department !== department || supply.kind !== 'stock' ||
      typeof supply.id !== 'string' || !supplyIdPattern.test(supply.id) || supply.market !== 'OZON' ||
      !Object.hasOwn(destinations, supply.destination) || typeof supply.name !== 'string') throw invalid();
  const title = destinations[supply.destination];
  if (!supply.id.toLowerCase().startsWith('ritm-stock-') && supply.name === title) return 0;
  const section = batchIdPattern.exec(supply.id)?.[1];
  const prefix = title + ' · Заявка №';
  const number = supply.name.startsWith(prefix) ? supply.name.slice(prefix.length) : '';
  if (stockMode !== 'local' || section !== (department === 'roll' ? '1' : '2') ||
      !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) throw invalid();
  return Number(number);
}

function creationDate(supply, batchNumber) {
  const value = supply.createdAt;
  if (value == null) return null;
  if (!batchNumber || typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error('Дата создания заявки на запасы не подтверждена.');
  }
  return value;
}

export function validateStockLists(supplies, department, stockMode, sourceRevision) {
  const invalid = () => new Error('Главный РИТМ не подтвердил списки запасов.');
  if (!Array.isArray(supplies) || (stockMode !== 'local' && supplies.length !== 2)) throw invalid();
  const ids = new Set(), names = new Set(), legacy = new Set();
  for (const supply of supplies) {
    const number = stockListNumber(supply, department, stockMode);
    creationDate(supply, number);
    if (ids.has(supply.id) || names.has(supply.name)) throw invalid();
    if (stockMode === 'local' && (number || supply.stockRevision !== undefined) &&
      (!Number.isSafeInteger(supply.stockRevision) || supply.stockRevision < 1_000_000_000_000 ||
        supply.stockRevision > sourceRevision || supply.stockRevision >= 10_000_000_000_000)) throw invalid();
    ids.add(supply.id);
    names.add(supply.name);
    if (!number) legacy.add(supply.destination);
  }
  if (legacy.size !== Object.keys(destinations).length) throw invalid();
}

function requireSameDate(saved, received) {
  if (saved != null && received != null && saved !== received) {
    throw new Error('Дата создания заявки на запасы изменилась.');
  }
}

export function syncStockCreationDates({ dbFile, supplies, department, stockMode }) {
  const dated = supplies.flatMap(supply => supply.createdAt == null ? [] : [{
    supply, date: creationDate(supply, stockListNumber(supply, department, stockMode)),
  }]);
  if (!dated.length) return;
  const db = printDatabase(dbFile, false);
  try {
    const read = db.prepare(`SELECT stock_created_at FROM printing_supplies
      WHERE id=? AND kind='stock' AND department=? AND stock_destination=? AND name=? AND retired=0`);
    const args = supply => [supply.id, department, supply.destination, supply.name];
    const missing = dated.filter(({ supply, date }) => {
      const group = read.get(...args(supply));
      requireSameDate(group?.stock_created_at, date);
      return group && group.stock_created_at == null;
    });
    if (!missing.length) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare(`UPDATE printing_supplies SET stock_created_at=?
        WHERE id=? AND kind='stock' AND department=? AND stock_destination=? AND name=? AND retired=0
          AND stock_created_at IS NULL`);
      for (const {supply, date} of missing) {
        requireSameDate(read.get(...args(supply))?.stock_created_at, date);
        update.run(date, ...args(supply));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

function stockRows(supply, rows, archivedUids, stockMode) {
  if (!Array.isArray(rows) || rows.length !== supply.count || !Array.isArray(archivedUids) ||
      archivedUids.some(uid => !validUid(uid)) || new Set(archivedUids).size !== archivedUids.length) {
    throw new Error('Состав запасов подтверждён не полностью.');
  }
  const archived = new Set(archivedUids);
  const active = new Map();
  const localRoll = stockMode === 'local' && supply.department === 'roll';
  for (const row of rows) {
    const uid = row?.rawUid;
    if (!validUid(uid) || archived.has(uid) || active.has(uid)) {
      throw new Error('Идентификаторы строк запасов требуют сверки.');
    }
    active.set(uid, {
      row: normalizedRow({ ...row, id: uid }, supply, supply.department),
      confirmedArea: localRoll && positive(row.areaPerPiece) ? row.areaPerPiece : null,
    });
  }
  return { active, archived };
}

function missingRollArea(previous, incoming, confirmedArea) {
  if (confirmedArea == null || positive(previous.areaPerPiece) ||
      incoming.sheetsInProduct == null || previous.sheetsInProduct !== incoming.sheetsInProduct ||
      !incoming.machine || typeof previous.machine !== 'string' || key(previous.machine) !== key(incoming.machine)) return null;
  return confirmedArea;
}

function applyPlan(previous, plan, department) {
  const assigned = (previous.rolls ?? []).reduce((sum, roll) => sum + roll.quantity, 0);
  if (plan < previous.plan && plan < Math.max(previous.printed ?? 0, previous.cut ?? 0, previous.taken ?? 0, assigned)) {
    throw new Error('Новый план запасов меньше зарегистрированной работы.');
  }
  const row = { ...previous, plan };
  if (department === 'box') {
    row.fingerprint = createHash('sha256').update(JSON.stringify([
      row.id, row.article, row.machine, plan, row.sheetsInProduct, row.multiplicity, row.areaPerPiece,
    ])).digest('hex');
  }
  return row;
}

export function pendingStockLists({ dbFile, supplies, sourceRevision, stockMode }) {
  const db = printDatabase(dbFile, true);
  try {
    const query = db.prepare("SELECT stock_source_revision FROM printing_supplies WHERE kind='stock' AND id=?");
    return supplies.filter(supply => (query.get(supply.id)?.stock_source_revision ?? 0) <
      ((stockMode === 'local' ? supply.stockRevision : undefined) ?? sourceRevision));
  } finally {
    db.close();
  }
}

export function syncPrintingStock({ dbFile, supply, rows, archivedUids, department, sourceRevision, stockMode }) {
  const batchNumber = stockListNumber(supply, department, stockMode);
  const date = creationDate(supply, batchNumber);
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision <= 0) {
    throw new Error('Источник списка запасов не подтверждён.');
  }
  const { active, archived } = stockRows(supply, rows, archivedUids, stockMode);
  const db = printDatabase(dbFile, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const group = db.prepare('SELECT * FROM printing_supplies WHERE id = ?').get(supply.id);
      if (group && (group.department !== department || group.name !== supply.name ||
          (group.kind === 'stock' && group.stock_destination !== supply.destination))) {
        throw new Error('Назначение списка запасов изменилось.');
      }
      requireSameDate(group?.stock_created_at, date);
      if (group?.stock_source_revision >= sourceRevision) {
        if (date != null && group.stock_created_at == null) {
          db.prepare('UPDATE printing_supplies SET stock_created_at=? WHERE id=?').run(date, supply.id);
        }
        db.exec('COMMIT');
        return { changed: 0 };
      }
      const other = db.prepare(`SELECT id FROM printing_supplies
        WHERE department = ? AND name = ? AND id <> ?`).get(department, supply.name, supply.id);
      if (other) throw new Error('Для списка запасов найден второй источник. Нужна сверка.');
      const status = active.size || !archived.size ? 'open' : 'completed';
      if (group) {
        db.prepare(`UPDATE printing_supplies SET kind='stock', stock_destination=?, stock_source_revision=?, status=?,
          stock_created_at=coalesce(stock_created_at,?) WHERE id=?`).run(supply.destination, sourceRevision, status, date, supply.id);
      } else {
        db.prepare(`INSERT INTO printing_supplies(id,name,department,status,sort_order,market,kind,stock_destination,stock_source_revision,stock_created_at)
          VALUES (?,?,?,?,?,?,'stock',?,?,?)`)
          .run(supply.id, supply.name, department, status, -batchNumber, supply.market, supply.destination, sourceRevision, date);
      }
      const saved = db.prepare('SELECT row_id, sort_order, payload, stock_archived FROM printing_positions WHERE supply_id=?').all(supply.id);
      const byUid = new Map();
      for (const position of saved) {
        const row = JSON.parse(position.payload);
        const uid = row.rawUid || row.id;
        if (!validUid(uid) || byUid.has(uid)) throw new Error('Существующие позиции запасов требуют сверки.');
        byUid.set(uid, { ...position, row });
      }
      let nextOrder = saved.reduce((max, position) => Math.max(max, position.sort_order), -1) + 1;
      let changed = 0;
      const insert = db.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
        VALUES (?,?,?,?,?,?,?,?)`);
      const update = db.prepare(`UPDATE printing_positions SET payload=?,plan=?,cut_available=?,
        revision=revision+1,stock_archived=0 WHERE supply_id=? AND row_id=?`);
      const updatePayload = db.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1
        WHERE supply_id=? AND row_id=?`);
      for (const [uid, { row: incoming, confirmedArea }] of active) {
        const previous = byUid.get(uid);
        if (!previous) {
          insert.run(supply.id, incoming.id, nextOrder++, JSON.stringify(incoming), incoming.plan,
            incoming.printed, incoming.cut, availableToCut(incoming, department));
          changed++;
          continue;
        }
        if (key(previous.row.article) !== key(incoming.article) || previous.stock_archived) {
          throw new Error('Артикул или состояние существующего задания запасов требует сверки.');
        }
        const area = missingRollArea(previous.row, incoming, confirmedArea);
        const urgentChanged = incoming.urgent !== undefined && incoming.urgent !== previous.row.urgent;
        const corrections = {
          ...(area != null && { areaPerPiece: area }),
          ...(urgentChanged && { urgent: incoming.urgent }),
        };
        if (previous.row.plan === incoming.plan) {
          if (area == null && !urgentChanged) continue;
          updatePayload.run(JSON.stringify({ ...previous.row, ...corrections }), supply.id, previous.row_id);
        } else {
          const row = { ...applyPlan(previous.row, incoming.plan, department), ...corrections };
          update.run(JSON.stringify(row), row.plan, availableToCut(row, department), supply.id, previous.row_id);
        }
        changed++;
      }
      for (const [uid, previous] of byUid) {
        if (previous.stock_archived || active.has(uid)) continue;
        if (!archived.has(uid)) throw new Error('РИТМ не подтвердил состояние ранее переданного задания запасов.');
        db.prepare(`UPDATE printing_positions SET stock_archived=1,revision=revision+1
          WHERE supply_id=? AND row_id=?`).run(supply.id, previous.row_id);
        changed++;
      }
      db.exec('COMMIT');
      return { changed };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
