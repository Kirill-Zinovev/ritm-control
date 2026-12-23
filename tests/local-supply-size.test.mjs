import assert from "node:assert/strict";
import test from "node:test";
import { projectLocalCatalogRoutes, localSupplySizeKind } from "../worker/cloud/localCatalogRouteProjection.mjs";
import { syncLocalCatalogGeometry } from "../worker/cloud/localCatalogRouteTick.mjs";
import { runLocalSupplySizes } from "../worker/cloud/localSupplySizes.mjs";
import { createLocalCatalogGeometryReport } from "../worker/cloud/localCatalogGeometryReport.mjs";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const row = { supplyId: "RITM_LOCAL_D1_ROLL_PRINTING:10", rowId: "10::sample:5", rawUid: "sample",
  supplyName: "WB магазин 1", department: "roll", market: "WB", article: "SAMPLE.A0001", plan: 18,
  machine: "2-GO", extension: "CBI", catalogStore: "1", revision: 3, size: "22×16",
  areaPerPiece: 0.0352, sheetsInProduct: 1 };

function setup(t, overrides = {}) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  let now = Date.parse("2026-12-08T09:00:00.000Z");
  const store = new CloudStore(db, { now: () => now });
  const result = { scans: 0, intents: [], recovered: 0 };
  const options = {
    readCatalog: async (_bindings, market, articles, _fetcher, flags) => {
      assert.equal(market, "WB");
      assert.deepEqual(articles, [row.article]);
      assert.equal(flags.includeSizeEdits, true);
      const matching = { store: "1", article: row.article, machine: "2-GO", printExtension: "CBI",
        size: "22x30", sheetsPerUnit: "5", sizeEditedAt: result.sizeEditedAt };
      return [{ ...matching, ...overrides.catalog }, ...(overrides.duplicate ? [matching] : [])];
    },
    sendPrinting: async (_bindings, action, input) => {
      if (action === "route-geometry-candidates") {
        result.scans++;
        return { rows: [result.savedRow ?? overrides.row ?? row] };
      }
      const { intent } = input;
      if (action === "route-cancel") {
        assert.deepEqual(intent, result.intents[0]);
        result.recovered++;
        return { result: { status: "already-applied", operationId: intent.operationId, targetRowId: row.rowId } };
      }
      assert.equal(action, "route-apply");
      result.intents.push(intent);
      if (overrides.started) return { result: { status: "source-work-exists", operationId: intent.operationId } };
      result.savedRow = { ...row, size: intent.target.row.size, revision: row.revision + 1,
        sheetsInProduct: intent.target.row.sheetsInProduct, areaPerPiece: intent.target.row.areaPerPiece };
      if (overrides.loseResponse) throw new Error("reply lost");
      return { result: { status: "applied", operationId: intent.operationId, targetRowId: row.rowId } };
    },
  };
  return { store, result, tick: async () => {
    now += 121_000;
    return runLocalSupplySizes({}, store, options);
  }, saveSize: (old = false) => {
    result.sizeEditedAt = new Date(now + (old ? -1000 : 1000)).toISOString();
  } };
}

test("a later exact size edit corrects the existing supply row and the Main area after a lost reply", async t => {
  const { tick, saveSize, store, result } = setup(t, { loseResponse: true });
  assert.equal(await tick(), 0);
  saveSize(true);
  assert.equal(await tick(), 0);
  assert.deepEqual(result.intents, []);
  saveSize();
  await assert.rejects(tick(), /reply lost/);
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  const [intent] = result.intents;
  assert.equal(result.intents.length, 1);
  assert.equal(result.recovered, 1);
  assert.equal(intent.geometryOnly, true);
  assert.equal(intent.target.supplyId, row.supplyId);
  assert.equal(intent.target.row.id, row.rowId);
  assert.equal(intent.target.row.rawUid, row.rawUid);
  assert.equal(intent.target.row.plan, 18);
  assert.equal(intent.target.row.size, "22 × 30");
  assert.equal(intent.target.row.sheetsInProduct, 5);
  assert.ok(Math.abs(intent.target.row.areaPerPiece - 0.33) < 1e-9);
  const source = { printingSupplyId: row.supplyId, printingPositionId: row.rowId, rawUid: row.rawUid,
    article: row.article, quantity: row.plan, machine: row.machine, extension: row.extension, shop: row.catalogStore };
  const scope = await store.localProductionScope();
  const [projection] = projectLocalCatalogRoutes([source], scope.operations);
  assert.deepEqual([projection.widthM, projection.heightM, projection.sheetsInProduct], [0.22, 0.3, 5]);
  assert.ok(Math.abs(projection.plannedArea - 5.94) < 1e-9);
  const different = { ...source, shop: "2" };
  assert.deepEqual(projectLocalCatalogRoutes([different], scope.operations), [different]);
});

