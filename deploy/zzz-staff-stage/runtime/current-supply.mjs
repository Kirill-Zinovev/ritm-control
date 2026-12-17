import { DatabaseSync } from "node:sqlite";

const shipmentIdPattern = /^RITM-SUPPLY-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const routeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const printingIdPattern = /^[\w-]{20,100}:\d{1,16}$/;
const departments = ["roll", "box"];
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const identifier = (value, max) => typeof value === "string" && value.length > 0 &&
  value.length <= max && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
const positionKey = position => `${position.sheetId}:${position.row}`;
const titleKey = value => value.trim().normalize("NFC").toLocaleLowerCase("ru-RU");

function requireValid(condition, message = "Состав импортируемой поставки не подтверждён.") {
  if (!condition) throw new Error(message);
}

export function parseCurrentSupplySeed(raw, now = Date.now()) {
  if (raw === undefined) return undefined;
  requireValid(typeof raw === "string" && Buffer.byteLength(raw, "utf8") <= 2_000_000);
  const { capturedAt, assembly, printing } = JSON.parse(raw) ?? {};
  requireValid(Number.isSafeInteger(capturedAt) && capturedAt > 0 && capturedAt <= now + 60_000);
  requireValid(shipmentIdPattern.test(assembly?.shipmentId || "") && identifier(assembly.title, 300) &&
    ["OZON", "WB"].includes(assembly.market) && typeof assembly.locked === "boolean" &&
    Array.isArray(assembly.positions) && assembly.positions.length > 0 && assembly.positions.length <= 2000 &&
    Array.isArray(printing) && printing.length > 0 && printing.length <= departments.length);

  const positionIds = new Set();
  const assemblyByDepartment = new Map(departments.map(department => [department, new Map()]));
  for (const position of assembly.positions) {
    const group = assemblyByDepartment.get(position?.sourceId?.replace(/-printing$/, ""));
    requireValid(group && position.sourceId.endsWith("-printing") && identifier(position.positionId, 500) &&
      identifier(position.sku, 160) && identifier(position.rawUid, 240) && positiveInteger(position.sheetId) &&
      Number.isSafeInteger(position.row) && position.row >= 5 && positiveInteger(position.quantity));
    const key = positionKey(position);
    requireValid(!positionIds.has(position.positionId) && !group.has(key));
    positionIds.add(position.positionId);
    group.set(key, position);
  }

  for (const part of printing) {
    const { supply, rows } = part ?? {};
    const group = assemblyByDepartment.get(supply?.department);
    requireValid(group?.size > 0 && supply.shipmentId === assembly.shipmentId &&
      printingIdPattern.test(supply.id || "") && supply.name === assembly.title &&
      supply.status === "open" && supply.market === assembly.market &&
      Array.isArray(rows) && rows.length === group.size && supply.count === rows.length);
    const sheetId = Number(supply.id.split(":")[1]);
    const rowIds = new Set();
    const uids = new Set();
    for (const row of rows) {
      const key = positionKey({ sheetId, row: row?.row });
      const source = group.get(key);
      requireValid(source && row.row === source.row && identifier(row.id, 240) && !rowIds.has(row.id) &&
        row.rawUid === source.rawUid && !uids.has(row.rawUid) && row.article === source.sku && row.plan === source.quantity);
      rowIds.add(row.id);
      uids.add(row.rawUid);
      group.delete(key);
    }
  }
  requireValid([...assemblyByDepartment.values()].every(group => group.size === 0));
  return { capturedAt, assembly, printing };
}

export function appendCurrentAssemblySupply(feed, seed, knownStageShipmentIds) {
  if (!seed) return feed;
  const supply = seed.assembly;
  if (knownStageShipmentIds.includes(supply.shipmentId) ||
      feed.supplies.some(current => current.shipmentId === supply.shipmentId)) return feed;
  requireValid(feed.supplies.length < 1000 && feed.activeShipmentIds.length < 1000);
  return {
    ...feed, supplies: [...feed.supplies, supply],
    activeShipmentIds: [...new Set([...feed.activeShipmentIds, supply.shipmentId])].sort(),
  };
}

