import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { appendCurrentAssemblySupply, importCurrentPrintingSupply, parseCurrentSupplySeed, readConfirmedCurrentPrintingMove } from "../runtime/current-supply.mjs";
import { stageFeed } from "../runtime/staff-runtime.mjs";

const shipmentId = "RITM-SUPPLY-35ab4247-de2c-420d-8a0c-cd8ddd5cae12";
const capturedAt = 1796042364614;
const title = "OZON Тестовый город 2й магазин";
const id = "fixture-printing-source:42";
const row = { id: "42::stock-fixture-row:5", row: 5, rawUid: "stock-fixture-row", article: "AB0001.A0001", plan: 20, printed: 4, cut: 1 };

function payload() {
  return {
    capturedAt,
    assembly: {
      shipmentId, title, market: "OZON", locked: false,
      positions: [{ positionId: shipmentId + "|box:42|uid:stock-fixture-row", sku: row.article,
        quantity: row.plan, sourceId: "box-printing", sheetId: 42, row: 5, rawUid: row.rawUid }],
    },
    printing: [{ supply: { id, shipmentId, name: title, department: "box", status: "open", market: "OZON", count: 1 },
      rows: [{ ...row }] }],
  };
}

const parse = value => parseCurrentSupplySeed(JSON.stringify(value), capturedAt);

test("checks that the three app sources refer to the same confirmed row and preserves original facts", () => {
  assert.deepEqual(parse(payload()), payload());
  for (const mutate of [
    source => { source.printing[0].rows[0].rawUid = "wrong-uid"; },
    source => { source.printing[0].rows[0].plan++; },
    source => { source.printing[0].rows[0].row++; },
    source => { source.printing[0].supply.department = "roll"; },
    source => { source.printing[0].supply.id = "fixture-printing-source:456"; },
    source => { source.assembly.positions.push({ ...source.assembly.positions[0] }); },
    source => { source.capturedAt += 60_001; },
  ]) {
    const source = payload();
    mutate(source);
    assert.throws(() => parse(source), /не подтверждён/);
  }
});

test("adds the shipment to Assembly exactly once, retaining known active and retired identities", () => {
  const old = { shipmentId: "RITM-OLD-ROW" };
  const feed = { activeShipmentIds: [old.shipmentId], supplies: [old], issues: [] };
  const seed = parse(payload());
  const next = appendCurrentAssemblySupply(feed, seed, []);
  assert.deepEqual(next.supplies, [old, seed.assembly]);
  assert.deepEqual(next.activeShipmentIds, [old.shipmentId, shipmentId]);
  assert.equal(appendCurrentAssemblySupply(next, seed, []), next);
  assert.equal(appendCurrentAssemblySupply(feed, seed, [shipmentId]), feed);
});

test("a confirmed archive suppresses exactly its shipment IDs and never re-adds them from the local feed", () => {
  const archivedLegacy = "RITM-ROLL-1794";
  const untouchedLegacy = "RITM-BOX-2357";
  const fresh = "RITM-SUPPLY-64158ddd-f9f1-49da-bd96-3391720a024a";
  const make = id => ({shipmentId:id,createdAt:new Date(capturedAt).toISOString()});
  const feed = { activeShipmentIds:[shipmentId,fresh], supplies:[make(shipmentId),make(fresh)],
    issues:[{shipmentId},{shipmentId:fresh}] };
  const older = [archivedLegacy,untouchedLegacy,shipmentId];
  const retired = new Set([shipmentId,archivedLegacy]);
  const next = stageFeed(feed,older,capturedAt,retired);
  assert.deepEqual(next.activeShipmentIds,[untouchedLegacy,fresh].sort());
  assert.deepEqual(next.supplies,[make(fresh)]);
  assert.deepEqual(next.issues,[{shipmentId:fresh}]);
  assert.deepEqual(stageFeed(feed,next.activeShipmentIds,capturedAt,retired),next);
  assert.deepEqual(stageFeed(feed,older,capturedAt).activeShipmentIds,[...older,fresh].sort());
});

test("the local Assembly feed retires only explicitly removed shipments and keeps the seed from restoring them", () => {
  const retiredLegacy = "RITM-ROLL-1794";
  const unlistedLegacy = "RITM-BOX-2357";
  const unlistedLocal = "RITM-SUPPLY-21a73ab1-f639-41ff-a59d-4c655b1e3055";
  const fresh = "RITM-SUPPLY-64158ddd-f9f1-49da-bd96-3391720a024a";
  const supply = { shipmentId: fresh, createdAt: new Date(capturedAt).toISOString() };
  const feed = { activeShipmentIds: [fresh], supplies: [supply], issues: [], retiredShipmentIds: [shipmentId] };
  const active = [shipmentId, retiredLegacy, unlistedLegacy, unlistedLocal];
  const retired = new Set([retiredLegacy]);
  const options = { currentSupply: parse(payload()) };
  const next = stageFeed(feed, active, capturedAt, retired, options);
  assert.deepEqual(next.activeShipmentIds, [unlistedLegacy, unlistedLocal, fresh].sort());
  assert.deepEqual(next.supplies, [supply]);
  assert.deepEqual(stageFeed(feed, next.activeShipmentIds, capturedAt, retired, options), next);

  const absentWithoutConfirmation = stageFeed({ ...feed, retiredShipmentIds: undefined }, active,
    capturedAt, retired, { ...options, knownShipmentIds: [shipmentId] });
  assert.deepEqual(absentWithoutConfirmation.activeShipmentIds,
    [shipmentId, unlistedLegacy, unlistedLocal, fresh].sort());
});

