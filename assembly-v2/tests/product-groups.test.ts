import test from "node:test";
import assert from "node:assert/strict";
import { displayKind, productGroup, productGroups } from "../shared/product-groups";
import { effectiveWorkNorms, savedCoefficient } from "../shared/work-norm";

test("24 исходных вида сохраняют самостоятельные нормы и КЭФ внутри семи групп", () => {
  const cases = [
    ["Наклейки", "Наклейки А4 1-2 листа", "Наклейки А4 3-4 листа", "Наклейки А4 5-6 листов",
      "Наклейки А5 1-2 листа", "Наклейки А5 3-4 листа", "Наклейки А5 5-6 листов", "Стикербуки", "Плакат"],
    ["Тубусные наклейки"],
    ["Таблички", "Табличка с присоской и карманом", "Таблички с крепежом", "Таблички с присоской"],
    ["Брелки", "Фигурки", "Елочные игрушки", "Сложный акрил", "Магниты", "Значки"],
    ["Выборка"], ["Картина", "Стенд"], ["закладки"],
  ];
  const norms = cases.flat().map((type, row) => ({ type, row, cut: 900 + row, packing: 500 + row, assembly: 300 + row }));
  assert.equal(norms.length, 24);
  assert.equal(productGroups.length, 7);
  for (const [index, names] of cases.entries()) for (const kind of names) {
    const card = Object.freeze({ kind, packaging: "П.22х30", sheetsPerUnit: "3" });
    const before = effectiveWorkNorms(card, norms);
    assert.equal(displayKind(card), productGroups[index]);
    const after = effectiveWorkNorms(card, norms);
    assert.deepEqual(after, before);
    for (const op of ["cut","packing","assembly"] as const) {
      assert.ok(before[op]);
      assert.equal(savedCoefficient(after, op, 15), 15 / before[op]!);
    }
    assert.equal(effectiveWorkNorms({...card,workNorms:{cut:111}},norms).cut,111);
  }
});
test("у плаката вид зависит от конкретной упаковки, неоднозначность остаётся видимой", () => {
  for (const pack of ["Т.23", "Т.33", "Т.43", "тубус"]) assert.equal(productGroup("Плакат", pack), "Тубусные наклейки");
  assert.equal(productGroup("Плакат", "П.22х30"), "Наклейки");
  assert.equal(displayKind({kind:"Плакат",packaging:""}),"Уточнить вид");
  assert.equal(displayKind({kind:"Новый тип"}),"Уточнить вид");
  assert.equal(displayKind(undefined),"");
  assert.equal(productGroup("Наклейки A5 3–4 листа"), "Наклейки");
});
