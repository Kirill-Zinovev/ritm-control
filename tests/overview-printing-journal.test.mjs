import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

let server, OverviewDashboard, BoxPrintingStats, BoxFbsFboSummary, BoxFboSupplyOverview, printingWorkView, periodStart;
before(async () => {
  server = await createServer({ configFile: false, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ OverviewDashboard } = await server.ssrLoadModule("/src/OverviewDashboard.tsx"));
  ({ BoxPrintingStats } = await server.ssrLoadModule("/src/BoxPrintingStats.tsx"));
  ({ BoxFbsFboSummary, BoxFboSupplyOverview } = await server.ssrLoadModule("/src/BoxFbsFboStats.tsx"));
  ({ periodStart } = await server.ssrLoadModule("/src/model.ts"));
  ({ printingWorkView } = await server.ssrLoadModule("/src/livePrinting.ts"));
});
after(async () => { await server?.close(); });

const day = "2026-11-30";
const archived = { id: "journal:roll-printing:a", date: day, article: "TEST", employee: "Тест",
  area: 2, quantity: 2, roll: "R1", spreadsheetId: "source", sheetId: 1 };
const live = { events: [archived], sheets: [], supplies: [], issues: [] };
function areaMetric(liveData, printEvents, pending = false, boxPrintEvents) {
  const html = renderToStaticMarkup(createElement(OverviewDashboard, { live: liveData, printEvents,
    boxPrintEvents, printJournalPending: pending, assembly: null, liveError: "", assemblyError: "",
    date: day, period: "day", go() {} }));
  const metric = html.match(/Напечатано за день<\/span><strong>([^<]*)<\/strong><small>([^<]*)<\/small>/u);
  assert.ok(metric, "The manager can see the printed-area total");
  return metric.slice(1);
}

test("overview counts the archived and new roll work once within the selected day", () => {
  const work = { state: "ready", checkedAt: day, rollCut: [], boxCut: [], boxPrint: [], corrections: 0,
    rollPrint: [
      { ...archived, id: "ritm-print:a:0", nativeReceiptId: "a" },
      { ...archived, id: "ritm-print:b:0", nativeReceiptId: "b", area: 3, quantity: 3 },
      { ...archived, id: "other-day", date: "2026-11-29", area: 10 },
    ] };
  const report = printingWorkView(live, work);
  assert.deepEqual(areaMetric(live, report.events), ["5,0 м²", "По журналу печати"]);
});

test("an automatic archive event matches one local credit on the same physical roll", () => {
  const legacyStock = { ...archived, id: "journal:stock-roll:AUTO_PRINT_roll-1", sourceId: "roll-printing", area: 15.6996 };
  const mirror = { ...legacyStock, id: "ritm-print:receipt:0", nativeReceiptId: "receipt", nativeRollId: "roll-1",
    area: 15.699600000000002 };
  const separate = [
    { ...mirror, id: "different-roll", nativeRollId: "roll-2" },
    { ...mirror, id: "different-order", sheetId: 2 },
    { ...mirror, id: "different-area", area: 15.71 },
    { ...mirror, id: "different-date", date: "2026-11-29" },
  ];
  const work = { state: "ready", checkedAt: day, rollCut: [], boxCut: [], boxPrint: [], corrections: 0,
    rollPrint: [mirror, ...separate] };
  assert.deepEqual(printingWorkView({ ...live, events: [legacyStock] }, work).events, [legacyStock, ...separate]);
  const replay = { ...mirror, id: "second-fact" };
  assert.deepEqual(printingWorkView({ ...live, events: [legacyStock] }, { ...work, rollPrint: [mirror, replay] }).events,
    [legacyStock, replay]);
});

