import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

let server, OverviewDashboard, printingWorkView;
before(async () => {
  server = await createServer({ configFile: false, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ OverviewDashboard } = await server.ssrLoadModule("/src/OverviewDashboard.tsx"));
  ({ printingWorkView } = await server.ssrLoadModule("/src/livePrinting.ts"));
});
after(async () => { await server?.close(); });

const day = "2026-11-30";
const archived = { id: "journal:roll-printing:a", date: day, article: "TEST", employee: "Тест",
  area: 2, quantity: 2, roll: "R1", spreadsheetId: "source", sheetId: 1 };
const live = { events: [archived], sheets: [], supplies: [], issues: [] };
function areaMetric(liveData, printEvents, pending = false) {
  const html = renderToStaticMarkup(createElement(OverviewDashboard, { live: liveData, printEvents,
    printJournalPending: pending, assembly: null, liveError: "", assemblyError: "", date: day, period: "day", go() {} }));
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

test("overview distinguishes a partial journal from a confirmed zero", () => {
  assert.deepEqual(areaMetric(live, [archived], true), ["2,0 м²", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric(live, [], true), ["—", "По доступным записям журнала"]);
  assert.deepEqual(areaMetric(live, []), ["0,0 м²", "По журналу печати"]);
});
