import type ExcelJS from "exceljs";
import { catalogKey } from "../../shared/catalog";
import {
  normalizeWbExternalLines,
  validateWbExternalCartons,
  type WbExternalCarton,
  type WbExternalLine,
  type WbExternalResolvedLine,
  type WbExternalShipment,
  WB_EXTERNAL_MAX_QUANTITY,
} from "../../shared/wb-external-shipment";
import { readTemplate } from "./excel";
import { downloadWbWorkbook, readWbCartonWorksheet, wbHeaderKey, writeWbWorkbook } from "./wb-excel";

const skuHeader = /^(?:артикул(?: (?:поставщика|продавца|товара))?|sku)$/u;
const quantityHeader = /^(?:(?:количество|кол[-‑– ]во)(?: (?:товаров|единиц|штук))?(?: в коробе)?(?:[, ]+шт\.?)?|qty|шт\.?)$/u;
const barcodeHeader = /^(?:баркод|штрих-?код|шк)(?: товара)?(?: wb)?$/u;

function findColumns(header: ExcelJS.Row) {
  const sku: number[] = [];
  const qty: number[] = [];
  const barcode: number[] = [];
  header.eachCell((cell, index) => {
    const key = wbHeaderKey(cell.text);
    if (skuHeader.test(key)) sku.push(index);
    if (quantityHeader.test(key)) qty.push(index);
    if (barcodeHeader.test(key)) barcode.push(index);
  });
  return { sku, qty, barcode };
}

function isBlank(value: ExcelJS.CellValue) {
  return value == null || typeof value === "string" && !value.trim();
}

function identifier(cell: ExcelJS.Cell) {
  const value = cell.value;
  if (typeof value === "string" || value && typeof value === "object" && "richText" in value)
    return cell.text.trim();
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999_999_999_999_999)
    return /^0{1,128}$/u.test(cell.numFmt) ? String(value).padStart(cell.numFmt.length, "0") : String(value);
  return "";
}

function quantity(cell: ExcelJS.Cell) {
  const value = cell.value;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]0+)?$/u.test(value.trim()))
    return Number(value.trim().replace(/[ \u00a0\u202f]/gu, "").replace(",", "."));
  return NaN;
}

function positiveQuantity(cell: ExcelJS.Cell) {
  const qty = quantity(cell);
  if (!Number.isInteger(qty) || qty < 1 || qty > WB_EXTERNAL_MAX_QUANTITY)
    throw Error(`Укажите целое количество от 1 до ${WB_EXTERNAL_MAX_QUANTITY} в ячейке ${cell.address}.`);
  return qty;
}