test("overview distinguishes a partial journal from a confirmed zero", () => {
  assert.deepEqual(areaMetric(live, [archived], true), ["2,0 м²", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric(live, [], true), ["—", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric(live, []), ["0,0 м²", "По журналу печати"]);
});

test("overview includes the Box journal in the period total and labels missing areas", () => {
  const box = { id: "box-print-b", date: day, area: 4 };
  const report = { ...live, boxPrinting: { events: [box] } };
  assert.deepEqual(areaMetric(report, [archived]), ["6,0 м²", "По журналу печати"]);
  assert.deepEqual(areaMetric(report, [archived], false, [
    { ...box, area: 7 }, { ...box, date: "2026-11-29", area: 50 },
  ]), ["9,0 м²", "По журналу печати"]);
  assert.deepEqual(areaMetric(report, [archived], false, [{ ...box, area: null }]),
    ["2,0 м²", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric(report, [], false, [{ ...box, area: null }]),
    ["—", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric({ ...report, stale: true }, [archived]),
    ["6,0 м²", "По доступным записям журнала"]);
});

test("the office Box report keeps journal metrics and local links without sheet-only panels", () => {
  const spreadsheetId = "fixture_box_spreadsheet";
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=1`;
  const event = {
    id: "box-cut-missing", areaOrigin: "journal", date: day, employee: "Роман",
    shipment: "OZON Поставка", article: "BX0001.A0001", sheetId: 1, spreadsheetId,
    quantity: 20, area: null, sheets: null, journalUrl: sheetUrl,
  };
  const props = {
    date: day, period: "day", supplyFilter: "all",
    value: {
      boxPrinting: { status: "available", cutEvents: [event], events: [{ ...event, id: "box-print", area: 5 }] },
      supplies: [{ sourceId: "box-printing", sheetId: 1, article: event.article, spreadsheetId,
        areaKnown: false, shop: "1", shopCatalogStatus: "matched" }],
      boxSheetReport: { status: "available", total: 14, entered: 1, rows: [
        { sheetId: 1, count: 14, name: event.shipment, url: sheetUrl },
      ] },
    },
  };
  const local = renderToStaticMarkup(createElement(BoxPrintingStats, { ...props, localProduction: true, liveSheetReport: true }));
  assert.doesNotMatch(local, /Фактически листов|FBS листы|docs\.google\.com|chatgpt\.site/);
  assert.match(local, /Площадь печати<\/span><strong>5,00 м²/);
  assert.match(local, /Записи без площади/);
  assert.match(local, /href="https:\/\/zzz:8673\/box"/);
  assert.match(local, /href="https:\/\/zzz:8672\/\?view=catalog&amp;catalog_q=BX0001\.A0001/);

  const hosted = renderToStaticMarkup(createElement(BoxPrintingStats, props));
  assert.match(hosted, /Фактически листов/);
  assert.match(hosted, /FBS листы/);
  assert.ok(hosted.includes(sheetUrl));
});

test("the Box FBS/FBO report matches the mockup totals and distinguishes zero from absent data", () => {
  const summary = entries => renderToStaticMarkup(createElement(BoxFbsFboSummary, { entries }));
  const populated = summary([
    { acrylicFbs: 120, acrylicFbo: 80, petFbs: 45, petFbo: 30 },
    { acrylicFbs: 40, acrylicFbo: 25, petFbs: 30, petFbo: 25 },
  ]);
  assert.match(populated, /<dt>FBS<\/dt><dd>235 листов/);
  assert.match(populated, /<dt>FBO<\/dt><dd>160 листов/);
  assert.match(populated, /<dt>Общая площадь<\/dt><dd>157,60 м²/);
  assert.match(populated, /Акрил<\/th><td>160<small class="box-material-area">51,20 м²<\/small><\/td><td>105<small class="box-material-area">33,60 м²/);
  assert.match(populated, /ПЭТ<\/th><td>75<small class="box-material-area">42,00 м²<\/small><\/td><td>55<small class="box-material-area">30,80 м²/);
  assert.match(populated, /Всего 395 листов/);
  assert.match(summary([{ acrylicFbs: 29, acrylicFbo: 0, petFbs: 89, petFbo: 0 }]), /<dt>Общая площадь<\/dt><dd>59,12 м²/);
  assert.match(summary([{ acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 }]), /Всего 0 листов/);
  assert.match(summary([{ acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 }]), /<dt>Общая площадь<\/dt><dd>0,00 м²/);
  assert.match(summary([]), /За выбранный период записей нет/);
  assert.match(summary(null), /Загружаем листы FBS\/FBO/);
  const unavailable = renderToStaticMarkup(createElement(BoxFbsFboSummary, { entries: null, failed: true }));
  assert.match(unavailable, /Не удалось загрузить листы/);
  assert.doesNotMatch(unavailable, /Всего 0/);
  assert.doesNotMatch(unavailable, /Общая площадь/);
});

test("the Box sheets report follows the same work-day, week, and month start boundaries", () => {
  assert.equal(periodStart("2026-12-02", "day"), "2026-12-02");
  assert.equal(periodStart("2026-12-02", "week"), "2026-11-30");
  assert.equal(periodStart("2026-12-07", "week"), "2026-12-07");
  assert.equal(periodStart("2026-12-02", "month"), "2026-12-01");
});

test("the supply table keeps FBO and completed articles while collapsing the supply and FBS/FBO details", () => {
  const entries = [{ acrylicFbs: 14, acrylicFbo: 36, petFbs: 10, petFbo: 20 }];
  const supplyReport = { unallocated: { acrylic: 8, pet: 5 }, supplies: [{
    id: "RITM_LOCAL_D1_BOX_PRINTING:8", name: "OZON Москва", market: "OZON",
    plan: { acrylic: 48, pet: 12 }, actual: { acrylic: 18, pet: 14 }, periodActual: { acrylic: 18, pet: 9 },
    articles: [{ rowId: "row-1", article: "AK0010.A0042", material: "acrylic", quantity: 80, completed: true },
      { rowId: "row-2", article: "PE0002.A0014", material: null, quantity: 120, completed: false }],
  }] };
  const result = renderToStaticMarkup(createElement(BoxFboSupplyOverview, { entries, supplyReport, period: "week" }));
  assert.match(result, /FBO за период/);
  assert.match(result, /Акрил<\/dt><dd>36 листов<small class="box-material-area">11,52 м²/);
  assert.match(result, /ПЭТ<\/dt><dd>20 листов<small class="box-material-area">11,20 м²/);
  assert.match(result, /<span>18<\/span> \/ 48<small class="box-material-area">5,76 м²/);
  assert.match(result, /<span>14<\/span> \/ 12<small class="box-material-area">7,84 м²/);
  assert.match(result, /ПЭТ 9 листов \(5,04 м²\)/);
  assert.match(result, /Без распределения<\/dt><dd>13 листов/);
  assert.match(result, /class="fbo-supply-summary" aria-expanded="false"/);
  assert.match(result, /class="fbo-supply-toggle" aria-expanded="false"/);
  assert.match(result, /class="fbo-supply-detail-row" hidden=""/);
  assert.match(result, /Завершено за период<\/th>/);
  assert.match(result, /fbo-supply-completed"><strong>1<\/strong> арт\./);
  assert.match(result, /Осталось 30 листов/);
  assert.match(result, /Перерасход 2 листа/);
  assert.match(result, /Материал не указан/);
});
