import { DatabaseSync } from "node:sqlite";

const shipmentIdPattern = /^RITM-SUPPLY-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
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

export function importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply }) {
  if (!seed) return [];
  const db = new DatabaseSync(dbFile, { readOnly: true });
  let pending;
  try {
    const groups = db.prepare("SELECT id, name, department FROM printing_supplies").all();
    const records = db.prepare("SELECT row_id, payload, plan FROM printing_positions WHERE supply_id = ?");
    pending = seed.printing.filter(({ supply, rows }) => {
      const current = groups.find(group => group.id === supply.id);
      const conflictingTitle = groups.some(group => group.id !== supply.id && group.department === supply.department &&
        titleKey(group.name) === titleKey(supply.name));
      requireValid(!conflictingTitle, "Поставка с таким названием уже есть в Печати под другим ID.");
      if (!current) return true;
      requireValid(current.department === supply.department && current.name === supply.name,
        "ID импортируемой поставки уже занят в Печати.");
      const actual = new Map(records.all(supply.id).map(row => [row.row_id, row]));
      requireValid(actual.size === rows.length && rows.every(row => {
        const existing = actual.get(row.id);
        if (!existing) return false;
        const parsed = JSON.parse(existing.payload);
        return parsed.rawUid === row.rawUid && parsed.article === row.article && existing.plan === row.plan;
      }), "Состав существующей поставки в Печати отличается от среза.");
      return false;
    });
  } finally {
    db.close();
  }
  // The inbox is transactional per section. An interruption can be retried
  // without inserting rows twice or replacing locally recorded progress.
  return pending.map(({ supply, rows }) => ({
    department: supply.department,
    ...insertPrintingSupply({ dbFile, supply, rows, department: supply.department }),
  }));
}
