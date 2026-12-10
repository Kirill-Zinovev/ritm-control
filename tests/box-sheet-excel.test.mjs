import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import ExcelJS from "exceljs";
import { createServer } from "vite";

let server, buildBoxSheetWorkbook;
before(async () => {
  server = await createServer({
    configFile: false,
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  ({ buildBoxSheetWorkbook } = await server.ssrLoadModule("/src/boxSheetExcel.ts"));
});
after(async () => { await server?.close(); });

const counts = { acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 };
const entries = [
  { ...counts, date: "2026-12-10", employeeId: "private-four", employee: "Ольга", acrylicFbs: 29, petFbs: 89 },
  { ...counts, date: "2026-12-08", employeeId: "private-three", employee: "Анна" },
  { ...counts, date: "2026-12-07", employeeId: "private-two", employee: "Анна", acrylicFbo: 1, petFbo: 2 },
  { ...counts, date: "2026-12-07", employeeId: "private-one", employee: "Анна", acrylicFbs: 2, petFbs: 3 },
];

test("Box Excel retains the employee and date columns, native values, and matching totals", async () => {
  const result = buildBoxSheetWorkbook(entries, "2026-12-07", "2026-12-10");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await result.xlsx.writeBuffer());
  assert.deepEqual(book.worksheets.map(sheet => sheet.name), ["По сотрудникам", "По дням", "По материалам"]);
  const employees = book.getWorksheet("По сотрудникам");
  const days = book.getWorksheet("По дням");
  const materials = book.getWorksheet("По материалам");

  assert.deepEqual(employees.getRow(1).values.slice(1, 3), ["Дата", "Сотрудник"]);
  assert.equal(employees.getCell("A2").value.toISOString(), "2026-12-07T00:00:00.000Z");
  assert.equal(employees.getCell("A2").numFmt, "dd.mm.yyyy");
  assert.deepEqual(employees.getRow(2).values.slice(2), ["Анна", 2, 0.64, 3, 1.68, 5, 2.32]);
  assert.deepEqual(employees.getRow(3).values.slice(2), ["Анна", 1, 0.32, 2, 1.12, 3, 1.44]);
  assert.deepEqual(employees.getRow(5).values.slice(2), ["Ольга", 29, 9.28, 89, 49.84, 118, 59.12]);
  assert.equal(employees.getCell("H5").numFmt, "#,##0.00");
  assert.equal(employees.autoFilter, "A1:H5");
  assert.equal(employees.views[0].ySplit, 1);
  assert.doesNotMatch(JSON.stringify(book.worksheets.map(sheet => sheet.getSheetValues())), /private-/u);

  assert.deepEqual(days.getRow(2).values.slice(2), [5, 2.32, 3, 1.44, 8, 3.76]);
  assert.deepEqual(days.getRow(3).values.slice(2), [0, 0, 0, 0, 0, 0]);
  assert.equal(days.getCell("B4").value, null);
  assert.equal(days.getCell("G4").value, null);
  assert.equal(days.getCell("H4").value, "Нет записей");
  assert.deepEqual(days.getRow(5).values.slice(2), [118, 59.12, 0, 0, 118, 59.12]);
  assert.equal(days.getCell("F6").value, 126);
  assert.equal(days.getCell("G6").value, 62.88);
  assert.equal(employees.getCell("H6").value, days.getCell("G6").value);

  assert.deepEqual(materials.getRow(1).values.slice(1, 5), ["Дата", "Сотрудник", "Режим", "Материал"]);
  assert.equal(materials.autoFilter, "A1:G17");
  const materialRows = materials.getSheetValues().slice(2);
  assert.equal(materialRows.reduce((total, row) => total + row[5], 0), 126);
  assert.equal(Math.round(materialRows.reduce((total, row) => total + row[7], 0) * 100), 6288);
});

test("Box Excel rejects duplicate or out-of-period work and marks an empty range accurately", () => {
  assert.throws(() => buildBoxSheetWorkbook([entries[0], entries[0]], "2026-12-10", "2026-12-10"), /повторяющиеся/u);
  assert.throws(() => buildBoxSheetWorkbook([entries[0]], "2026-12-07", "2026-12-09"), /вне выбранного периода/u);
  assert.throws(() => buildBoxSheetWorkbook([], "2026-02-31", "2026-03-02"), /даты отчёта/u);

  const empty = buildBoxSheetWorkbook([], "2026-12-07", "2026-12-07");
  const day = empty.getWorksheet("По дням");
  assert.equal(day.getCell("B2").value, null);
  assert.equal(day.getCell("H2").value, "Нет записей");
  assert.equal(day.rowCount, 2);
  assert.equal(empty.getWorksheet("По сотрудникам").rowCount, 1);
});