test("malformed or contradictory retirement data cannot deactivate Assembly shipments", () => {
  const feed = { activeShipmentIds: [shipmentId], supplies: [], issues: [] };
  const other = "RITM-SUPPLY-64158ddd-f9f1-49da-bd96-3391720a024a";
  for (const retiredShipmentIds of [null, shipmentId, [42], ["RITM-BOX-a"], ["RITM-ROLL-"], [shipmentId],
    [other, other]]) {
    assert.throws(() => stageFeed({ ...feed, retiredShipmentIds }, [shipmentId], capturedAt), /архива Сборки/);
  }
});

test("imported box and roll sheet retirements remove exactly their identities across repeated merges", () => {
  const removed = ["RITM-ROLL-1794", "RITM-BOX-2357"];
  const kept = "RITM-ROLL-2357";
  const feed = { activeShipmentIds:[], supplies:[], issues:[], retiredShipmentIds:removed };
  const before = [...removed, kept];
  const next = stageFeed(feed, before, capturedAt);
  assert.deepEqual(next.activeShipmentIds, [kept]);
  assert.deepEqual(next.retiredShipmentIds, removed);
  assert.deepEqual(stageFeed(feed, next.activeShipmentIds, capturedAt), next);
  assert.throws(() => stageFeed({...feed, activeShipmentIds:[removed[1]]}, before, capturedAt), /архива Сборки/);
});

