import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { WbExternalResolvedLine, WbExternalShipment } from "../shared/wb-external-shipment";
import {
  ozonExternalWorkbook,
  readOzonExternalCartons,
  readOzonExternalProducts,
} from "../src/exports/ozon-external-excel";

const lines: WbExternalResolvedLine[] = [
  { sku: "AA0001.A0001", sellerSku: "AA0001.A0001(OZ)", title: "Товар 1", qty: 6, barcode: "OZN123456789", capacity: 4, issue: null },
  { sku: "AA0001.A0002", sellerSku: "AA0001.A0002", title: "Товар 2", qty: 2, barcode: "0012345678902", capacity: 3, issue: null },
];
const shipment: WbExternalShipment = {
  id: "external-ozon-test",
  store: 1,
  destination: "Тестовый кластер",
  revision: 1,
  status: "mapped",
  createdAt: "2026-12-07T10:00:00Z",
  updatedAt: "2026-12-07T10:00:00Z",
  lines,
  cartons: [
    { code: "OZ-CARGO-1", codeKind: "cargoId", printCode: null, items: [
      { sku: "AA0001.A0001", qty: 4, zone: "Продукты", expiry: "2027-01-03" },
      { sku: "AA0001.A0002", qty: 2, zone: "Сортируемый товар" },
    ] },
    { code: "OZ-CARGO-2", codeKind: "cargoId", printCode: null, items: [
      { sku: "AA0001.A0001", qty: 2, zone: "Продукты", expiry: "2027-01-04" },
    ] },
  ],
};

const headers = [
  "ID грузоместа", "ШК ГМ", "Артикул товара", "ШК товара", "Кол-во товаров", "Зона размещения",
  "Срок годности ДО в формате YYYY-MM-DD (не более 1 СГ на 1 SKU в 1 ГМ)", "Тип ГМ (не обязательно)", "Кластер",
];
const cargo = [
  [headers[0], ...headers.slice(1)],
  ["OZ-CARGO-1", "00123456789012", null, null, 0, null, null, "Коробка", shipment.destination],
  ["OZ-CARGO-2", "00123456789013", null, null, 0, null, null, "Коробка", shipment.destination],
];

function bookWith(rows: unknown[][], name = "Грузоместа") {
  const book = new ExcelJS.Workbook();
  book.addWorksheet(name).addRows(rows);
  book.addWorksheet("Инструкция").getCell("A1").value = "Исходная инструкция";
  return book;
}

test("Excel внешней поставки Ozon: артикул продавца, количество и точный шаблон заявки", async () => {
  const input = bookWith([
    ["Артикул", "Количество", "Срок годности", "Зона размещения"],
    ["aa0001.a0001", 6, new Date("2027-01-03T00:00:00Z"), "Продукты"],
    ["AA0001.A0002", 2],
  ]);
  assert.deepEqual(await readOzonExternalProducts(await input.xlsx.writeBuffer()), [
    { sku: "AA0001.A0001", qty: 6, expiry: "2027-01-03", zone: "Продукты" },
    { sku: "AA0001.A0002", qty: 2 },
  ]);
  const saved = new ExcelJS.Workbook();
  await saved.xlsx.load(await (await ozonExternalWorkbook(shipment, "products")).xlsx.writeBuffer());
  const sheet = saved.getWorksheet("Sheet1")!;
  assert.deepEqual((sheet.getRow(1).values as string[]).slice(1), ["артикул", "имя (необязательно)", "количество"]);
  assert.equal(sheet.getCell("A2").value, "AA0001.A0001(OZ)");
  assert.equal(sheet.getCell("A3").value, "AA0001.A0002");
  assert.equal(sheet.getCell("C2").value, 6);
  assert.equal(sheet.getCell("C3").value, 2);
});

test("Excel внешней поставки Ozon: заполняет полученный XLSX без смены названий и ID", async () => {
  const source = bookWith(cargo);
  const bytes = await source.xlsx.writeBuffer();
  const imported = await readOzonExternalCartons(bytes, lines, false, shipment.destination);
  assert.deepEqual(imported, { template: true, cartons: shipment.cartons.map((carton) => ({ ...carton, items: [] })) });
  const result = await ozonExternalWorkbook(shipment, "cargo", bytes);
  const reopened = new ExcelJS.Workbook();
  const exported = await result.xlsx.writeBuffer();
  await reopened.xlsx.load(exported);
  const sheet = reopened.getWorksheet("Грузоместа")!;
  assert.deepEqual((sheet.getRow(1).values as string[]).slice(1), headers);
  assert.deepEqual((sheet.getRow(2).values as unknown[]).slice(1), [
    "OZ-CARGO-1", "00123456789012", "AA0001.A0001(OZ)", "OZN123456789", 4, "Продукты", "2027-01-03", "Коробка", shipment.destination,
  ]);
  assert.equal(sheet.getCell("A3").value, "OZ-CARGO-1");
  assert.equal(sheet.getCell("D3").value, "0012345678902");
  assert.equal(sheet.getCell("A4").value, "OZ-CARGO-2");
  assert.equal(sheet.getCell("G4").value, "2027-01-04");
  assert.equal(reopened.getWorksheet("Инструкция")?.getCell("A1").value, "Исходная инструкция");
  assert.deepEqual(await readOzonExternalCartons(exported, lines, false), { template: true, cartons: shipment.cartons });
  await assert.rejects(ozonExternalWorkbook(shipment, "cargo"), /исходный шаблон Ozon/);
  await assert.rejects(
    ozonExternalWorkbook(shipment, "cargo", await bookWith(cargo.slice(0, 2)).xlsx.writeBuffer()),
    /Коды в шаблоне Ozon отличаются/,
  );
});

test("Excel внешней поставки Ozon: принимает только коробки и отличает ШК от ID", async () => {
  const codes = ["00123456789012", "00123456789013"];
  const codeList = await bookWith([["ШК ГМ"], ...codes.map((code) => [code])]).xlsx.writeBuffer();
  assert.deepEqual(await readOzonExternalCartons(codeList, lines, false), {
    template: false, cartons: codes.map((code) => ({ code, codeKind: "barcode", printCode: null, items: [] })),
  });
  const standard = await ozonExternalWorkbook({
    ...shipment,
    cartons: shipment.cartons.map((carton, index) => ({ ...carton, code: codes[index], codeKind: "barcode" })),
  }, "cargo");
  assert.equal(standard.getWorksheet("Состав ГМ поставки")?.getCell("F2").value, "00123456789012");
  assert.equal(standard.getWorksheet("Состав ГМ поставки")?.getCell("E2").value, "2027-01-03");

  await assert.rejects(
    readOzonExternalCartons(await bookWith([
      headers, ["OZ-CARGO-1", null, null, null, 0, null, null, "Палета"],
    ]).xlsx.writeBuffer(), lines, false),
    /отгрузку коробками/,
  );
  await assert.rejects(
    readOzonExternalCartons(await bookWith([
      headers, ["OZ-CARGO-1", null, lines[0].sellerSku, lines[1].barcode, 1],
    ]).xlsx.writeBuffer(), lines, false),
    /относятся к разным товарам/,
  );
  await assert.rejects(
    readOzonExternalCartons(await bookWith([
      headers,
      ["OZ-CARGO-1", null, lines[0].sellerSku, lines[0].barcode, 1, null, "2027-01-01"],
      ["OZ-CARGO-1", null, lines[0].sellerSku, lines[0].barcode, 1, null, "2027-01-02"],
    ]).xlsx.writeBuffer(), lines, false),
    /разные сроки годности/,
  );
});
