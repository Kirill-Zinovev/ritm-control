import type ExcelJS from "exceljs";
import { catalogKey } from "../../shared/catalog";
import { isOzonCargoCode } from "../../shared/ozon-shipment";
import {
  validateOzonExternalCartons,
  type WbExternalCarton,
  type WbExternalLine,
  type WbExternalResolvedLine,
  type WbExternalShipment,
  OZON_PLACEMENT_ZONES,
  WB_EXTERNAL_MAX_QUANTITY,
} from "../../shared/wb-external-shipment";
import { isWbCartonCode } from "../../shared/wb-shipment";
import { downloadWorkbook } from "./excel";
import { ozonWorkbookHeader, readOzonBarcodeWorkbook, writeOzonCargoWorkbook, writeOzonProductsWorkbook } from "./ozon-excel";
import { openOzonWorkbook } from "./ozon-workbook";
import { readExternalSkuWorkbook } from "./wb-external-excel";

const cargoFields = [
  ["id", /^(?:id|ид|идентификатор) (?:гм|грузоместа|грузового места)$/u],
  ["code", /^(?:шк|штрихкод|штрих код) (?:гм|грузоместа?|грузового места|грузовых мест|короба)(?:$|[\s(:,/])/u],
  ["sku", /^артикул(?: товара| продавца)?$/u],
  ["barcode", /^(?:шк|штрихкод|штрих код|баркод) товара$/u],
  ["qty", /^(?:кол во|количество)(?: товаров| товара| в составе гм| единиц)?(?:[, ]+шт ?)?$/u],
  ["expiry", /^срок годности(?:$|[\s(:,/])/u],
  ["zone", /^зона размещения$/u],
  ["type", /^тип (?:гм|грузоместа|грузового места)(?:$|[\s(:,/])/u],
  ["cluster", /^кластер(?: назначения)?$/u],
  ["number", /^(?:номер|№) (?:гм|грузоместа|грузового места)$/u],
] as const;
type Field = typeof cargoFields[number][0];
type Columns = Partial<Record<Field, number>>;
type CargoRow = { code: string; row: ExcelJS.Row };
interface CargoLayout {
  sheet: ExcelJS.Worksheet;
  header: number;
  columns: Columns;
  codeKind: "cargoId" | "barcode";
  rows: CargoRow[];
  otherClusters: boolean;
}

const get = (row: ExcelJS.Row, column?: number) => column ? row.getCell(column) : undefined;
const blank = (cell?: ExcelJS.Cell) => cell?.value == null || typeof cell.value === "string" && !cell.value.trim();

function identifier(cell?: ExcelJS.Cell) {
  const value = cell?.value;
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999_999_999_999_999) {
    const format = cell?.numFmt ?? "";
    return /^0{1,128}$/u.test(format) ? String(value).padStart(format.length, "0") : String(value);
  }
  return "";
}

function numberValue(cell?: ExcelJS.Cell) {
  const value = cell?.value;
  return typeof value === "number" ? value
    : typeof value === "string" && /^\d+(?:[.,]0+)?$/u.test(value.trim())
      ? Number(value.trim().replace(",", ".")) : NaN;
}

function expiryValue(cell?: ExcelJS.Cell) {
  if (blank(cell)) return undefined;
  const value = cell?.value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value === "string") return value.trim();
  throw Error(`Укажите срок годности в формате ГГГГ-ММ-ДД в ячейке ${cell?.address}.`);
}

function getColumns(header: ExcelJS.Row) {
  const columns: Columns = {};
  const duplicates = new Set<Field>();
  header.eachCell((cell, index) => {
    const key = ozonWorkbookHeader(cell.text);
    const field = cargoFields.find(([, match]) => match.test(key))?.[0];
    if (!field) return;
    if (columns[field]) duplicates.add(field);
    columns[field] = index;
  });
  if ((columns.id || columns.code) && duplicates.size)
    throw Error(`В строке заголовков ${header.number} повторяются поля грузомест Ozon.`);
  return columns;
}

function cargoLayout(book: ExcelJS.Workbook, cluster?: string): CargoLayout | null {
  const layouts: CargoLayout[] = [];
  for (const sheet of book.worksheets.filter((item) => item.state === "visible")) {
    for (let header = 1; header <= Math.min(sheet.rowCount, 12); header++) {
      const columns = getColumns(sheet.getRow(header));
      const keyColumn = columns.id ?? columns.code;
      if (!keyColumn) continue;
      const codeKind = columns.id ? "cargoId" : "barcode";
      const rows: CargoRow[] = [];
      let otherClusters = false;
      sheet.eachRow((row, index) => {
        if (index <= header) return;
        const codeCell = row.getCell(keyColumn);
        const hasProduct = !blank(get(row, columns.sku)) || !blank(get(row, columns.barcode));
        const qtyCell = get(row, columns.qty);
        if (blank(codeCell) && !hasProduct && (blank(qtyCell) || numberValue(qtyCell) === 0)) return;
        const rowCluster = get(row, columns.cluster)?.text.trim();
        if (cluster && rowCluster && ozonWorkbookHeader(cluster) !== ozonWorkbookHeader(rowCluster)) {
          otherClusters = true;
          return;
        }
        const code = identifier(codeCell);
        if (!(codeKind === "cargoId" ? isWbCartonCode(code) : isOzonCargoCode(code)))
          throw Error(`Проверьте код грузоместа в ячейке ${codeCell.address}. Длинные коды храните как текст.`);
        const type = get(row, columns.type)?.text.trim();
        if (type && !/^(?:коробка|короб)$/iu.test(type))
          throw Error(`Грузоместо ${code} имеет тип «${type}». Здесь можно подготовить отгрузку коробками.`);
        rows.push({ code, row });
      });
      if (rows.length) layouts.push({ sheet, header, columns, codeKind, rows, otherClusters });
      break;
    }
  }
  if (layouts.length > 1)
    throw Error("В Excel несколько списков грузомест. Скачайте из Ozon шаблон для одного кластера.");
  return layouts[0] ?? null;
}

async function openOzonTemplate(buffer: ArrayBuffer) {
  const book = await openOzonWorkbook(buffer);
  if (book.worksheets.length > 20 || book.worksheets.some(sheet => sheet.rowCount > 10_000 || sheet.columnCount > 200))
    throw Error("Шаблон слишком большой. Оставьте нужные листы и пустую область данных.");
  return book;
}

export async function readOzonExternalProducts(buffer: ArrayBuffer): Promise<WbExternalLine[]> {
  return readExternalSkuWorkbook(buffer, "OZON");
}

function productLookup(lines: readonly WbExternalResolvedLine[]) {
  const articles = new Map<string, WbExternalResolvedLine | null>();
  const barcodes = new Map<string, WbExternalResolvedLine | null>();
  for (const line of lines) {
    for (const article of new Set([line.sku, line.sellerSku].filter((sku): sku is string => !!sku).map(catalogKey))) {
      articles.set(article, articles.has(article) ? null : line);
    }
    if (line.barcode) barcodes.set(line.barcode, barcodes.has(line.barcode) ? null : line);
  }
  return { articles, barcodes };
}

export async function readOzonExternalCartons(
  buffer: ArrayBuffer,
  lines: readonly WbExternalResolvedLine[],
  extended: boolean,
  cluster?: string,
): Promise<{ cartons: WbExternalCarton[]; template: boolean }> {
  const book = await openOzonTemplate(buffer);
  const layout = cargoLayout(book, cluster);
  if (!layout) {
    const codes = await readOzonBarcodeWorkbook(buffer, cluster);
    const cartons: WbExternalCarton[] = codes.map((code) => ({ code, codeKind: "barcode", printCode: null, items: [] }));
    return { cartons: validateOzonExternalCartons(lines, cartons, false, extended), template: false };
  }
  const { columns, codeKind, rows, otherClusters } = layout;
  const template = !!columns.qty && !!(columns.sku || columns.barcode) && !otherClusters;
  if (codeKind === "cargoId" && !template)
    throw Error("Скачайте из Ozon шаблон состава с ID грузомест для одного кластера.");
  const contents = new Map<string, Map<string, WbExternalLine>>();
  const { articles, barcodes } = productLookup(lines);
  for (const { code, row } of rows) {
    const items = contents.get(code) ?? new Map<string, WbExternalLine>();
    if (!contents.has(code)) contents.set(code, items);
    else if (!columns.qty) throw Error(`В списке повторяется штрихкод грузоместа ${code}.`);
    const sku = get(row, columns.sku);
    const barcode = get(row, columns.barcode);
    const qty = get(row, columns.qty);
    const amount = numberValue(qty);
    if (blank(sku) && blank(barcode) && (blank(qty) || amount === 0)) continue;
    const fromSku = !blank(sku) ? articles.get(catalogKey(identifier(sku))) : undefined;
    const fromBarcode = !blank(barcode) ? barcodes.get(identifier(barcode)) : undefined;
    if (!blank(sku) && !fromSku) throw Error(`Проверьте артикул этой заявки в строке ${row.number}.`);
    if (!blank(barcode) && !fromBarcode) throw Error(`Проверьте ШК товара этой заявки в строке ${row.number}.`);
    if (fromSku && fromBarcode && fromSku !== fromBarcode)
      throw Error(`Артикул и ШК в строке ${row.number} относятся к разным товарам.`);
    const article = fromSku?.sku ?? fromBarcode?.sku;
    if (!article || !Number.isInteger(amount) || amount < 1 || amount > WB_EXTERNAL_MAX_QUANTITY)
      throw Error(`Укажите товар и целое положительное количество в строке ${row.number}.`);
    const expiry = expiryValue(get(row, columns.expiry));
    const zone = get(row, columns.zone)?.text.trim() || undefined;
    const previous = items.get(article);
    if (previous && (previous.expiry !== expiry || previous.zone !== zone))
      throw Error(`У товара ${article} в грузоместе ${code} указаны разные сроки годности или зоны размещения.`);
    items.set(article, { sku: article, qty: (previous?.qty ?? 0) + amount, ...(expiry ? { expiry } : {}), ...(zone ? { zone } : {}) });
  }
  const cartons = Array.from(contents, ([code, items]): WbExternalCarton => ({
    code, codeKind, printCode: null, items: [...items.values()],
  }));
  return { cartons: validateOzonExternalCartons(lines, cartons, false, extended), template };
}

function ozonCargoRows(shipment: WbExternalShipment) {
  if (shipment.status !== "mapped") throw Error("Сначала сохраните привязки товаров к грузоместам.");
  const cartons = validateOzonExternalCartons(shipment.lines, shipment.cartons, true, !!shipment.extended);
  const products = new Map(shipment.lines.map((line) => [line.sku, line]));
  return cartons.flatMap((carton) => carton.items.map((item) => {
    const product = products.get(item.sku);
    if (!product?.barcode || !product.sellerSku)
      throw Error(`Проверьте артикул и штрихкод Ozon для ${item.sku}.`);
    return { carton, item, sellerSku: product.sellerSku, barcode: product.barcode };
  }));
}

async function openShipmentTemplate(shipment: WbExternalShipment, buffer: ArrayBuffer) {
  const book = await openOzonTemplate(buffer);
  const layout = cargoLayout(book, shipment.destination);
  if (!layout || layout.otherClusters || !layout.columns.qty || !(layout.columns.sku || layout.columns.barcode))
    throw Error("Выберите скачанный из Ozon шаблон состава грузомест для этой заявки.");
  const byCode = new Map<string, ExcelJS.Row[]>();
  for (const { code, row } of layout.rows) {
    const matches = byCode.get(code) ?? [];
    matches.push(row);
    byCode.set(code, matches);
  }
  if (byCode.size !== shipment.cartons.length || shipment.cartons.some((carton) =>
    (carton.codeKind ?? "barcode") !== layout.codeKind || !byCode.has(carton.code),
  )) throw Error("Коды в шаблоне Ozon отличаются от сохранённых. Проверьте заявку и кластер.");
  for (const sheet of book.worksheets) {
    sheet.eachRow((row) => row.eachCell((cell) => {
      const value = cell.value;
      if (value && typeof value === "object" && ("formula" in value || "sharedFormula" in value))
        throw Error(`Уберите формулу из ячейки ${cell.address} на листе «${sheet.name}» шаблона Ozon.`);
    }));
  }
  return { book, layout, byCode };
}

export async function validateOzonExternalTemplate(shipment: WbExternalShipment, buffer: ArrayBuffer) {
  await openShipmentTemplate(shipment, buffer);
}

export async function fillOzonExternalTemplate(shipment: WbExternalShipment, buffer: ArrayBuffer) {
  const { book, layout, byCode } = await openShipmentTemplate(shipment, buffer);
  const { columns, sheet, rows } = layout;
  const data = ozonCargoRows(shipment).map(({ carton, item, sellerSku, barcode }) => {
    const originals = byCode.get(carton.code)!;
    const exact = originals.find((row) => {
      const sku = identifier(get(row, columns.sku));
      const code = identifier(get(row, columns.barcode));
      return sku ? catalogKey(sku) === catalogKey(sellerSku) && (!code || code === barcode) : code === barcode;
    });
    const source = exact ?? originals[0];
    const values: ExcelJS.CellValue[] = [];
    if (exact) {
      source.eachCell((cell, index) => { values[index] = cell.value; });
    } else {
      for (const field of ["id", "code", "type", "cluster", "number"] as const) {
        const column = columns[field];
        if (column) values[column] = source.getCell(column).value;
      }
    }
    if (columns.sku) values[columns.sku] = sellerSku;
    if (columns.barcode) values[columns.barcode] = barcode;
    if (columns.id) values[columns.id] = carton.code;
    if (columns.code) {
      values[columns.code] = layout.codeKind === "barcode" ? carton.code
        : identifier(source.getCell(columns.code)) || null;
    }
    values[columns.qty!] = item.qty;
    if (columns.expiry) values[columns.expiry] = item.expiry ?? null;
    else if (item.expiry) throw Error("В шаблоне Ozon нет колонки для срока годности.");
    if (columns.zone) {
      const verified = exact?.getCell(columns.zone).text.trim();
      values[columns.zone] = item.zone ?? OZON_PLACEMENT_ZONES.find((zone) =>
        verified && catalogKey(zone) === catalogKey(verified)) ?? null;
    }
    return values;
  });
  const last = rows[rows.length - 1].row.number;
  const oldCount = last - layout.header;
  if (data.length > oldCount) sheet.insertRows(last + 1, Array.from({ length: data.length - oldCount }, () => []));
  for (let index = 0; index < Math.max(oldCount, data.length); index++) {
    const target = sheet.getRow(layout.header + index + 1);
    target.eachCell((cell) => { cell.value = null; });
    data[index]?.forEach((value, col) => {
      const cell = target.getCell(col);
      cell.value = value;
      if (typeof value === "string") cell.numFmt = "@";
    });
  }
  sheet.autoFilter = undefined;
  return book;
}

export async function ozonExternalWorkbook(shipment: WbExternalShipment, kind: "products" | "cargo", templateBuffer?: ArrayBuffer) {
  if (kind === "products") {
    const products = shipment.lines.map(({ sellerSku, sku, title, qty }) => {
      if (!sellerSku) throw Error(`Проверьте артикул продавца Ozon в справочнике для ${sku}.`);
      return { sku: sellerSku, name: title ?? "", qty };
    });
    return writeOzonProductsWorkbook(shipment.createdAt, products);
  }
  if (templateBuffer) return fillOzonExternalTemplate(shipment, templateBuffer);
  const data = ozonCargoRows(shipment);
  if (data.some(({ carton }) => carton.codeKind === "cargoId"))
    throw Error("Выберите исходный шаблон Ozon для выгрузки состава с ID грузомест.");
  return writeOzonCargoWorkbook(shipment.createdAt, data.map(({ carton, item, sellerSku, barcode }) => {
    if (!item.zone) throw Error(`Укажите зону размещения товара ${item.sku} в грузоместе ${carton.code}.`);
    return [barcode, sellerSku, item.qty, item.zone, item.expiry ?? null, carton.code, "Коробка"];
  }));
}

export async function downloadOzonExternalShipment(
  shipment: WbExternalShipment,
  kind: "products" | "cargo",
  templateBuffer?: ArrayBuffer,
) {
  const title = kind === "products" ? "Товары" : "Состав грузомест";
  const destination = shipment.destination.replace(/[<>:"/\\|?*]/gu, " ").trim().slice(0, 100);
  const book = await ozonExternalWorkbook(shipment, kind, templateBuffer);
  return downloadWorkbook(book, `Ozon — ${title} — ${destination} — магазин ${shipment.store}.xlsx`);
}
