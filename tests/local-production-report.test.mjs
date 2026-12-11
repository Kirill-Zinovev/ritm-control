import assert from "node:assert/strict";
import test from "node:test";
import { localAssemblyPackingLinksKey, localProductionBaseline, localProductionReport } from "../worker/cloud/localProductionReport.js";

const checkedAt = "2026-12-01T10:00:00.000Z";
const title = "OZON Москва";
const article = "TEST01.A0001";
const roll = { sourceId: "roll-printing", spreadsheetId: "archived-roll-workbook", sheetId: 607, name: title };
const box = { sourceId: "box-printing", spreadsheetId: "archived-box-workbook", sheetId: 608, name: title };
const neighbour = { ...box, spreadsheetId: "different-box-workbook" };
const shipmentId = "RITM-ROLL-607";
const retirement = { shipmentId, shipmentIds: [shipmentId, "RITM-BOX-608"], parts: [
  { department: "roll", documentId: roll.spreadsheetId, sheetId: roll.sheetId },
  { department: "box", documentId: box.spreadsheetId, sheetId: box.sheetId },
] };

const order = (sheet, rawUid, assemblyShipmentId) => ({
  ...sheet, sheetName: sheet.name, rawUid, assemblyShipmentId, row: 5, article, quantity: 18,
  printProgress: 18, cutProgress: 18, productionTabComplete: true,
});

const event = (sheet, id) => ({ ...sheet, id, article, quantity: 18, area: 3.5, date: "2026-12-01" });

test("Main retires exactly the imported shipment parts while retaining work and journals", async () => {
  const operations = new Map();
  const rollPrint = event(roll, "roll-print"), rollCut = event(roll, "roll-cut");
  const boxPrint = event(box, "box-print"), boxCut = event(box, "box-cut");
  const saved = {
    sheets: [roll, neighbour], supplies: [order(roll, "roll-line", shipmentId), order(neighbour, "other-line", "other-shipment")],
    events: [rollPrint], cutEvents: [rollCut],
    _assemblyStages: { checkedAt, packing: { events: [{
      eventId: "historical-pack", shipmentId, positionId: `${shipmentId}|uid:roll-line|${article}`,
      article, quantity: 18, createdAt: checkedAt,
    }] } },
  };
  const seed = { operationalUpdate: { archive: {
    sheets: [box], supplies: [order(box, "box-line", "RITM-BOX-608")],
    boxPrinting: { status: "available", events: [boxPrint], cutEvents: [boxCut] },
  } } };
  const bindings = { RITM_LOCAL_STOCK_SEED: JSON.stringify(seed) };
  const store = {
    now: () => Date.parse(checkedAt),
    localProductionScope: async () => ({ operations, meta: () => null }),
    readMeta: async () => null,
    snapshot: async key => {
      assert.equal(key, "printing");
      return { value: saved, at: Date.parse(checkedAt) };
    },
    db: { prepare: () => ({ first: async () => ({ count: 0, tail: null }), all: async () => ({ results: [] }) }) },
  };

  const before = await localProductionBaseline(bindings, store);
  assert.equal(before.historicalCount, 3);
  const beforeReport = await localProductionReport(bindings, store, before, { includeArea: false });
  assert.equal(beforeReport.packing.eventCount, 1);

  operations.set("local-production-retirement:retire-imported", { kind: "local-production-retirement", value: retirement });
  const after = await localProductionBaseline(bindings, store);
  assert.equal(after.historicalCount, 1);
  assert.deepEqual(after.value.sheets, [neighbour]);
  assert.deepEqual(after.value.supplies.map(item => item.rawUid), ["other-line"]);
  const afterReport = await localProductionReport(bindings, store, after, { includeArea: false });
  assert.deepEqual(afterReport.sheets, [neighbour]);
  assert.deepEqual(afterReport.supplies.map(item => item.rawUid), ["other-line"]);
  assert.deepEqual(afterReport.events, [rollPrint]);
  assert.deepEqual(afterReport.cutEvents, [rollCut]);
  assert.deepEqual(afterReport.boxPrinting.events, [boxPrint]);
  assert.deepEqual(afterReport.boxPrinting.cutEvents, [boxCut]);
  assert.deepEqual(afterReport.packing, beforeReport.packing);
  assert.deepEqual(saved.sheets, [roll, neighbour]);
});

