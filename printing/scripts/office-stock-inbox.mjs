import { createHash } from 'node:crypto';
import { availableToCut, normalizedRow, printDatabase } from './office-print-inbox.mjs';

const destinations = { warehouse: 'Запасы склад', urgent: 'Срочные 2 этаж' };
const validUid = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 240;
const key = value => value.trim().normalize('NFC').toUpperCase();

function stockRows(supply, rows, archivedUids) {
  if (!Array.isArray(rows) || rows.length !== supply.count || !Array.isArray(archivedUids) ||
      archivedUids.some(uid => !validUid(uid)) || new Set(archivedUids).size !== archivedUids.length) {
    throw new Error('Состав запасов подтверждён не полностью.');
  }
  const archived = new Set(archivedUids);
  const active = new Map();
  for (const row of rows) {
    const uid = row?.rawUid;
    if (!validUid(uid) || archived.has(uid) || active.has(uid)) {
      throw new Error('Идентификаторы строк запасов требуют сверки.');
    }
    active.set(uid, normalizedRow({ ...row, id: uid }, supply, supply.department));
  }
  return { active, archived };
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

export function pendingStockLists({ dbFile, supplies, sourceRevision }) {
  const db = printDatabase(dbFile, true);
  try {
    const query = db.prepare("SELECT stock_source_revision FROM printing_supplies WHERE kind='stock' AND id=?");
    return supplies.filter(supply => (query.get(supply.id)?.stock_source_revision ?? 0) < sourceRevision);
  } finally {
    db.close();
  }
}

export function syncPrintingStock({ dbFile, supply, rows, archivedUids, department, sourceRevision }) {
  if (!['box', 'roll'].includes(department) || supply?.department !== department || supply.kind !== 'stock' ||
      destinations[supply.destination] !== supply.name || !/^[\w-]{20,100}:\d{1,16}$/.test(supply.id) ||
      supply.market !== 'OZON' || !Number.isSafeInteger(sourceRevision) || sourceRevision <= 0) {
    throw new Error('Источник списка запасов не подтверждён.');
  }
  const { active, archived } = stockRows(supply, rows, archivedUids);
  const db = printDatabase(dbFile, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const group = db.prepare('SELECT * FROM printing_supplies WHERE id = ?').get(supply.id);
      if (group && (group.department !== department || group.name !== supply.name ||
          (group.kind === 'stock' && group.stock_destination !== supply.destination))) {
        throw new Error('Назначение списка запасов изменилось.');
      }
      if (group?.stock_source_revision >= sourceRevision) {
        db.exec('COMMIT');
        return { changed: 0 };
      }
      const other = db.prepare(`SELECT id FROM printing_supplies
        WHERE department = ? AND name = ? AND id <> ?`).get(department, supply.name, supply.id);
      if (other) throw new Error('Для списка запасов найден второй источник. Нужна сверка.');
      const status = active.size || !archived.size ? 'open' : 'completed';
      if (group) {
        db.prepare(`UPDATE printing_supplies SET kind='stock', stock_destination=?, stock_source_revision=?, status=?
          WHERE id=?`).run(supply.destination, sourceRevision, status, supply.id);
      } else {
        db.prepare(`INSERT INTO printing_supplies(id,name,department,status,sort_order,market,kind,stock_destination,stock_source_revision)
          VALUES (?,?,?,?,0,?,'stock',?,?)`)
          .run(supply.id, supply.name, department, status, supply.market, supply.destination, sourceRevision);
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
      for (const [uid, incoming] of active) {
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
        if (previous.row.plan === incoming.plan) continue;
        const row = applyPlan(previous.row, incoming.plan, department);
        update.run(JSON.stringify(row), row.plan, availableToCut(row, department), supply.id, previous.row_id);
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
