import assert from "node:assert/strict";
import test from "node:test";
import { localProductionBaseline, localProductionReport } from "../worker/cloud/localProductionReport.js";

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
    snapshot: async key => {
      assert.equal(key, "printing");
      return { value: saved, at: Date.parse(checkedAt) };
    },
    db: { prepare: () => ({ all: async () => ({ results: [] }) }) },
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
