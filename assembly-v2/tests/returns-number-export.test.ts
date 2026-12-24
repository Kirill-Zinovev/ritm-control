import assert from "node:assert/strict";
import test from "node:test";
import { returnBoxLabel, type ReturnBox } from "../shared/returns";
import { findReturnBoxes, returnBoxDisplayName, returnBoxesWorkbook } from "../src/returns/ReturnNumberExport";

function box(number: string, name: string | undefined, open: boolean, qty: number): ReturnBox {
  return {
    id: number, label: returnBoxLabel(number, name), name, employee: open ? "Даша" : "Карина",
    market: "OZON", store: "1", state: open ? "open" : "closed", version: 1,
    createdAt: "2026-12-01T10:00:00Z", closedAt: open ? null : "2026-12-02T00:00:00Z",
    current: open, qty, itemCount: 1, items: [{ id: `${number}:1`, cartonId: number,
      market: "OZON", store: "1", sku: "TEST01.A0001(OZ)", name: "Наклейки", qty,
      catalogImportId: null, photoId: null, employee: open ? "Даша" : "Карина",
      supply: "Возвраты", comment: "", createdAt: "2026-12-01T10:00:00Z" }],
  };
}

test("Короба возвратов находятся точно по номерам и полным названиям за один список, без дублей", () => {
  const first = box("34", "Р16", false, 10);
  const second = box("12", "Тубусы 66", true, 2);
  const all = [box("66", "Другой короб", false, 1), second, first, box("340", "Артикулы", false, 1)];
  const preview = findReturnBoxes("ВОЗ34, Тубусы 66\nVOZ12 BO334\nр16, ВОЗ999", all);
  assert.deepEqual(preview.boxes, [first, second]);
  assert.deepEqual(preview.issues, [{ label: "ВОЗ999", reason: "missing" }]);
  assert.deepEqual(findReturnBoxes("Тубусы 67", all).boxes, []);
  assert.deepEqual(findReturnBoxes("Тубусы", all).boxes, []);
  assert.deepEqual(findReturnBoxes("ВОЗ 12, 340", all).boxes, [second, all[3]]);
  assert.deepEqual(findReturnBoxes(second.label, all).boxes, [second]);
  assert.deepEqual(findReturnBoxes("Тубусы 66", [...all, box("54", "Тубусы 66", false, 2)]).issues,
    [{ label: "Тубусы 66", reason: "ambiguous" }]);
  assert.deepEqual(findReturnBoxes("ВОЗ34", [first, { ...first, id: "legacy-34" }]).issues,
    [{ label: "ВОЗ34", reason: "ambiguous" }]);
});

test("Excel возвратов показывает сотрудников, открытые и закрытые короба в указанном порядке", async () => {
  const first = box("34", "Р16", false, 10);
  const second = box("12", "Тубусы 66", true, 2);
  const workbook = await returnBoxesWorkbook([first, second], undefined, "2026-12-24T11:00:00Z");
  const boxes = workbook.getWorksheet("Складские короба")!;
  const items = workbook.getWorksheet("Состав")!;
  const info = workbook.getWorksheet("Параметры")!;
  assert.deepEqual([boxes.getCell("A2").value, boxes.getCell("A3").value], ["Р16", "Тубусы 66"]);
  assert.deepEqual([items.getCell("A2").value, items.getCell("A3").value], ["Р16", "Тубусы 66"]);
  assert.equal(boxes.getColumn(9).hidden, true);
  assert.equal(items.getColumn(10).hidden, true);
  assert.deepEqual([boxes.getCell("I2").value, boxes.getCell("I3").value], ["34", "12"]);
  assert.deepEqual([items.getCell("J2").value, items.getCell("J3").value], ["34", "12"]);
  assert.deepEqual([boxes.getCell("D2").value, boxes.getCell("D3").value], ["Закрыт", "Открыт"]);
  assert.deepEqual([boxes.getCell("H1").value, boxes.getCell("H2").value, boxes.getCell("H3").value], ["Сотрудник", "Карина", "Даша"]);
  assert.deepEqual([items.getCell("F2").value, items.getCell("F3").value], [10, 2]);
  assert.equal(info.getCell("B4").value, 12);
  assert.deepEqual([info.getCell("B6").value, info.getCell("B7").value, info.getCell("B8").value], ["За всё время", 1, 1]);
  await assert.rejects(returnBoxesWorkbook([{ ...first, qty: 100 }]), /Состав короба загружен не полностью/);
});

test("Показываются только введённые названия коробов, поиск хранит идентификатор", async () => {
  const first = box("34", "Р16", false, 10);
  const duplicate = box("35", "Р16", true, 2);
  const unnamed = box("31", undefined, false, 1);
  assert.equal(returnBoxDisplayName(first), "Р16");
  assert.equal(returnBoxDisplayName({ ...first, name: undefined }), "Р16");
  assert.equal(returnBoxDisplayName(unnamed), "Без названия");
  assert.deepEqual(findReturnBoxes("ВОЗ31\nВОЗ35", [first, duplicate, unnamed]).boxes, [unnamed, duplicate]);
  const workbook = await returnBoxesWorkbook([first, duplicate, unnamed]);
  const boxes = workbook.getWorksheet("Складские короба")!;
  const items = workbook.getWorksheet("Состав")!;
  assert.deepEqual([boxes.getCell("A2").value, boxes.getCell("A3").value, boxes.getCell("A4").value],
    ["Р16", "Р16", "Без названия"]);
  assert.deepEqual([items.getCell("J2").value, items.getCell("J3").value, items.getCell("J4").value], ["34", "35", "31"]);
});