const compositionChanged = "Состав существующей поставки в Печати отличается от среза.";

class PrintingSeedConflict extends Error {}

function requireComposition(condition) {
  if (!condition) throw new PrintingSeedConflict(compositionChanged);
}

function matchesSeededPosition(position, row) {
  if (!position || position.row_id !== row.id || position.plan !== row.plan) return false;
  const saved = JSON.parse(position.payload);
  return saved.rawUid === row.rawUid && saved.article === row.article;
}

function routeReceipts(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (!table.get("printing_route_receipts")) return null;
  const read = db.prepare(`SELECT * FROM printing_route_receipts
    WHERE source_supply_id=? AND source_row_id=? LIMIT 2`);
  const cancelled = table.get("printing_route_cancellations") &&
    db.prepare("SELECT 1 FROM printing_route_cancellations WHERE operation_id=?");
  return {
    find(supplyId, rowId) {
      const receipts = read.all(supplyId, rowId);
      if (receipts.length !== 1) return null;
      const [receipt] = receipts;
      const recordedAt = Date.parse(receipt.recorded_at);
      return routeIdPattern.test(receipt.operation_id) && /^[a-f0-9]{64}$/i.test(receipt.fingerprint) &&
        Number.isFinite(recordedAt) && new Date(recordedAt).toISOString() === receipt.recorded_at &&
        !cancelled?.get(receipt.operation_id) ? receipt : null;
    },
    touches: db.prepare(`SELECT 1 FROM printing_route_receipts
      WHERE source_supply_id=? OR target_supply_id=? LIMIT 1`),
  };
}

function readMovedPosition(receipt, original, source, parts) {
  const target = receipt && parts.get(receipt.target_supply_id);
  if (!target?.current || source.supply.department === target.supply.department ||
      source.current.kind !== "supply" || target.current.kind !== "supply" ||
      source.current.market !== source.supply.market || target.current.market !== source.supply.market) return null;

  const archived = JSON.parse(receipt.source_payload);
  if (!matchesSeededPosition(archived, original) || archived.stock_archived !== 0) return null;
  const previous = JSON.parse(archived.payload);
  if (previous.id !== original.id || previous.plan !== original.plan) return null;

  // The Printing receipt stores the original plan and the target identity.
  // Check that plan at the target without requiring its production facts to stay at zero.
  const position = target.actual.get(receipt.target_row_id);
  if (!position || position.stock_archived !== 0 || position.plan !== original.plan ||
      target.seeded.has(position.row_id) || target.verified.has(position.row_id)) return null;

  const moved = JSON.parse(position.payload);
  const uid = `ritm-${receipt.operation_id}-1`;
  const sheet = target.supply.id.split(":")[1];
  const row = Number(position.row_id.slice(`${sheet}::${uid}:`.length));
  if (!Number.isSafeInteger(row) || row < 5 || position.row_id !== `${sheet}::${uid}:${row}` ||
      moved.id !== position.row_id || moved.rawUid !== uid ||
      moved.article !== original.article || moved.plan !== original.plan) return null;
  return {
    operationId: receipt.operation_id,
    recordedAt: receipt.recorded_at,
    source: { supplyId: source.supply.id, rowId: original.id, rawUid: original.rawUid, article: original.article, plan: original.plan },
    target: { department: target.supply.department, supplyId: target.supply.id, rowId: position.row_id, row: { ...moved, row } },
  };
}

