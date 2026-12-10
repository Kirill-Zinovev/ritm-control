import assert from "node:assert/strict";
import test from "node:test";
import { projectD1PrintingWork, readD1PrintingWork } from "../worker/cloud/printingD1Work.js";
import { cloudApi } from "../worker/cloud/runtime.js";

const key = "d".repeat(64);
const roll = { id: "work-a:0", receiptId: "work-a", supplyId: "sample-rolling-printing-123:21",
  supplyName: "Поставка", rowId: "position-a", article: "SKU-1", at: "2026-11-29T22:01:00.000Z",
  department: "roll", operation: "cut", employee: "лукман", pieces: 4, area: 0.31, sheets: null };
const box = { ...roll, id: "work-b:0", receiptId: "work-b", article: "SKU-2", operation: "print",
  department: "box", employee: "Печатник", sheets: 0.5, pieces: 1, area: null };
const correction = { ...box, id: "work-c:0", receiptId: "work-c", correction: true, pieces: -1, employee: null };

test("recorded area and employee follow each operation, and corrections do not earn output", () => {
  const work = projectD1PrintingWork([roll, roll, box, correction]);
  assert.deepEqual(work.rollCut.map(({ employee, date, quantity, area }) => ({ employee, date, quantity, area })),
    [{ employee: "Лукман", date: "2026-11-30", quantity: 4, area: 0.31 }]);
  assert.deepEqual(work.boxPrint.map(({ employee, quantity, area, sheets }) => ({ employee, quantity, area, sheets })),
    [{ employee: "Печатник", quantity: 1, area: null, sheets: 0.5 }]);
  assert.equal(work.corrections, 1);
});

test("month snapshots resume a verified cursor and retain confirmed data after an invalid response", async () => {
  let time = Date.parse("2026-11-30T12:00:00Z");
  const snapshots = new Map();
  const store = { now: () => time, snapshot: async key => snapshots.get(key),
    acquire: async name => ({ name }), release: async () => {},
    saveSnapshot: async (name, value, lease, at) => {
      assert.equal(name, lease.name);
      snapshots.set(name, { value, at });
    } };
  const bindings = { RITM_PRINTING_D1_WORK_KEY: key };
  const end = "3:" + Number.MAX_SAFE_INTEGER;
  const fetcher = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/api/reporting/printing-work");
    assert.equal(url.searchParams.get("month"), "2026-11");
    assert.equal(options.headers.Authorization, "Bearer " + key);
    if (url.searchParams.get("after") === "0:0")
      return Response.json({ schemaVersion: 1, through: 3, next: "1:0", complete: false, work: [roll] });
    assert.equal(url.searchParams.get("after"), "1:0");
    assert.equal(url.searchParams.get("through"), "3");
    return Response.json({ schemaVersion: 1, through: 3, next: end, complete: true, work: [box, correction] });
  };
  const result = await readD1PrintingWork(bindings, store, "2026-11", fetcher);
  assert.equal(result.state, "ready");
  assert.equal(result.rollCut[0].area, 0.31);
  assert.equal(result.boxPrint.length, 1);
  time += 9_000;
  const stale = await readD1PrintingWork(bindings, store, "2026-11", async input => {
    assert.equal(new URL(input).searchParams.get("after"), end);
    return Response.json({ schemaVersion: 1, through: 0, next: "0:0", complete: true, work: [] });
  });
  assert.equal(stale.state, "stale");
  assert.deepEqual(stale.rollCut, result.rollCut);
  assert.equal(stale.checkedAt, result.checkedAt);
});

const officeOwner = "fixture-box-owner";
const office = { RITM_LOCAL_D1_PRODUCTION: "true", RITM_OWNER_USER_IDS: officeOwner, RITM_PRINTING_D1_WORK_KEY: key };
const fbsApi = (range, fetcher, { bindings = office, signedIn = true } = {}) => cloudApi(
  new Request(`https://zzz.test/api/printing?view=fbs-fbo&${new URLSearchParams(range)}`, {
    headers: signedIn ? { "oai-authenticated-user-id": officeOwner } : {},
  }), bindings, undefined, { fetcher },
);
const crossingWeek = { from: "2026-11-30", to: "2026-12-02" };
const firstDay = { date: "2026-11-30", acrylicFbs: 120, acrylicFbo: 80, petFbs: 45, petFbo: 30 };
const secondDay = { date: "2026-12-02", acrylicFbs: 40, acrylicFbo: 25, petFbs: 30, petFbo: 25 };

