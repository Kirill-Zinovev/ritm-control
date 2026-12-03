import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { appendCurrentAssemblySupply, importCurrentPrintingSupply, parseCurrentSupplySeed } from "../runtime/current-supply.mjs";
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
  assert.throws(() => importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail }), /отличается от среза/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM printing_supplies").get().n, 2);
  db.prepare("INSERT INTO printing_supplies VALUES (?,?,?)").run("duplicate-fixture-source:77", title.toLocaleLowerCase("ru"), "box");
  assert.throws(() => importCurrentPrintingSupply({ dbFile, seed, insertPrintingSupply: assert.fail }), /под другим ID/);
});
