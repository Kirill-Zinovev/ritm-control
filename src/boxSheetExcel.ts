import ExcelJS from "exceljs";
import { areaForSheets, squareMetersPerSheet } from "./boxSheetArea";
import { downloadWorkbook } from "./warehouseExcel";

type SheetCounts = {
  acrylicFbs: number;
  acrylicFbo: number;
  petFbs: number;
  petFbo: number;
};

export type BoxSheetExcelEntry = SheetCounts & {
  date: string;
  employeeId: string;
  employee: string;
};

const staffOrder = new Intl.Collator("ru-RU");
const dateColumn = { header: "Дата", width: 20, style: { numFmt: "dd.mm.yyyy" } };
const employeeColumn = { header: "Сотрудник", width: 30 };
const sheetColumn = (header: string) => ({ header, width: 18, style: { numFmt: "#,##0" } });
const areaColumn = (header: string) => ({ header, width: 18, style: { numFmt: "#,##0.00" } });
const totalColumns = [sheetColumn("Всего листов"), areaColumn("Всего, м²")];

const detailTypes = [
  { mode: "FBS", material: "acrylic", label: "Акрил", field: "acrylicFbs" },
  { mode: "FBS", material: "pet", label: "ПЭТ", field: "petFbs" },
  { mode: "FBO", material: "acrylic", label: "Акрил", field: "acrylicFbo" },
  { mode: "FBO", material: "pet", label: "ПЭТ", field: "petFbo" },
] as const;

function excelDate(day: string): Date {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error("Проверьте даты отчёта.");
  }
  return date;
}

function emptyCounts(): SheetCounts {
  return { acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 };
}

function addCounts(total: SheetCounts, row: SheetCounts) {
  total.acrylicFbs += row.acrylicFbs;
  total.acrylicFbo += row.acrylicFbo;
  total.petFbs += row.petFbs;
  total.petFbo += row.petFbo;
}

const roundArea = (area: number) => Math.round(area * 100) / 100;

function totalsByMaterial(counts: SheetCounts) {
  const acrylic = counts.acrylicFbs + counts.acrylicFbo;
  const pet = counts.petFbs + counts.petFbo;
  const acrylicArea = areaForSheets(acrylic, "acrylic");
  const petArea = areaForSheets(pet, "pet");
  return [
    acrylic, roundArea(acrylicArea), pet, roundArea(petArea),
    acrylic + pet, roundArea(acrylicArea + petArea),
  ];
}

function totalsByMode(counts: SheetCounts) {
  const fbs = counts.acrylicFbs + counts.petFbs;
  const fbo = counts.acrylicFbo + counts.petFbo;
  const fbsArea = areaForSheets(counts.acrylicFbs, "acrylic") + areaForSheets(counts.petFbs, "pet");
  const fboArea = areaForSheets(counts.acrylicFbo, "acrylic") + areaForSheets(counts.petFbo, "pet");
  return [
    fbs, roundArea(fbsArea), fbo, roundArea(fboArea),
    fbs + fbo, roundArea(fbsArea + fboArea),
  ];
}

function reportSheet(
  workbook: ExcelJS.Workbook,
  title: string,
  columns: Array<Partial<ExcelJS.Column>>,
): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(title, {
    views: [{ state: "frozen", ySplit: 1, showGridLines: false }],
    properties: { defaultRowHeight: 18 },
  });
  sheet.columns = columns;
  const header = sheet.getRow(1);
  header.height = 25;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF172E49" } };
    cell.alignment = { vertical: "middle" };
  });
  return sheet;
}

function finishTable(sheet: ExcelJS.Worksheet, totals?: Array<string | number | null>) {
  if (sheet.rowCount > 1) {
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: sheet.rowCount, column: sheet.columnCount },
    };
  }
  if (!totals) return;
  const footer = sheet.addRow(totals);
  footer.height = 22;
  footer.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8F1F4" } };
    cell.alignment = { vertical: "middle" };
  });
}

export function buildBoxSheetWorkbook(
  entries: readonly BoxSheetExcelEntry[],
  from: string,
  to: string,
): ExcelJS.Workbook {
  const firstDay = excelDate(from);
  const lastDay = excelDate(to);
  if (firstDay > lastDay) throw new Error("Дата начала позже даты окончания.");

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "РИТМ";

  const byEmployee = reportSheet(workbook, "По сотрудникам", [
    dateColumn, employeeColumn,
    sheetColumn("Акрил, листы"), areaColumn("Акрил, м²"),
    sheetColumn("ПЭТ, листы"), areaColumn("ПЭТ, м²"),
    ...totalColumns,
  ]);
  const byDay = reportSheet(workbook, "По дням", [
    dateColumn,
    sheetColumn("FBS, листы"), areaColumn("FBS, м²"),
    sheetColumn("FBO, листы"), areaColumn("FBO, м²"),
    ...totalColumns,
    { header: "Записи", width: 23 },
  ]);
  const byMaterial = reportSheet(workbook, "По материалам", [
    dateColumn, employeeColumn, { header: "Режим", width: 13 },
    { header: "Материал", width: 16 },
    sheetColumn("Листы"), areaColumn("м² на лист"), areaColumn("Площадь, м²"),
  ]);

  const orderedEntries = [...entries].sort((a, b) =>
    a.date.localeCompare(b.date) || staffOrder.compare(a.employee, b.employee) ||
    a.employeeId.localeCompare(b.employeeId),
  );
  const allCounts = emptyCounts();
  const countsPerDay = new Map<string, SheetCounts>();
  const recordKeys = new Set<string>();
  for (const entry of orderedEntries) {
    const date = excelDate(entry.date);
    if (date < firstDay || date > lastDay) {
      throw new Error("В отчёте найдена запись вне выбранного периода.");
    }
    const recordKey = JSON.stringify([entry.date, entry.employeeId]);
    if (recordKeys.has(recordKey)) throw new Error("В отчёте найдены повторяющиеся записи.");
    recordKeys.add(recordKey);

    byEmployee.addRow([date, entry.employee, ...totalsByMaterial(entry)]);
    for (const { mode, material, label, field } of detailTypes) {
      const sheets = entry[field];
      byMaterial.addRow([
        date, entry.employee, mode, label, sheets,
        squareMetersPerSheet[material], roundArea(areaForSheets(sheets, material)),
      ]);
    }
    addCounts(allCounts, entry);
    const dayCounts = countsPerDay.get(entry.date) ?? emptyCounts();
    addCounts(dayCounts, entry);
    countsPerDay.set(entry.date, dayCounts);
  }

  const day = new Date(firstDay.getTime());
  while (day <= lastDay) {
    const counts = countsPerDay.get(day.toISOString().slice(0, 10));
    const date = new Date(day.getTime());
    byDay.addRow(counts
      ? [date, ...totalsByMode(counts)]
      : [date, null, null, null, null, null, null, "Нет записей"]);
    day.setUTCDate(day.getUTCDate() + 1);
  }

  finishTable(byEmployee, entries.length ? ["Итого за период", null, ...totalsByMaterial(allCounts)] : undefined);
  finishTable(byDay, entries.length ? ["Итого по записям", ...totalsByMode(allCounts)] : undefined);
  finishTable(byMaterial);
  return workbook;
}

export async function downloadBoxSheetExcel(
  entries: readonly BoxSheetExcelEntry[],
  from: string,
  to: string,
): Promise<void> {
  await downloadWorkbook(buildBoxSheetWorkbook(entries, from, to), `РИТМ-Бокс-листы-${from}_${to}.xlsx`);
}
