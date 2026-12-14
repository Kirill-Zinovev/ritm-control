import ExcelJS from "exceljs";
import { summarizeOzonProducts, type OzonGroup } from "../../shared/ozon-shipment";
import { isWbCartonCode, validateWbCartonCodes, wbProductBarcodes, type WbCartonCode } from "../../shared/wb-shipment";
import { downloadWorkbook } from "./excel";
import { orderedWbPairs } from "../wb-pair-order";

const productHeaders = ["Баркод", "Количество"];
const cartonHeaders = ["Баркод товара", "Кол-во товаров", "ШК короба", "Срок годности", "ШК короба для печати в стороннем сервисе"];
type WbWorkbookKind = "products" | "cargo";
type WbWorkbookRow = [barcode: string, quantity: number, cartonCode?: string];

function wbRows(group: OzonGroup, boxes: OzonGroup["boxes"]) {
  const barcodes = wbProductBarcodes(group);
  const quantities = new Map<string, number>();
  for (const { sku, qty } of summarizeOzonProducts(boxes)) {
    const barcode = barcodes.get(sku);
    if (!barcode) throw Error("Укажите однозначный баркод WB для артикула " + sku + ".");
    quantities.set(barcode, (quantities.get(barcode) ?? 0) + qty);
  }
  return [...quantities];
}

export function writeWbWorkbook(createdAt: string, kind: WbWorkbookKind, rows: readonly WbWorkbookRow[]) {
  const book = new ExcelJS.Workbook();
  book.creator = "RITM Сборка";
  book.created = new Date(createdAt);
  const sheet = book.addWorksheet("Sheet1");
  if (kind === "products") {
    sheet.addRow(productHeaders);
    for (const [barcode, qty] of rows) sheet.addRow([barcode, qty]);
  } else {
    sheet.addRow(cartonHeaders);
    for (const [barcode, qty, code] of rows) sheet.addRow([barcode, qty, code, null, null]);
    sheet.getColumn(3).width = 41;
    sheet.getColumn(3).numFmt = "@";
    sheet.getColumn(4).width = 20;
    sheet.getColumn(5).width = 43;
  }
  sheet.getColumn(1).width = 23;
  sheet.getColumn(1).numFmt = "@";
  sheet.getColumn(2).width = 18;
  return book;
}

export function wbWorkbook(group: OzonGroup, kind: WbWorkbookKind) {
  if (group.compositionChanged) throw Error("Состав коробов изменился. Подготовьте отгрузку заново.");
  if (kind === "products")
    return writeWbWorkbook(group.dispatch.createdAt, kind, wbRows(group, group.boxes));
  const labels = group.labels;
  if (labels?.codes.length !== group.boxes.length) throw Error("Сначала сохраните коды коробов.");
  const rows = orderedWbPairs(group).flatMap(({ box, index }) =>
    wbRows(group, [box]).map(([barcode, qty]): WbWorkbookRow => [barcode, qty, labels.codes[index]]),
  );
  return writeWbWorkbook(group.dispatch.createdAt, kind, rows);
}

export function downloadWbWorkbook(book: ExcelJS.Workbook, kind: WbWorkbookKind, direction: string, store: string | number) {
  const destination = direction.replace(/[<>:"/\\|?*]/gu, " ").trim().slice(0, 100);
  const title = kind === "products" ? "Товары" : "Состав коробов";
  return downloadWorkbook(book, `WB — ${title} — ${destination} — магазин ${store}.xlsx`);
}

export function downloadWbGroup(group: OzonGroup, kind: WbWorkbookKind) {
  return downloadWbWorkbook(wbWorkbook(group, kind), kind, group.cluster, group.dispatch.store);
}

export const wbHeaderKey = (value: string) => value.trim().toLowerCase().replace(/\s+/gu, " ");
const cartonHeader = /^(?:шк|штрих-?код) короба$/u;
const printHeader = /^(?:шк|штрих-?код) короба для печати в сторонн(?:ем сервисе|их сервисах)$/u;

export async function readWbCartonWorksheet(buffer: ArrayBuffer) {
  if (buffer.byteLength > 10_000_000) throw Error("Размер Excel с кодами WB должен быть до 10 МБ.");
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(buffer);
  } catch {
    throw Error("Не удалось открыть Excel с кодами WB. Выберите файл .xlsx.");
  }
  const candidates: {
    sheet: ExcelJS.Worksheet;
    headerIndex: number;
    cartonColumn: number;
    codes: WbCartonCode[];
    codesByRow: Map<number, string>;
  }[] = [];
  for (const sheet of book.worksheets.filter(({ state }) => state === "visible")) {
    if (sheet.rowCount > 50_000) throw Error("В файле слишком много строк. Загрузите шаблон одной поставки WB.");
    for (let index = 1; index <= Math.min(sheet.rowCount, 12); index++) {
      const header = sheet.getRow(index);
      let cartonColumn = 0;
      let printColumn = 0;
      header.eachCell((cell, column) => {
        const key = wbHeaderKey(cell.text);
        if (cartonHeader.test(key)) {
          if (cartonColumn) throw Error("Оставьте одну колонку «ШК короба».");
          cartonColumn = column;
        }
        if (printHeader.test(key)) {
          if (printColumn) throw Error("Оставьте одну колонку с кодом для печати.");
          printColumn = column;
        }
      });
      if (!cartonColumn) continue;
      const codes = new Map<string, WbCartonCode>();
      const codesByRow = new Map<number, string>();
      for (let rowIndex = index + 1; rowIndex <= sheet.rowCount; rowIndex++) {
        const row = sheet.getRow(rowIndex);
        const cell = row.getCell(cartonColumn);
        const value = cell.value;
        const qr = printColumn ? row.getCell(printColumn).value : null;
        if ((value === null || value === "") && (qr === null || qr === "")) continue;
        const code = typeof value === "string" ? value
          : typeof value === "number" && Number.isSafeInteger(value)
            ? (/^0{1,128}$/u.test(cell.numFmt) ? cell.text.padStart(cell.numFmt.length, "0") : cell.text)
            : "";
        if (!isWbCartonCode(code)) throw Error("Проверьте «ШК короба» в ячейке " + cell.address + ".");
        if (qr !== null && typeof qr !== "string")
          throw Error("Проверьте код для печати в строке " + rowIndex + ".");
        const printCode = qr || null;
        const previous = codes.get(code);
        if (printCode && previous?.printCode && printCode !== previous.printCode)
          throw Error("У короба " + code + " в файле разные QR для печати.");
        codes.set(code, { code, printCode: printCode ?? previous?.printCode ?? null });
        codesByRow.set(rowIndex, code);
      }
      if (codes.size)
        candidates.push({ sheet, headerIndex: index, cartonColumn, codes: [...codes.values()], codesByRow });
      break;
    }
  }
  if (!candidates.length) throw Error("В файле WB нужна заполненная колонка «ШК короба».");
  if (candidates.length > 1) throw Error("В файле несколько списков коробов. Загрузите шаблон одной поставки WB.");
  validateWbCartonCodes(candidates[0].codes, candidates[0].codes.length);
  return candidates[0];
}

export async function readWbCartonWorkbook(buffer: ArrayBuffer): Promise<WbCartonCode[]> {
  return (await readWbCartonWorksheet(buffer)).codes;
}
