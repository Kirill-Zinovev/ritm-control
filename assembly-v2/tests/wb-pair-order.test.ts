import test from "node:test";
import assert from "node:assert/strict";
import type { OzonGroup } from "../shared/ozon-shipment";
import { wbWorkbook } from "../src/exports/wb-excel";
import { orderedWbPairs, previewWbCodes } from "../src/wb-pair-order";

const group: OzonGroup = {
  batchId: "test", city: "Тула", cluster: "Тула", labels: null,
  dispatch: {
    id: "dispatch", label: "test", store: "1", destination: "Тула", market: "WB", state: "draft",
    createdAt: "2026-01-01", sentAt: null, cartonIds: ["10", "2", "1"], qty: 13,
  },
  boxes: [10, 2, 1].map(qty => ({
    id: String(qty), label: "1тул" + qty, qty, products: [{ sku: "test", name: "test", qty }],
  })),
  products: [{ sku: "test", barcode: "00123456789" }],
};
const entries = ["20", "001", "3"].map(code => ({ code, printCode: "QR-" + code }));

test("WB: assigns new codes naturally, retaining leading zeros, QR and frozen carton indices", () => {
  const preview = previewWbCodes(group, entries, false);
  assert.deepEqual(preview, [entries[0], entries[2], entries[1]]);
  assert.deepEqual(orderedWbPairs(group, preview).map(p => [p.box.label, p.code, p.page]), [
    ["1тул1", "001", 1], ["1тул2", "3", 2], ["1тул10", "20", 3],
  ]);
  const saved = { ...group, labels: { id: "saved", codes: preview.map(e => e.code), products: [] } };
  assert.deepEqual(orderedWbPairs(saved), orderedWbPairs(group, preview));
  const sheet = wbWorkbook(saved, "cargo").worksheets[0];
  assert.deepEqual([2, 3, 4].map(i => [sheet.getCell("B" + i).value, sheet.getCell("C" + i).value]),
    [[1, "001"], [2, "3"], [10, "20"]]);
  assert.deepEqual(entries.map(e => e.code), ["20", "001", "3"]);
  assert.deepEqual(group.boxes.map(b => b.id), group.dispatch.cartonIds);
  assert.throws(() => previewWbCodes(group, entries.slice(1), false), /Кодов WB/);
  assert.throws(() => previewWbCodes(group, [entries[0], ...entries.slice(0, 2)], false), /нескольких/);
});

test("WB: legacy pairs survive QR refresh and a non-numeric PDF sequence with a skipped page", () => {
  const saved = { ...group, labels: { id: "legacy", codes: ["3", "20", "001"], products: [] } };
  assert.deepEqual(previewWbCodes(saved, entries, false), [entries[2], entries[0], entries[1]]);
  const pages = new Map([["20", 1], ["001", 3], ["3", 4]]);
  assert.deepEqual(orderedWbPairs(saved, undefined, pages).map(p => [p.page, p.box.label, p.code]), [
    [1, "1тул2", "20"], [3, "1тул1", "001"], [4, "1тул10", "3"],
  ]);
  assert.deepEqual(orderedWbPairs(saved).map(p => p.code), ["3", "20", "001"]);
  assert.throws(() => previewWbCodes(saved, [...entries.slice(1), { code: "4", printCode: null }], false), /другие ШК/);
  assert.throws(() => orderedWbPairs(saved, undefined, new Map()), /изменились/);
});