test("parallel reports share immutable Assembly work and pick up a committed cancellation", async () => {
  const archived = { supplies: [order(roll, "roll-line", shipmentId)], _assemblyStages: { checkedAt } };
  const work = { kind: "work", id: "packing-1", eventId: "packing-1", shipmentId,
    positionId: `${shipmentId}|uid:roll-line|${article}`, sku: article, qty: 6,
    operation: "packing", createdAt: checkedAt };
  const ledger = [work];
  let eventReads = 0;
  const db = { prepare: sql => {
    if (sql.includes("AS tail")) return { first: async () => ({ count: ledger.length, tail: ledger.at(-1)?.id }) };
    assert.match(sql, /select payload from assembly_v2_work_events/);
    return { all: async () => {
      eventReads++;
      return { results: ledger.map(payload => ({ payload: JSON.stringify(payload) })) };
    } };
  } };
  const bindings = { DB: db };
  const store = { db, now: () => Date.parse(checkedAt) };
  const baseline = { value: archived, historicalCount: 1, hasAssemblyArchive: true, retiredHistory: [] };
  const read = () => localProductionReport(bindings, store, baseline, { includeArea: false });
  const [first, concurrent] = await Promise.all([read(), read()]);
  assert.equal(eventReads, 1);
  assert.equal(first.supplies[0].packed, 6);
  assert.deepEqual(concurrent, first);
  ledger.push({ kind: "cancel", id: "cancel-1", eventId: work.id });
  const corrected = await read();
  assert.equal(eventReads, 2);
  assert.equal(corrected.supplies[0].packed, 0);
  await read();
  assert.equal(eventReads, 2);
});

test("verified packing links count old Assembly identities once and preserve cancellations", async () => {
  const target = { ...order(box, "restored", shipmentId), shop: "Магазин 1" };
  const unrelated = { ...order(box, "second-shop", shipmentId), shop: "2" };
  const sourcePositionId = `${shipmentId}|uid:original|${article}`;
  const targetPositionId = `${shipmentId}|box:${box.sheetId}|uid:restored|${article}`;
  const link = { shipmentId, article, store: "1", sourcePositionId, targetPositionId };
  const work = { kind: "work", id: "legacy-pack", eventId: "legacy-pack", shipmentId,
    positionId: sourcePositionId, sku: article, qty: 7, operation: "packing", createdAt: checkedAt };
  const current = { ...work, id: "new-pack", eventId: "new-pack", qty: 5, positionId: targetPositionId };
  const value = { sheets: [box], supplies: [target, unrelated], _assemblyStages: { checkedAt, packing: { events: [{
    ...work, quantity: work.qty, article,
  }] } } };
  const ledger = [work, current];
  const db = { prepare: sql => sql.includes("AS tail")
    ? { first: async () => ({ count: ledger.length, tail: ledger.at(-1)?.id }) }
    : { all: async () => ({ results: ledger.map(payload => ({ payload: JSON.stringify(payload) })) }) } };
  const store = { db, now: () => Date.parse(checkedAt),
    localProductionScope: async () => ({ operations: new Map(), meta: () => null }),
    snapshot: async () => ({ value, at: Date.parse(checkedAt) }),
    readMeta: async key => {
      assert.equal(key, localAssemblyPackingLinksKey);
      return [link];
    },
  };
  const bindings = { DB: db };
  const baseline = await localProductionBaseline(bindings, store);
  const report = links => localProductionReport(bindings, store, { ...baseline, packingPositionLinks: links }, { includeArea: false });

  const before = await report([]);
  assert.equal(before.supplies[0].packed, null);
  assert.equal(before.supplies[0].packedConfirmed, 5);
  assert.equal(before.packing.invalidRecords, 1);

  const repaired = await report(baseline.packingPositionLinks);
  assert.deepEqual(repaired.supplies.map(item => item.packed), [12, 0]);
  assert.deepEqual(repaired.supplies[0].packingEventIds, ["legacy-pack", "new-pack"]);
  assert.equal(repaired.packing.invalidRecords, 0);

  for (const invalidLinks of [[{ ...link, store: "2" }], [link, { ...link, sourcePositionId: `${shipmentId}|uid:competing|${article}` }]]) {
    assert.equal((await report(invalidLinks)).supplies[0].packed, null);
  }

  ledger.push({ kind: "cancel", id: "cancel-legacy", eventId: work.eventId });
  const corrected = await report([link]);
  assert.deepEqual(corrected.supplies.map(item => item.packed), [5, 0]);
  assert.deepEqual(corrected.supplies[0].packingEventIds, ["new-pack"]);
  assert.equal(value._assemblyStages.packing.events[0].positionId, sourcePositionId);
});