function verifyCurrentPrintingSupply(dbFile, seed) {
  const pending = [];
  const moves = new Map();
  if (!seed) return { pending, moves };
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const groups = db.prepare("SELECT * FROM printing_supplies").all();
    const records = db.prepare("SELECT * FROM printing_positions WHERE supply_id = ?");
    const receipts = routeReceipts(db);
    const parts = new Map(seed.printing.map(({ supply, rows }) => {
      const current = groups.find(group => group.id === supply.id);
      const conflictingTitle = groups.some(group => group.id !== supply.id && group.department === supply.department &&
        titleKey(group.name) === titleKey(supply.name));
      requireValid(!conflictingTitle, "Поставка с таким названием уже есть в Печати под другим ID.");
      if (current) {
        requireValid(current.department === supply.department && current.name === supply.name,
          "ID импортируемой поставки уже занят в Печати.");
      } else {
        requireComposition(!receipts?.touches.get(supply.id, supply.id));
      }
      const positions = current ? records.all(supply.id) : [];
      const actual = new Map(positions.map(position => [position.row_id, position]));
      requireComposition(actual.size === positions.length);
      return [supply.id, { supply, rows, current, actual, seeded: new Set(rows.map(row => row.id)), verified: new Set() }];
    }));
    requireComposition(parts.size === seed.printing.length);

    for (const part of parts.values()) {
      const { supply, rows, current, actual, verified } = part;
      if (!current) {
        pending.push({ supply, rows });
        continue;
      }
      for (const row of rows) {
        const existing = actual.get(row.id);
        requireComposition(!existing || matchesSeededPosition(existing, row));
        if (existing) verified.add(row.id);
        if (existing && existing.stock_archived !== 1) continue;

        const receipt = receipts?.find(supply.id, row.id);
        const move = readMovedPosition(receipt, row, part, parts);
        requireComposition(move && !moves.has(move.operationId));
        parts.get(move.target.supplyId).verified.add(move.target.rowId);
        moves.set(move.operationId, move);
      }
    }
    for (const { actual, verified } of parts.values()) {
      requireComposition(actual.size === verified.size);
    }
    db.exec("COMMIT");
    return { pending, moves };
  } finally {
    db.close();
  }
}

export function readConfirmedCurrentPrintingMove({ dbFile, seed, operationId }) {
  requireComposition(routeIdPattern.test(operationId ?? ""));
  return verifyCurrentPrintingSupply(dbFile, seed).moves.get(operationId) ?? null;
}

export function importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply }) {
  let pending;
  try {
    ({ pending } = verifyCurrentPrintingSupply(dbFile, seed));
  } catch (error) {
    if (!(error instanceof PrintingSeedConflict)) throw error;
    // The startup snapshot is only a bootstrap source. A changed working
    // shipment must remain available, and no part of this snapshot is replayed.
    console.info("Начальный срез поставки пропущен. Печать использует сохранённый рабочий состав.");
    return [];
  }
  // The inbox is transactional per section. An interruption can be retried
  // without inserting rows twice or replacing locally recorded progress.
  return pending.map(({ supply, rows }) => ({
    department: supply.department,
    ...insertPrintingSupply({ dbFile, supply, rows, department: supply.department }),
  }));
}

const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const listingId = /^[\w-]{20,100}:([1-9]\d{0,15})$/u;
const articleKey = value => String(value ?? "").trim().normalize("NFC").toUpperCase().replace(/\(OZ\)$/iu, "").trim();

function requireConfirmed(condition) {
  if (!condition) throw new Error("Сборка не подтвердила состав для переноса позиции.");
}

function sheetFor(supplyId) {
  const sheet = Number(listingId.exec(supplyId)?.[1]);
  return positiveInt(sheet) ? sheet : null;
}

function afterRoute(supply, { shipmentId, externalId, intent, targetPositionId, store }) {
  const { source, target } = intent;
  const row = target.row;
  const targetSheet = sheetFor(target.supplyId);
  requireConfirmed(supply?.shipmentId === shipmentId && supply.title === intent.shipmentName &&
    supply.market === intent.market && typeof supply.locked === "boolean" && Array.isArray(supply.positions));
  const matches = supply.positions.filter(position => articleKey(position.sku) === articleKey(source.article));
  requireConfirmed(matches.length === 1);
  const [position] = matches;
  requireConfirmed(position.sku === source.article && position.quantity === source.plan &&
    (position.storeStatus !== "matched" || position.store === store));
  if (position.positionId === targetPositionId) {
    requireConfirmed(position.sourceId === "box-printing" && position.sheetId === targetSheet &&
      position.row === row.row && position.rawUid === row.rawUid &&
      position.storeStatus === "matched" && position.store === store);
    return supply;
  }
  requireConfirmed(position.positionId === externalId && position.sourceId === "roll-printing" &&
    position.sheetId === sheetFor(source.supplyId) && positiveInt(position.row) && typeof position.rawUid === "string" &&
    externalId === `${shipmentId}|uid:${position.rawUid}|${source.article}` &&
    source.rowId === `${position.sheetId}::${position.rawUid}:${position.row}`);
  requireConfirmed(!supply.positions.some(other => other !== position &&
    (other.positionId === targetPositionId || other.rawUid === row.rawUid ||
      (other.sourceId === "box-printing" && other.sheetId === targetSheet && other.row === row.row))));
  const moved = { ...position, positionId: targetPositionId, sourceId: "box-printing",
    rawUid: row.rawUid, sheetId: targetSheet, row: row.row, store, storeStatus: "matched" };
  return { ...supply, positions: supply.positions.map(other => other === position ? moved : other) };
}