for (const [label, overrides] of [
  ["a card in a different store", { catalog: { store: "2" } }],
  ["a change to another machine", { catalog: { machine: "XEROX" } }],
  ["ambiguous exact cards", { duplicate: true }],
  ["a row with work started during the update", { started: true }],
]) {
  test(`keeps existing geometry for ${label}`, async t => {
    const { tick, saveSize, store, result } = setup(t, overrides);
    await tick();
    saveSize();
    assert.equal(await tick(), 0);
    const scope = await store.localProductionScope();
    assert.ok([...scope.operations.values()].every(item => item.kind !== localSupplySizeKind || item.value.status === "blocked"));
    assert.equal(result.savedRow, undefined);
  });
}

const missingRoll = { ...row, fillMissing: true, assigned: true, areaPerPiece: null, sheetsInProduct: null };

test("fills an allocated Roll position from an older catalog card with no new size edit", async t => {
  const { tick, result } = setup(t, {
    row: missingRoll,
    catalog: { size: "22×16", sheetsPerUnit: "2" },
  });
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.equal(result.intents.length, 1);
  const [intent] = result.intents;
  assert.equal(intent.geometryOnly, true);
  assert.equal(intent.fillMissing, true);
  assert.equal(intent.target.row.plan, row.plan);
  assert.equal(intent.target.row.sheetsInProduct, 2);
  assert.ok(Math.abs(intent.target.row.areaPerPiece - 0.0704) < 1e-9);
});

test("automatic gap fill leaves conflicting dimensions, sheets and routing for review", async t => {
  for (const [label, job, card] of [
    ["known size", { size: "22×30" }, {}],
    ["known width", { widthM: 0.3 }, {}],
    ["known sheet count", { sheetsInProduct: 3 }, {}],
    ["wrong route", {}, { printExtension: "G" }],
    ["wrong store", {}, { store: "2" }],
  ]) {
    await t.test(label, async t => {
      const { tick, saveSize, result } = setup(t, {
        row: { ...missingRoll, ...job },
        catalog: { size: "22×16", sheetsPerUnit: "2", ...card },
      });
      saveSize();
      assert.equal(await tick(), 0);
      assert.deepEqual(result.intents, []);
    });
  }
});