test("Printing import retries retain live progress and fail closed on an identity conflict", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "ritm-current-supply-"));
  const dbFile = path.join(dir, "printing.sqlite");
  const db = new DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE printing_supplies(id TEXT PRIMARY KEY, name TEXT, department TEXT);
    CREATE TABLE printing_positions(supply_id TEXT, row_id TEXT, payload TEXT, plan INTEGER, printed INTEGER);
    INSERT INTO printing_supplies VALUES ('another-source:43', 'WB Старый город', 'box');
  `);
  const seed = parse(payload());
  const write = ({ supply, rows, department }) => {
    db.prepare("INSERT INTO printing_supplies VALUES (?,?,?)").run(supply.id, supply.name, department);
    const [position] = rows;
    db.prepare("INSERT INTO printing_positions VALUES (?,?,?,?,?)")
      .run(supply.id, position.id, JSON.stringify(position), position.plan, position.printed);
    return { inserted: true, positions: rows.length, withoutArea: [] };
  };
  assert.deepEqual(importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: write }),
    [{ department: "box", inserted: true, positions: 1, withoutArea: [] }]);
  db.prepare("UPDATE printing_positions SET printed = 16 WHERE supply_id = ?").run(id);
  assert.deepEqual(importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail }), []);
  assert.equal(db.prepare("SELECT printed FROM printing_positions WHERE supply_id = ?").get(id).printed, 16);

  db.prepare("UPDATE printing_positions SET plan = 21 WHERE supply_id = ?").run(id);
  assert.deepEqual(importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail }), []);
  assert.deepEqual({ ...db.prepare("SELECT plan, printed FROM printing_positions WHERE supply_id = ?").get(id) },
    { plan: 21, printed: 16 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM printing_supplies").get().n, 2);
  db.prepare("INSERT INTO printing_supplies VALUES (?,?,?)").run("duplicate-fixture-source:77", title.toLocaleLowerCase("ru"), "box");
  assert.throws(() => importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail }), /под другим ID/);
});

test("startup recognizes only exact confirmed Printing moves inside the seeded shipment", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "ritm-current-supply-route-"));
  const dbFile = path.join(dir, "printing.sqlite");
  const db = new DatabaseSync(dbFile);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE printing_supplies(id TEXT PRIMARY KEY, name TEXT, department TEXT, kind TEXT, market TEXT);
    CREATE TABLE printing_positions(supply_id TEXT, row_id TEXT, payload TEXT, plan INTEGER, printed INTEGER,
      stock_archived INTEGER DEFAULT 0, revision INTEGER DEFAULT 0, PRIMARY KEY(supply_id,row_id));
    CREATE TABLE printing_route_receipts(operation_id TEXT PRIMARY KEY, fingerprint TEXT, recorded_at TEXT, source_supply_id TEXT,
      source_row_id TEXT, source_payload TEXT, target_supply_id TEXT, target_row_id TEXT);
    CREATE TABLE printing_route_cancellations(operation_id TEXT PRIMARY KEY);
  `);
  const sourceId = "fixture-printing-roll-source:43";
  const source = {
    id: "43::stock-source-move-row:9", rawUid: "stock-source-move-row", row: 9,
    article: "AB0001.A0002", plan: 18, machine: "2-GO", extension: "CBI",
  };
  const draft = payload();
  draft.assembly.positions.push({
    positionId: shipmentId + "|uid:" + source.rawUid + "|" + source.article,
    sku: source.article, quantity: source.plan, sourceId: "roll-printing", sheetId: 43, row: source.row, rawUid: source.rawUid,
  });
  draft.printing.push({
    supply: { ...draft.printing[0].supply, id: sourceId, department: "roll" }, rows: [source],
  });
  const seed = parse(draft);
  const operationId = "7f5675ff-3cb4-4a43-813e-084a2d704db3";
  const recordedAt = "2026-12-07T10:27:32.895Z";
  const targetUid = `ritm-${operationId}-1`;
  const target = {
    id: `42::${targetUid}:12`, rawUid: targetUid, article: source.article,
    plan: source.plan, machine: "XEROX", extension: "X",
  };
  const original = {
    row_id: source.id, payload: JSON.stringify(source), plan: source.plan,
    printed: 0, cut: 0, revision: 0, stock_archived: 0,
  };
  const addPosition = (supplyId, position, archived = 0) => {
    db.prepare("INSERT INTO printing_positions(supply_id,row_id,payload,plan,printed,stock_archived) VALUES (?,?,?,?,?,?)")
      .run(supplyId, position.id, JSON.stringify(position), position.plan, 0, archived);
  };
  const addReceipt = ({ op = operationId, from = original, toPart = id, toRow = target.id } = {}) => {
    db.prepare("INSERT INTO printing_route_receipts VALUES (?,?,?,?,?,?,?,?)")
      .run(op, "a".repeat(64), recordedAt, sourceId, source.id, JSON.stringify(from), toPart, toRow);
  };
  const verify = () => importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail });
  const reset = () => {
    db.exec("DELETE FROM printing_route_receipts; DELETE FROM printing_route_cancellations; DELETE FROM printing_positions; DELETE FROM printing_supplies;");
    const insert = db.prepare("INSERT INTO printing_supplies VALUES (?,?,?,'supply','OZON')");
    insert.run(id, title, "box");
    insert.run(sourceId, title, "roll");
    addPosition(id, row);
    addPosition(id, target);
    addReceipt();
  };

  reset();
  assert.deepEqual(verify(), []);
  assert.deepEqual(readConfirmedCurrentPrintingMove({ dbFile, seed, operationId }), {
    operationId, recordedAt,
    source: { supplyId: sourceId, rowId: source.id, rawUid: source.rawUid, article: source.article, plan: source.plan },
    target: { department: "box", supplyId: id, rowId: target.id, row: { ...target, row: 12 } },
  });
  assert.equal(readConfirmedCurrentPrintingMove({ dbFile, seed, operationId: shipmentId.slice(12) }), null);
  db.prepare("UPDATE printing_positions SET printed = 6, revision = 2 WHERE row_id=?").run(target.id);
  assert.deepEqual(verify(), []);
  assert.equal(db.prepare("SELECT printed FROM printing_positions WHERE row_id=?").get(target.id).printed, 6);

  addPosition(sourceId, source, 1);
  assert.deepEqual(verify(), []);
  db.prepare("UPDATE printing_positions SET stock_archived=1 WHERE row_id=?").run(row.id);
  assert.deepEqual(verify(), []);
  assert.equal(db.prepare("SELECT stock_archived FROM printing_positions WHERE row_id=?").get(row.id).stock_archived, 1);
  assert.throws(() => readConfirmedCurrentPrintingMove({ dbFile, seed, operationId }), /отличается от среза/);

  for (const corrupt of [
    () => db.exec("DELETE FROM printing_route_receipts"),
    () => db.exec("UPDATE printing_route_receipts SET recorded_at='wrong-date'"),
    () => db.prepare("INSERT INTO printing_route_cancellations VALUES (?)").run(operationId),
    () => addReceipt({ op: "6f5675ff-3cb4-4a43-813e-084a2d704db3" }),
    () => db.prepare("UPDATE printing_route_receipts SET source_payload=?").run(JSON.stringify({ ...original, plan: 19 })),
    () => db.prepare("UPDATE printing_route_receipts SET target_supply_id=?").run("unrelated-fixture-supply:44"),
    () => db.prepare("UPDATE printing_positions SET plan=19 WHERE row_id=?").run(target.id),
    () => db.prepare("UPDATE printing_positions SET payload=? WHERE row_id=?").run(JSON.stringify({ ...target, rawUid: "foreign" }), target.id),
    () => db.prepare("DELETE FROM printing_positions WHERE row_id=?").run(target.id),
    () => db.prepare("DELETE FROM printing_supplies WHERE id=?").run(sourceId),
    () => addPosition(id, { ...target, id: "42::unrelated:13" }),
  ]) {
    reset();
    corrupt();
    assert.deepEqual(verify(), []);
    assert.throws(() => readConfirmedCurrentPrintingMove({ dbFile, seed, operationId }), /отличается от среза/);
  }
});
