import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import type { WbExternalResolvedLine, WbExternalShipment } from "../shared/wb-external-shipment";
import {
  readWbExternalCartons,
  readWbExternalProducts,
  wbExternalWorkbook,
} from "../src/exports/wb-external-excel";

const lines: WbExternalResolvedLine[] = [
  { sku: "AA0001.A0001", title: null, qty: 6, barcode: "0012345678901", capacity: 4, issue: null },
  { sku: "AA0001.A0002", title: null, qty: 2, barcode: "0012345678902", capacity: 3, issue: null },
];

const cargoHeaders = [
  "Баркод товара", "Кол-во товаров", "ШК короба", "Срок годности", "ШК короба для печати в стороннем сервисе",
];

async function workbookBytes(rows: unknown[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Товары").addRows(rows);
  return book.xlsx.writeBuffer();
}

test("Excel внешней поставки WB: заголовки, дубли артикулов и файл без заголовков", async () => {
  const result = await readWbExternalProducts(await workbookBytes([
    ["Лист набора"],
    ["Количество, шт.", "Артикул продавца"],
    [2, "aa0001.a0001"],
    [],
    [2, "AA0001.A0002"],
    ["4,00", " AA0001.A0001 "],
  ]));
  assert.deepEqual(result, lines.map(({ sku, qty }) => ({ sku, qty })));
  assert.deepEqual(await readWbExternalProducts(await workbookBytes([["00123", "1 000"]])), [
    { sku: "00123", qty: 1000 },
  ]);
  await assert.rejects(readWbExternalProducts(await workbookBytes([
    ["Артикул", "Количество"], ["AA0001.A0001", 1.5],
  ])), /целое количество.*B2/);
  await assert.rejects(readWbExternalProducts(await workbookBytes([
    ["Артикул", "Количество"], ["AA0001.A0001", -1],
  ])), /целое количество.*B2/);
});

test("Excel внешней поставки WB: коды коробов, фактическое наполнение и необязательные QR", async () => {
  const codesOnly = await readWbExternalCartons(await workbookBytes([
    cargoHeaders,
    [null, 0, "000452", null, "$Ts;Qa1;B;1;Aa;TAS"],
    [null, null, "WB-CARTON-02"],
  ]), lines);
  assert.deepEqual(codesOnly, [
    { code: "000452", printCode: "$Ts;Qa1;B;1;Aa;TAS", items: [] },
    { code: "WB-CARTON-02", printCode: null, items: [] },
  ]);

  const contents = await readWbExternalCartons(await workbookBytes([
    ["ШК короба", "Артикул WB", "Артикул продавца", "Баркод товара", "Кол-во товаров"],
    ["000452", 123, "AA0001.A0001", "0012345678901", 3],
    ["000452", 123, null, "0012345678901", 1],
    ["000452", 456, "AA0001.A0002", null, 2],
    ["WB-CARTON-02", 123, null, "0012345678901", 2],
  ]), lines);
  assert.deepEqual(contents, [
    { code: "000452", printCode: null, items: [{ sku: "AA0001.A0001", qty: 4 }, { sku: "AA0001.A0002", qty: 2 }] },
    { code: "WB-CARTON-02", printCode: null, items: [{ sku: "AA0001.A0001", qty: 2 }] },
  ]);

  const numericBook = new ExcelJS.Workbook();
  const numericSheet = numericBook.addWorksheet("Короба");
  numericSheet.addRows([cargoHeaders, [12345678901, 4, 452]]);
  numericSheet.getCell("A2").numFmt = "0000000000000";
  numericSheet.getCell("C2").numFmt = "000000";
  assert.deepEqual(await readWbExternalCartons(await numericBook.xlsx.writeBuffer(), lines), [
    { code: "000452", printCode: null, items: [{ sku: "AA0001.A0001", qty: 4 }] },
  ]);
  numericSheet.getCell("C2").value = 1_234_567_890_123_456;
  await assert.rejects(readWbExternalCartons(await numericBook.xlsx.writeBuffer(), lines), /ШК короба.*как текст/);

  await assert.rejects(readWbExternalCartons(await workbookBytes([
    cargoHeaders,
    ["0099999999999", 1, "000452"],
  ]), lines), /Баркод товара в строке 2/);
  await assert.rejects(readWbExternalCartons(await workbookBytes([
    ["ШК короба", "Артикул продавца", "Баркод товара", "Кол-во товаров"],
    ["000452", "AA0001.A0002", "0012345678901", 1],
  ]), lines), /относятся к разным товарам/);
  await assert.rejects(readWbExternalCartons(await workbookBytes([
    cargoHeaders,
    [null, null, "000452"],
    ["0012345678901", 1],
  ]), lines), /Укажите ШК короба в строке 3/);
  await assert.rejects(readWbExternalCartons(await workbookBytes([
    cargoHeaders,
    ["0012345678901", 0, "000452"],
  ]), lines), /целое количество.*B2/);
});

test("Excel внешней поставки WB: экспорт товаров и состава коробов в действующем формате", async () => {
  const shipment: WbExternalShipment = {
    id: "external-wb-test",
    store: 1,
    destination: "Тестовый склад",
    revision: 1,
    status: "mapped",
    createdAt: "2026-12-07T10:00:00Z",
    updatedAt: "2026-12-07T10:00:00Z",
    lines,
    cartons: [
      { code: "000452", printCode: null, items: [{ sku: "AA0001.A0001", qty: 4 }, { sku: "AA0001.A0002", qty: 2 }] },
      { code: "WB-CARTON-02", printCode: null, items: [{ sku: "AA0001.A0001", qty: 2 }] },
      { code: "SPARE-CARTON", printCode: null, items: [] },
    ],
  };
  const productBook = new ExcelJS.Workbook();
  await productBook.xlsx.load(await wbExternalWorkbook(shipment, "products").xlsx.writeBuffer());
  const products = productBook.worksheets[0];
  assert.deepEqual(products.getRow(1).values, [, "Баркод", "Количество"]);
  assert.equal(products.getCell("A2").value, "0012345678901");
  assert.equal(products.getCell("A2").numFmt, "@");
  assert.equal(products.getCell("B2").value, 6);
  assert.equal(products.getCell("B3").value, 2);

  const cargoBytes = await wbExternalWorkbook(shipment, "cargo").xlsx.writeBuffer();
  const cargoBook = new ExcelJS.Workbook();
  await cargoBook.xlsx.load(cargoBytes);
  const cargo = cargoBook.worksheets[0];
  assert.deepEqual((cargo.getRow(1).values as string[]).slice(1), cargoHeaders);
  assert.equal(cargo.getCell("C2").numFmt, "@");
  assert.equal(cargo.getCell("C2").value, "000452");
  assert.equal(cargo.getCell("C3").value, "000452");
  assert.equal(cargo.getCell("C4").value, "WB-CARTON-02");
  assert.equal(cargo.rowCount, 4);
  assert.deepEqual(await readWbExternalCartons(cargoBytes, lines), shipment.cartons.slice(0, 2));
  assert.throws(() => wbExternalWorkbook({ ...shipment, status: "draft" }, "cargo"), /сохраните привязки/);
  assert.throws(() => wbExternalWorkbook({ ...shipment, cartons: shipment.cartons.slice(0, 1) }, "cargo"), /оставшиеся 2 шт/);
  assert.throws(() => wbExternalWorkbook({ ...shipment, lines: [{ ...lines[0], barcode: null }, lines[1]] }, "products"), /однозначный баркод/);
});
