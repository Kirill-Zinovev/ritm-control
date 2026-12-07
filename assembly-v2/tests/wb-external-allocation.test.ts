import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeWbExternalLines,
  suggestWbExternalCartons,
  validateWbExternalCartons,
  wbExternalRemainders,
  type WbExternalCarton,
  type WbExternalResolvedLine,
} from "../shared/wb-external-shipment";

const products: WbExternalResolvedLine[] = [
  { sku: "DEMO.A1", qty: 26, title: null, barcode: "0000123456789", capacity: 10, issue: null },
  { sku: "DEMO.A2", qty: 5, title: null, barcode: "0000123456790", capacity: 5, issue: null },
];
const carton = (code: string, items: WbExternalCarton["items"] = []): WbExternalCarton => ({
  code, printCode: null, items,
});

test("external WB prep combines repeated input SKUs and rejects invalid quantities", () => {
  assert.deepEqual(normalizeWbExternalLines([
    { sku: " Demo.A1 ", qty: 10 },
    { sku: "demo.A1", qty: 16 },
  ]), [{ sku: "DEMO.A1", qty: 26 }]);
  assert.throws(() => normalizeWbExternalLines([{ sku: "DEMO.A1", qty: 2.5 }]), /целое количество/);
});

test("external WB suggestion allocates only empty cartons and preserves actual contents", () => {
  const cartons = [
    carton("WB_TEST1", [{ sku: "DEMO.A1", qty: 7 }, { sku: "DEMO.A2", qty: 5 }]),
    carton("WB_TEST2"),
    carton("WB_TEST3"),
    carton("WB_TEST4"),
  ];
  const suggestion = suggestWbExternalCartons(products, cartons);
  assert.deepEqual(suggestion.map(({ items }) => items.map(({ qty }) => qty)), [[7, 5], [10], [9], []]);
  assert.deepEqual(cartons[1].items, []);
  assert.deepEqual([...wbExternalRemainders(products, suggestion).values()], [0, 0]);
  assert.deepEqual(validateWbExternalCartons(products, suggestion, true), suggestion);
  assert.throws(() => suggestWbExternalCartons(products, cartons.slice(0, 2)), /Доступно: 1/);
  assert.throws(
    () => suggestWbExternalCartons([{ ...products[0], capacity: null }, products[1]], cartons),
    /нет вместимости/,
  );
});

test("external WB mapping is incomplete while quantities differ or a barcode is unresolved", () => {
  const partial = [carton("WB_TEST1", [{ sku: "DEMO.A1", qty: 27 }])];
  assert.deepEqual(validateWbExternalCartons(products, partial, false), partial);
  assert.throws(() => validateWbExternalCartons(products, partial, true), /больше плана/);
  assert.throws(() => validateWbExternalCartons(products, [carton("WB_TEST1")], true), /оставшиеся/);
  assert.throws(
    () => validateWbExternalCartons([{ ...products[0], barcode: null }], [carton("WB_TEST1")], true),
    /баркодам/,
  );
  assert.throws(
    () => validateWbExternalCartons(products, [carton("WB_TEST1"), carton("wb_test1")], false),
    /нескольких коробов/,
  );
});