test("a confirmed saved card reports actual updates and guards for exact Box and Roll lines", async t => {
  const { store } = setup(t);
  const scope = { market: "OZON", store: "1", article: "SAMPLE.A0001(OZ)", size: "22x30",
    sheetsPerUnit: "5", machine: "2-GO", printExtension: "CBI", editRevision: 4 };
  const box = { ...row, market: "OZON", department: "box", article: "SAMPLE.A0001",
    supplyId: "RITM_LOCAL_D1_BOX_PRINTING:11", rowId: "11::box:5", rawUid: "box", started: false, geometryEligible: true };
  const roll = { ...row, market: "OZON", article: "SAMPLE.A0001(OZ)", started: false, geometryEligible: true };
  const foreign = { ...roll, rowId: "12::foreign:5", catalogStore: "2" };
  const started = { ...roll, rowId: "10::started:6", started: true, geometryEligible: false };
  const blocked = { ...roll, rowId: "10::blocked:7", geometryEligible: false };
  const conflict = { ...box, rowId: "11::locked:6", rawUid: "locked" };
  const unaffected = { ...roll, rowId: "10::unchanged:8", size: "22×30", sheetsInProduct: 5, areaPerPiece: 0.33 };
  const positions = [box, roll, foreign, started, blocked, conflict, unaffected];
  const mutations = [];
  let reads = 0;
  const readCatalog = async (_bindings, market, requested) => {
    reads++;
    assert.equal(market, "OZON");
    assert.deepEqual(requested, [scope.article]);
    return [{ ...scope, sheetsPerUnit: "5,0" }, { ...scope, store: "2" }];
  };
  const sendPrinting = async (_bindings, action, input) => {
    if (action === "route-geometry-candidates") {
      assert.deepEqual(input.filter, { market: "OZON", store: "1", article: scope.article, includeStarted: true });
      return { rows: positions };
    }
    assert.equal(action, "route-apply");
    mutations.push(input.intent);
    if (input.intent.source.rowId === conflict.rowId)
      return { result: { status: "geometry-plan-incompatible", operationId: input.intent.operationId } };
    return { result: { status: "applied", operationId: input.intent.operationId, targetRowId: input.intent.source.rowId } };
  };
  const receipt = await syncLocalCatalogGeometry({}, store, scope, { sendPrinting, readCatalog });
  const { jobs, ...totals } = receipt.report;
  assert.deepEqual({ ...receipt, report: totals },
    { ok: true, status: "applied", suppliesUpdated: 2, stockUpdated: 0, report: { updated: 2, started: 1, blocked: 2 } });
  assert.deepEqual(jobs, [
    { kind: "supply", supplyId: box.supplyId, rowId: box.rowId, title: box.supplyName, department: "box", outcome: "updated", article: box.article },
    { kind: "supply", supplyId: roll.supplyId, rowId: roll.rowId, title: roll.supplyName, department: "roll", outcome: "updated", article: roll.article },
    { kind: "supply", supplyId: started.supplyId, rowId: started.rowId, title: started.supplyName, department: "roll", outcome: "started", reason: "work-exists", article: started.article },
    { kind: "supply", supplyId: blocked.supplyId, rowId: blocked.rowId, title: blocked.supplyName, department: "roll", outcome: "blocked", reason: "position-unconfirmed", article: blocked.article },
    { kind: "supply", supplyId: conflict.supplyId, rowId: conflict.rowId, title: conflict.supplyName, department: "box", outcome: "blocked", reason: "plan-incompatible", article: conflict.article },
  ]);
  assert.equal(reads, 1);
  assert.deepEqual(mutations.map(({ target }) => [target.department, target.row.id, target.row.plan, target.row.sheetsInProduct]),
    [["box", box.rowId, 18, 5], ["roll", roll.rowId, 18, 5], ["box", conflict.rowId, 18, 5]]);
  assert.ok(mutations.every(intent => intent.target.row.size === "22 × 30"));
  assert.deepEqual(await syncLocalCatalogGeometry({}, store, { ...scope, editRevision: 3 }, { sendPrinting, readCatalog }),
    { ok: true, status: "superseded" });
  assert.equal(await runLocalSupplySizes({}, store, { sendPrinting, catalogCard: { ...scope, editRevision: 3 } }), 0);
  assert.equal(mutations.length, 3);
});

test("periodic fallback keeps exact OZON aliases distinct in the same batch", async t => {
  const { store, tick, saveSize } = setup(t);
  await tick();
  saveSize();
  const base = { ...row, market: "OZON" };
  const suffixed = { ...base, article: base.article + "(OZ)", rowId: "10::another:6", rawUid: "another" };
  const seen = [];
  const advanced = new CloudStore(store.db, { now: () => store.now() + 121_000 });
  await runLocalSupplySizes({}, advanced, {
    readCatalog: async (_bindings, market, requested) => {
      assert.equal(market, "OZON");
      assert.deepEqual(requested, [base.article, suffixed.article]);
      return requested.map(article => ({ article, store: "1", size: "22x30", sheetsPerUnit: "1,0",
        machine: "2-GO", printExtension: "CBI", sizeEditedAt: new Date(store.now() + 1000).toISOString() }));
    },
    sendPrinting: async (_bindings, action, input) => {
      if (action === "route-geometry-candidates") return { rows: [base, suffixed] };
      seen.push(input.intent.source.article);
      return { result: { status: "applied", operationId: input.intent.operationId, targetRowId: input.intent.source.rowId } };
    },
  });
  assert.deepEqual(seen, [base.article, suffixed.article]);
});

test("the receipt keeps exact counters for a bounded list and marks timed-out checks as partial", () => {
  const report = createLocalCatalogGeometryReport(0);
  assert.equal(report.hasTime(), false);
  const job = { supplyId: row.supplyId, title: row.supplyName, department: row.department };
  for (let index = 0; index < 130; index++)
    report.add("supply", { ...job, rowId: String(index) }, index < 120 ? "updated" : "started");
  report.add("supply", { ...job, rowId: "119" }, "blocked", "source-changed");
  const { jobs, ...totals } = report.finish();
  assert.equal(jobs.length, 100);
  assert.deepEqual(totals, { updated: 119, started: 10, blocked: 1, complete: false });
});