export async function readExternalSkuWorkbook(buffer: ArrayBuffer, market: "WB" | "OZON"): Promise<WbExternalLine[]> {
  let book: ExcelJS.Workbook;
  try {
    book = await readTemplate(buffer);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Шаблон")) throw error;
    if (error instanceof Error && error.message.startsWith("Размер")) throw error;
    throw Error("Не удалось открыть список артикулов. Выберите файл .xlsx.");
  }
  const sheets = book.worksheets.filter((sheet) => sheet.state === "visible" && sheet.actualRowCount);
  const layouts = sheets.flatMap((sheet) => {
    for (let index = 1; index <= Math.min(sheet.rowCount, 12); index++) {
      const { sku, qty } = findColumns(sheet.getRow(index));
      if (!sku.length || !qty.length) continue;
      if (sku.length > 1 || qty.length > 1)
        throw Error(`На листе «${sheet.name}» нужны по одной колонке «Артикул» и «Количество».`);
      return [{ sheet, start: index + 1, sku: sku[0], qty: qty[0] }];
    }
    return [];
  });
  if (!layouts.length) {
    for (const sheet of sheets) {
      if (sheet.columnCount !== 2) continue;
      const first = sheet.getRow(1);
      if (identifier(first.getCell(1)) && Number.isFinite(quantity(first.getCell(2))))
        layouts.push({ sheet, start: 1, sku: 1, qty: 2 });
    }
  }
  if (!layouts.length) throw Error("Добавьте в Excel колонки «Артикул» и «Количество».");
  if (layouts.length > 1) throw Error("В Excel несколько списков товаров. Оставьте один лист с товарами.");
  const [{ sheet, start, sku, qty }] = layouts;
  const ozonColumns = { expiry: 0, zone: 0 };
  if (market === "OZON" && start > 1) {
    sheet.getRow(start - 1).eachCell((cell, index) => {
      const key = wbHeaderKey(cell.text);
      if (/^срок годности(?:$|[\s(:,/])/u.test(key)) ozonColumns.expiry = index;
      if (key === "зона размещения") ozonColumns.zone = index;
    });
  }
  const items: WbExternalLine[] = [];
  for (let index = start; index <= sheet.rowCount; index++) {
    const row = sheet.getRow(index);
    const skuCell = row.getCell(sku);
    const qtyCell = row.getCell(qty);
    if (isBlank(skuCell.value) && isBlank(qtyCell.value)) continue;
    const article = identifier(skuCell);
    if (!article) throw Error(`Укажите артикул в ячейке ${skuCell.address}.`);
    const metadata: Pick<WbExternalLine, "expiry" | "zone"> = {};
    if (ozonColumns.expiry) {
      const cell = row.getCell(ozonColumns.expiry);
      if (!isBlank(cell.value)) {
        metadata.expiry = cell.value instanceof Date && Number.isFinite(cell.value.getTime())
          ? cell.value.toISOString().slice(0, 10) : cell.text.trim();
      }
    }
    if (ozonColumns.zone) metadata.zone = row.getCell(ozonColumns.zone).text.trim();
    items.push({ sku: article, qty: positiveQuantity(qtyCell), ...metadata });
  }
  return normalizeWbExternalLines(items, market);
}

export async function readWbExternalProducts(buffer: ArrayBuffer): Promise<WbExternalLine[]> {
  return readExternalSkuWorkbook(buffer, "WB");
}

export async function readWbExternalCartons(
  buffer: ArrayBuffer,
  lines: readonly WbExternalResolvedLine[],
): Promise<WbExternalCarton[]> {
  const { sheet, headerIndex, cartonColumn, codes, codesByRow } = await readWbCartonWorksheet(buffer);
  const { sku, qty, barcode } = findColumns(sheet.getRow(headerIndex));
  if (sku.length > 1 || qty.length > 1 || barcode.length > 1)
    throw Error("В файле коробов WB должны быть однозначные колонки товара и количества.");

  const assorted = new Map(codes.map(({ code }) => [code, new Map<string, number>()]));
  const linesBySku = new Map(lines.map((line) => [catalogKey(line.sku), line]));
  const linesByBarcode = new Map<string, WbExternalResolvedLine | null>();
  for (const line of lines) {
    if (line.barcode) linesByBarcode.set(line.barcode, linesByBarcode.has(line.barcode) ? null : line);
  }
  for (let index = headerIndex + 1; index <= sheet.rowCount; index++) {
    const row = sheet.getRow(index);
    const skuCell = sku.length ? row.getCell(sku[0]) : null;
    const barcodeCell = barcode.length ? row.getCell(barcode[0]) : null;
    const qtyCell = qty.length ? row.getCell(qty[0]) : null;
    const hasSku = skuCell !== null && !isBlank(skuCell.value);
    const hasBarcode = barcodeCell !== null && !isBlank(barcodeCell.value);
    const codeCell = row.getCell(cartonColumn);
    const code = codesByRow.get(index);
    if (typeof codeCell.value === "number" && codeCell.value > 999_999_999_999_999)
      throw Error(`Сохраните ШК короба в ячейке ${codeCell.address} как текст, чтобы сохранить все цифры.`);
    if (!hasSku && !hasBarcode && (!qtyCell || isBlank(qtyCell.value) || quantity(qtyCell) === 0)) continue;
    const items = code ? assorted.get(code) : undefined;
    if (!items) throw Error(`Укажите ШК короба в строке ${index}.`);
    const catalogSku = skuCell && hasSku ? linesBySku.get(catalogKey(identifier(skuCell))) : undefined;
    const catalogBarcode = barcodeCell && hasBarcode ? linesByBarcode.get(identifier(barcodeCell)) : undefined;
    if (hasSku && !catalogSku) throw Error(`Артикул в строке ${index} отсутствует в этой подготовке.`);
    if (hasBarcode && !catalogBarcode)
      throw Error(`Баркод товара в строке ${index} не совпадает с одним товаром этой подготовки. Проверьте код и магазин WB.`);
    if (catalogSku && catalogBarcode && catalogSku.sku !== catalogBarcode.sku)
      throw Error(`Артикул и баркод в строке ${index} относятся к разным товарам.`);
    const article = catalogSku?.sku ?? catalogBarcode?.sku;
    if (!article || !qtyCell) throw Error(`Укажите артикул или баркод товара и количество в строке ${index}.`);
    items.set(article, (items.get(article) ?? 0) + positiveQuantity(qtyCell));
  }
  const cartons = codes.map((entry) => ({
    ...entry,
    items: Array.from(assorted.get(entry.code)!, ([sku, qty]) => ({ sku, qty })),
  }));
  return validateWbExternalCartons(lines, cartons, false);
}

export function wbExternalWorkbook(shipment: WbExternalShipment, kind: "products" | "cargo") {
  const barcodes = new Map<string, string>();
  const seen = new Set<string>();
  for (const { sku, barcode, issue } of shipment.lines) {
    if (!barcode || issue || seen.has(barcode)) throw Error(`Укажите однозначный баркод WB для артикула ${sku}.`);
    barcodes.set(sku, barcode);
    seen.add(barcode);
  }
  if (kind === "products") {
    const rows = shipment.lines.map(({ sku, qty }): [string, number] => [barcodes.get(sku)!, qty]);
    return writeWbWorkbook(shipment.createdAt, kind, rows);
  }
  if (shipment.status !== "mapped") throw Error("Сначала сохраните привязки товаров к коробам.");
  const cartons = validateWbExternalCartons(shipment.lines, shipment.cartons, true);
  const rows = cartons.flatMap(({ code, items }) =>
    items.map(({ sku, qty }): [string, number, string] => [barcodes.get(sku)!, qty, code]),
  );
  return writeWbWorkbook(shipment.createdAt, kind, rows);
}

export function downloadWbExternalShipment(shipment: WbExternalShipment, kind: "products" | "cargo") {
  return downloadWbWorkbook(wbExternalWorkbook(shipment, kind), kind, shipment.destination, shipment.store);
}