test("the local FBS/FBO report reads both sides of a month boundary and projects only totals data", async () => {
  const result = await fbsApi(crossingWeek, async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://ritm-print-d1.zinovevkirill234.chatgpt.site");
    assert.equal(url.pathname, "/api/reporting/printing-work");
    assert.deepEqual(Object.fromEntries(url.searchParams), { report: "fbs-fbo", ...crossingWeek });
    assert.equal(options.headers.Authorization, "Bearer " + key);
    assert.equal(options.redirect, "manual");
    return Response.json({ entries: [
      { ...firstDay, employeeId: "employee-one", employee: "Артём", revision: 1 },
      { ...secondDay, employeeId: "employee-two", employee: "Роман", revision: 2 },
    ] });
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { entries: [firstDay, secondDay] });
  assert.equal(result.headers.get("cache-control"), "no-store");
});

test("FBS/FBO preserves legacy shipments without a marketplace and rejects malformed marketplace values", async () => {
  const supply = {
    id: "sample-legacy-box-supply:21", name: "Ручная поставка", market: "",
    plan: { acrylic: 48, pet: 24 }, actual: { acrylic: 18, pet: 9 },
    periodActual: { acrylic: 18, pet: 9 }, articles: [],
  };
  const unallocated = { acrylic: 62, pet: 21 };
  const report = market => fbsApi(crossingWeek, async () => Response.json({
    entries: [{ ...firstDay, employeeId: "employee-one" }],
    supplyReport: { unallocated, supplies: [{ ...supply, market }] },
  }));
  const result = await report("");
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { entries: [firstDay], supplyReport: { unallocated, supplies: [supply] } });
  for (const invalid of [undefined, null, 123, " ", "X".repeat(41)]) {
    assert.equal((await report(invalid)).status, 503);
  }
});

test("the FBS/FBO export returns the saved employee and counts for each worker-day", async () => {
  const workerDay = { ...firstDay, employeeId: "employee-one", employee: "Артём" };
  const range = { ...crossingWeek, export: "1" };
  let outbound = 0;
  const response = async () => {
    outbound++;
    return Response.json({ entries: [{ ...workerDay, revision: 1 }], supplyReport: { supplies: [] } });
  };
  assert.equal((await fbsApi(range, response, { signedIn: false })).status, 401);
  assert.equal(outbound, 0);
  const result = await fbsApi(range, response);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { entries: [workerDay] });
  const missingEmployee = await fbsApi(range, async () => Response.json({
    entries: [{ ...workerDay, employee: "" }],
  }));
  assert.equal(missingEmployee.status, 503);
});

test("FBS/FBO is scoped to the local workspace, signed-in accounts and real calendar dates", async () => {
  let outbound = 0;
  const fetcher = async () => { outbound++; return Response.json({ entries: [] }); };
  assert.equal((await fbsApi(crossingWeek, fetcher, { signedIn: false })).status, 401);
  assert.equal((await fbsApi(crossingWeek, fetcher, { bindings: { ...office, RITM_LOCAL_D1_PRODUCTION: "false" } })).status, 503);
  for (const range of [{ ...crossingWeek, to: "2026-02-29" }, { ...crossingWeek, from: "2026-10-28" },
    { ...crossingWeek, from: "2026-12-03" }]) {
    assert.equal((await fbsApi(range, fetcher)).status, 400);
  }
  assert.equal(outbound, 0);
  assert.deepEqual(await (await fbsApi({ from: "2026-12-02", to: "2026-12-02" }, fetcher)).json(), { entries: [] });
  assert.equal(outbound, 1);
});

test("an unavailable FBS/FBO source or duplicate worker-day never becomes a zero or inflated total", async () => {
  const one = { ...firstDay, employeeId: "employee-one" };
  for (const source of [new Response(null, { status: 503 }), Response.json({ entries: [one, one] }),
    Response.json({ entries: [{ ...one, petFbo: 0.5 }] }),
    Response.json({ entries: [{ ...one, date: "2026-11-29" }] })]) {
    const result = await fbsApi(crossingWeek, async () => source);
    assert.equal(result.status, 503);
    const body = await result.json();
    assert.equal(body.error, "printing_fbs_fbo_unavailable");
    assert.equal(body.entries, undefined);
  }
});
