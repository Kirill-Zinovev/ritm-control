import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeWbExternalLines,
  suggestOzonExternalCartons,
  validateOzonExternalCartons,
  type WbExternalCarton,
  type WbExternalResolvedLine,
} from "../shared/wb-external-shipment";

const line: WbExternalResolvedLine = {
  sku: "DEMO.A1(OZ)", sellerSku: "Demo.A1(OZ)", title: "Товар для проверки", barcode: "OZN0000000000",
  qty: 15, capacity: 10, issue: null, expiry: "2027-01-02", zone: "Сортируемый товар",
};
const cargo = (code: string, items: WbExternalCarton["items"] = []): WbExternalCarton => ({
  code, codeKind: "cargoId", printCode: null, items,
});

test("Ozon external composition preserves placement zone and expiry per SKU and cargo place", () => {
  const expected = [
    cargo("place-1", [{ sku: line.sku, qty: 10, expiry: "2027-01-02", zone: "Сортируемый товар" }]),
    cargo("place-2", [{ sku: line.sku, qty: 5, expiry: "2027-01-11", zone: "Сортируемый товар" }]),
  ];
  assert.deepEqual(suggestOzonExternalCartons([line], [cargo("place-1"), expected[1]]), expected);
  assert.deepEqual(validateOzonExternalCartons([line], expected, true), expected);
  assert.throws(() => validateOzonExternalCartons([line], [...expected, cargo("place-3")], true), /Укажите состав/);
  assert.throws(() => validateOzonExternalCartons([line], [
    cargo("place-1", [{ sku: line.sku, qty: 15, expiry: "2027-02-29" }]),
  ], true), /Проверьте дату/);
  assert.throws(() => validateOzonExternalCartons([line], [
    cargo("place-1", [{ sku: line.sku, qty: 15, zone: "Произвольная зона" }]),
  ], true), /Проверьте зону/);
});

test("Ozon uses separately confirmed increased carton limit and exact identifier type", () => {
  const cartons = Array.from({ length: 31 }, (_, index) => cargo(`${index + 1}`));
  assert.throws(() => validateOzonExternalCartons([line], cartons, false), /до 30/);
  assert.equal(validateOzonExternalCartons([line], cartons, false, true).length, 31);
  assert.throws(() => validateOzonExternalCartons([line], [
    { ...cartons[0], codeKind: "barcode" },
  ], false, true), /штрихкод/);
  assert.throws(() => validateOzonExternalCartons([line], [...cartons, cartons[0]], false, true), /повторяются/);
});

test("Ozon plan keeps optional expiry and prevents merging contradictory dates", () => {
  const plan = [
    { sku: " demo.a1(OZ) ", qty: 12, expiry: "2027-01-02" },
    { sku: line.sku, qty: 3, zone: " сортируемый товар " },
  ];
  assert.deepEqual(normalizeWbExternalLines(plan, "OZON"), [
    { sku: line.sku, qty: 15, expiry: "2027-01-02", zone: "Сортируемый товар" },
  ]);
  assert.throws(() => normalizeWbExternalLines([...plan, { ...plan[0], expiry: "2027-01-03" }], "OZON"), /разные сроки/);
});