// Use the latest Assembly source payload, not the bootstrap seed. The regular
// Assembly import preserves the history of the old external ID and retires it.
export function projectSupplementalAssemblyRoute(feed, {
  sourceSupply, sourceRevision, shipmentId, externalId, intent, receipt, appliedAt, store,
}, now = Date.now()) {
  if (!feed.activeShipmentIds.includes(shipmentId) || feed.retiredShipmentIds?.includes(shipmentId)) return feed;
  const { operationId, source, target } = intent ?? {};
  const row = target?.row;
  const sourceSheet = sheetFor(source?.supplyId);
  const targetSheet = sheetFor(target?.supplyId);
  const resolvedStore = store ?? row?.catalogStore;
  requireConfirmed(positiveInt(feed.sourceRevision) && Date.parse(feed.sourceAt) === feed.sourceRevision &&
    now - feed.sourceRevision < 300_000 && feed.sourceRevision <= now + 60_000 &&
    positiveInt(sourceRevision) && sourceRevision < now + 60_000 &&
    positiveInt(appliedAt) && appliedAt <= now + 60_000 &&
    /^RITM-SUPPLY-/u.test(shipmentId) && uuid.test(shipmentId.slice(12)) &&
    uuid.test(operationId ?? "") && receipt?.operationId === operationId &&
    ["applied", "already-applied"].includes(receipt.status) && row && receipt.targetRowId === row.id &&
    source?.department === "roll" && target?.department === "box" && sourceSheet && targetSheet &&
    source.supplyId !== target.supplyId && positiveInt(source.plan) && row.plan === source.plan &&
    typeof source.article === "string" && articleKey(source.article) && row.article === source.article &&
    typeof row.rawUid === "string" && row.rawUid && !/[|:\x00-\x1f\x7f]/u.test(row.rawUid) &&
    positiveInt(row.row) && row.id === `${targetSheet}::${row.rawUid}:${row.row}` &&
    typeof resolvedStore === "string" && /^[12]$/u.test(resolvedStore) &&
    (row.catalogStore === undefined || row.catalogStore === resolvedStore));

  const input = { shipmentId, externalId, intent, store: resolvedStore,
    targetPositionId: `${shipmentId}|box:${targetSheet}|uid:${row.rawUid}|${source.article}` };
  const storedProjection = afterRoute(sourceSupply, input);
  const supplied = feed.supplies.find(supply => supply.shipmentId === shipmentId);
  const projected = supplied ? afterRoute(supplied, input) : storedProjection;
  const changed = projected !== sourceSupply && JSON.stringify(projected) !== JSON.stringify(sourceSupply);
  requireConfirmed(supplied || !changed || feed.supplies.length < 1000);
  // Bump only for a changed shipment and keep the same floor on retry. Do
  // not replace a stale upstream feed with a seemingly current snapshot.
  const revision = Math.max(feed.sourceRevision, appliedAt, sourceRevision + Number(changed));
  if (!supplied && !changed && revision === feed.sourceRevision) return feed;
  const supplies = supplied ? feed.supplies.map(supply => supply === supplied ? projected : supply)
    : changed ? [...feed.supplies, projected] : feed.supplies;
  return { ...feed, supplies, sourceRevision: revision, sourceAt: new Date(revision).toISOString() };
}
