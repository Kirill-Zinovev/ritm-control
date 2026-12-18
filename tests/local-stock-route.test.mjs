import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyV2Origin } from "../worker/cloud/assemblyV2Transport.js";
import { CloudStore } from "../worker/cloud/store.js";
import { createLocalCatalogGeometryReport } from "../worker/cloud/localCatalogGeometryReport.mjs";
import { initializeLocalLayouts } from "../worker/cloud/localLayoutWorkflow.js";
import {
  createLocalStocks, previewLocalStocks, readLocalStockLists, runLocalStockRoutes,
} from "../worker/cloud/localStocks.js";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const article = "STOCK01.A0001";
const plan = 24;
const sourceCatalog = {
  article, store: "1", machine: "2-GO", printExtension: "CBI", rollMultiplicity: "6",
  name: "Учебное изделие", size: "22x16", sheetsPerUnit: "2",
};
const targetCatalog = {
  ...sourceCatalog, machine: "XEROX", printExtension: "X", rollMultiplicity: "", xeroxMultiplicity: "8",
};

async function setup(t, overrides = {}) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  let now = Date.now();
  const store = new CloudStore(db, { now: () => now });
  const env = {
    ...bindings, DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_STOCK_ROUTING: "true",
    RITM_ASSEMBLY_V2_TARGET_URL: assemblyV2Origin,
    RITM_ASSEMBLY_V2_FEED_SECRET: "db".repeat(32),
    ...(overrides.manual && { RITM_LOCAL_LAYOUTS: "true" }),
  };
  if (overrides.manual) await initializeLocalLayouts(env, { capturedAt: new Date(now).toISOString(), rows: [{ article }] });
  const fetcher = async (_url, init) => {
    assert.ok((overrides.manual ? ["OZON", "WB"] : ["OZON"]).includes(JSON.parse(init.body).market));
    return Response.json({ ok: true, productDetailsVersion: 1, entries: overrides.manual ? [] : [sourceCatalog] });
  };
  const input = { destination: "warehouse", lines: [{ article, quantity: plan,
    ...(typeof overrides.urgent === "boolean" && { urgent: overrides.urgent }) }],
    ...(overrides.manual && { manualRoutes: [{ article, department: "roll", machine: "2-GO", extension: "CBI" }] }) };
  const preview = await previewLocalStocks(input, env, fetcher);
  const batchId = randomUUID();
  const saved = await createLocalStocks({
    operationId: batchId, expectedFingerprint: preview.fingerprint, input,
  }, env, store, fetcher, { id: "manager", name: "Тест" });
  assert.equal(saved.operation.status, "verified");
  const readBatch = async department => {
    const sheetId = department === "roll" ? 1 : 2;
    const { lists } = await readLocalStockLists(store, department);
    return lists.find(list => list.id === `ritm-stock-${batchId}:${sheetId}`);
  };
  const source = await readBatch("roll");
  assert.equal(source.orders.length, 1);
  const rawUid = source.orders[0].rawUid;
  const rowId = overrides.actualRowId ?? rawUid;
  const rollPosition = {
    supplyId: source.id, rowId, rawUid, article, plan,
    department: "roll", printed: 0, cut: 0, taken: 0,
  };
  const state = { writes: 0, recovered: 0, positionRequests: 0, intent: null, sizeEditedAt: new Date(now - 1000).toISOString() };
  env.RITM_LOCAL_PRINTING_STATE = { async fetch(input) {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/positions");
    state.positionRequests++;
    const position = state.intent ? {
      ...rollPosition, supplyId: state.intent.target.supplyId, department: state.intent.target.department,
      rowId: state.intent.target.supplyId === source.id ? rowId : state.intent.target.row.id,
      plan: state.intent.target.row.plan,
    } : rollPosition;
    return Response.json({ positions: [position] });
  } };
  const options = {
    readCatalog: async (_bindings, market, articles) => {
      assert.deepEqual(articles, [article]);
      if (overrides.manual) return market === "OZON" ? [] : [
        { ...sourceCatalog, name: "Изделие WB", store: "2", size: "100x40", sheetsPerUnit: "1",
          rollMultiplicity: "10", photoUrl: "https://basket-01.wbbasket.ru/vol1/part10/10001/images/big/1.webp",
          ...overrides.catalog }, ...(overrides.otherCatalog ?? []),
      ];
      assert.equal(market, "OZON");
      const current = overrides.geometry
        ? { ...sourceCatalog, size: "100х30", rollMultiplicity: "7", sizeEditedAt: state.sizeEditedAt }
        : targetCatalog;
      return [{ ...current, ...overrides.catalog }, ...(overrides.otherCatalog ?? [])];
    },
    sendPrinting: async (_bindings, path, input) => {
      if (path === "route-probe") {
        assert.deepEqual(input.source, overrides.immediate ? { supplyId: source.id, rawUid, kind: "stock" }
          : { supplyId: source.id, rowId, kind: "stock" });
        if (overrides.missing) return { source: null };
        return { source: {
          ...rollPosition, machine: "2-GO", extension: "CBI", listName: source.name,
          expectedRevision: overrides.sourceRevision ?? 7, hasWork: overrides.hasWork ?? false,
          ...(overrides.geometry && { stockGeometrySupported: true, catalogStore: "1" }),
        } };
      }
      const { intent } = input;
      const response = status => ({ result: {
        operationId: intent.operationId, status, targetRowId: intent.target.supplyId === source.id ? rowId : intent.target.row.id,
      } });
      if (path === "route-cancel" || path === "route-receipt") {
        assert.deepEqual(intent, state.intent);
        state.recovered++;
        return response("already-applied");
      }
      assert.equal(path, "route-apply");
      assert.equal(state.intent, null);
      assert.equal(intent.kind, "stock");
      assert.equal(intent.destination, source.destination);
      assert.equal(intent.source.supplyId, source.id);
      assert.equal(intent.source.expectedRevision, 7);
      assert.equal(intent.target.supplyId, `ritm-stock-${batchId}:${intent.target.department === "roll" ? 1 : 2}`);
      assert.equal(intent.target.row.id, overrides.geometry || overrides.manual ? rowId : rawUid);
      assert.equal(intent.target.row.plan, overrides.reviewedQuantity ?? plan);
      assert.equal(intent.target.row.urgent, overrides.urgent);
      assert.equal(intent.reviewedPlan, overrides.reviewedQuantity);
      state.intent = intent;
      state.writes++;
      if (overrides.loseResponse) throw new Error("reply lost");
      return response("applied");
    },
  };
  const tick = () => {
    now += 60_000;
    return runLocalStockRoutes(env, store, { ...options, reviewOnly: overrides.geometry === true || overrides.manual === true });
  };
  const boxId = `ritm-stock-${batchId}:2`;
  const saveReview = async ({ choice, after, id = "review", before } = {}) => store.withScope(async scope => {
    scope.putOperation("local-catalog-stock-review", {
      id, ...(before && { reapply: true, before }), after: { id: "review", article, market: "OZON", store: "1",
        machine: "XEROX", printExtension: "X", ...after },
      choices: choice === false ? [] : [{
        id: JSON.stringify(["stock", source.id, rowId]), kind: "stock", sourceSupplyId: source.id, sourceRowId: rowId,
        sourceRevision: 7, targetSupplyId: boxId, from: "roll", to: "box", fromCode: "CBI", toCode: "X",
        originalQuantity: plan, quantity: overrides.reviewedQuantity ?? plan, ...choice,
      }],
    });
  });
  const saveSize = () => { state.sizeEditedAt = new Date(now + 1000).toISOString(); };
  const immediate = report => runLocalStockRoutes(env, store, {
    ...options, report, reviewOnly: true, catalogCard: { ...sourceCatalog, size: "100х30", market: "OZON", editRevision: 1 },
  });
  return { tick, readBatch, source, rawUid, rowId, state, saveReview, saveSize, immediate };
}

test("an untouched manual stock job recovers an exact WB card without rounding the saved plan", async t => {
  const { tick, readBatch, source, rawUid, state } = await setup(t, {
    manual: true, urgent: true, actualRowId: "previous-row-id", loseResponse: true,
  });
  assert.equal(source.orders[0].catalogMissing, true);
  await assert.rejects(tick, /reply lost/);
  await tick();
  await tick();
  assert.equal(state.writes, 1);
  assert.equal(state.recovered, 1);
  assert.equal(state.intent.catalogBackfill, true);
  assert.equal(state.intent.target.supplyId, source.id);
  assert.equal(await readBatch("box"), undefined);
  const { orders: [order] } = await readBatch("roll");
  assert.equal(order.catalogMissing, undefined);
  assert.deepEqual([order.rawUid, order.quantity, order.machine, order.extension, order.urgent], [rawUid, plan, "2-GO", "CBI", true]);
  assert.deepEqual([order.productName, order.shop, order.catalogMarket, order.widthM, order.heightM, order.sheetsInProduct],
    ["Изделие WB", "2", "WB", 1, 0.4, 1]);
  assert.ok(order.photoUrl);
  assert.ok(Math.abs(order.plannedArea - plan * 0.4) < 1e-8);
});

test("manual stock jobs with started work, differing routes or ambiguous cards are preserved", async t => {
  for (const overrides of [
    { hasWork: true }, { catalog: { printExtension: "CP" } }, { otherCatalog: [sourceCatalog] },
  ]) {
    const { tick, readBatch, state } = await setup(t, { manual: true, ...overrides });
    assert.equal((await tick()).applied, 0);
    assert.equal((await readBatch("roll")).orders[0].catalogMissing, true);
    assert.equal(state.writes, 0);
  }
});

test("reviewed rollover applies the selected quantity once using the live catalog of the exact shop", async t => {
  const { tick, readBatch, saveReview, state, rawUid } = await setup(t, {
    catalog: { xeroxMultiplicity: "5" }, reviewedQuantity: 25, otherCatalog: [{ ...sourceCatalog, store: "2" }],
  });
  await saveReview();
  await tick();
  await tick();
  assert.equal(state.writes, 1);
  assert.deepEqual((await readBatch("roll")).archivedUids, [rawUid]);
  const { orders: [order] } = await readBatch("box");
  assert.deepEqual([order.quantity, order.machine, order.extension, order.multiplicity], [25, "XEROX", "X", 5]);
});

test("reviewed code change updates one stock line in place and preserves its Print row identity", async t => {
  const { tick, readBatch, saveReview, state, source, rawUid } = await setup(t, {
    catalog: { ...sourceCatalog, printExtension: "D", rollMultiplicity: "5" },
    reviewedQuantity: 25, actualRowId: "imported-print-row",
  });
  await saveReview({ after: { machine: "2-GO", printExtension: "D" },
    choice: { to: "roll", toCode: "D", targetSupplyId: source.id } });
  await tick();
  await tick();
  assert.equal(state.writes, 1);
  const { orders: [order], archivedUids } = await readBatch("roll");
  assert.deepEqual([order.rawUid, order.quantity, order.machine, order.extension, order.multiplicity], [rawUid, 25, "2-GO", "D", 5]);
  assert.deepEqual(archivedUids, []);
  assert.equal(await readBatch("box"), undefined);
});

test("an explicit quantity-only stock review is scoped to the saved stock row", async t => {
  const { tick, readBatch, saveReview, state, source, rawUid } = await setup(t, {
    catalog: sourceCatalog, reviewedQuantity: 30, actualRowId: "imported-print-row",
  });
  const before = { machine: "2-GO", printExtension: "CBI" };
  const choice = { to: "roll", toCode: "CBI", targetSupplyId: source.id };
  await saveReview({ id: "exact-choice", before, after: before, choice });
  await saveReview({ id: "another-row", before, after: before, choice: { ...choice, sourceRowId: "other-row" } });
  await tick();
  await tick();
  assert.equal(state.writes, 1);
  const { orders: [order] } = await readBatch("roll");
  assert.deepEqual([order.rawUid, order.quantity, order.machine, order.extension], [rawUid, 30, "2-GO", "CBI"]);
});

for (const [label, choices, overrides] of [
  ["the list was excluded from the review", { choice: false }, {}],
  ["the Print row changed after confirmation", {}, { sourceRevision: 8 }],
]) {
  test(`review-managed stock is never moved by the legacy route when ${label}`, async t => {
    const { tick, saveReview, readBatch, source, state } = await setup(t, overrides);
    await saveReview(choices);
    await tick();
    assert.deepEqual(await readBatch("roll"), source);
    assert.equal(await readBatch("box"), undefined);
    assert.equal(state.writes, 0);
  });
}

for (const loseResponse of [false, true]) {
  test(`an untouched stock order moves from Roll to Box exactly once${loseResponse ? " after a lost reply" : ""}`, async t => {
    const urgent = !loseResponse;
    const { tick, readBatch, source, rawUid, state } = await setup(t, { loseResponse, urgent });
    if (loseResponse) {
      await assert.rejects(tick(), /reply lost/);
      assert.equal((await readBatch("roll")).orders.length, 1);
      assert.equal(await readBatch("box"), undefined);
    }
    await tick();
    await tick();
    const roll = await readBatch("roll");
    const box = await readBatch("box");
    assert.equal(state.writes, 1);
    assert.equal(state.recovered, Number(loseResponse));
    assert.deepEqual(roll.orders, []);
    assert.deepEqual(roll.archivedUids, [rawUid]);
    assert.equal(box.destination, source.destination);
    assert.equal(box.name, source.name);
    assert.equal(box.createdAt, source.createdAt);
    assert.equal(box.orders[0].urgent, urgent);
    assert.deepEqual(box.orders.map(order => ({
      rawUid: order.rawUid, article: order.article, plan: order.quantity,
      machine: order.machine, code: order.extension, multiplicity: order.multiplicity,
    })), [{ rawUid, article, plan, machine: "XEROX", code: "X", multiplicity: 8 }]);
  });
}

for (const [label, overrides] of [
  ["the source has work", { hasWork: true }],
  ["Xerox multiplicity is not confirmed", { catalog: { xeroxMultiplicity: "" } }],
  ["the original plan does not fit the Xerox multiplicity", { catalog: { xeroxMultiplicity: "5" } }],
]) {
  test(`stock stays on its current section when ${label}`, async t => {
    const { tick, readBatch, source, state } = await setup(t, overrides);
    await tick();
    assert.deepEqual(await readBatch("roll"), source);
    assert.equal(await readBatch("box"), undefined);
    assert.equal(state.writes, 0);
  });
}

test("a new exact catalog size corrects an untouched stock row and preserves its route, plan and identity", async t => {
  const { tick, saveSize, source, state, readBatch } = await setup(t, {
    geometry: true, actualRowId: "imported-print-row", loseResponse: true,
  });
  await tick();
  assert.equal(state.writes, 0, "old catalog edits do not change production after rollout");
  assert.deepEqual(await readBatch("roll"), source);
  saveSize();
  await assert.rejects(tick(), /reply lost/);
  assert.deepEqual(await readBatch("roll"), source);
  await tick();
  await tick();
  const updated = await readBatch("roll");
  const order = updated.orders[0];
  assert.deepEqual(order, { ...source.orders[0], widthM: 1, heightM: 0.3,
    plannedArea: 1 * 0.3 * source.orders[0].sheetsInProduct * plan });
  assert.equal(state.intent.geometryOnly, true);
  assert.equal(state.intent.source.catalogStore, "1");
  assert.equal(state.intent.target.row.size, "100 × 30");
  assert.equal(state.intent.target.row.plan, plan);
  assert.equal(state.writes, 1);
  assert.equal(state.recovered, 1);
  assert.deepEqual(updated.archivedUids, []);
  assert.equal(await readBatch("box"), undefined);
});

for (const [outcome, flags, reason] of [
  ["updated", {}, undefined], ["started", { hasWork: true }, "work-exists"], ["missing", { missing: true }, undefined],
]) {
  test(`an immediate catalog check reports stock ${outcome} using an exact row probe`, async t => {
    const { source, rowId, state, immediate } = await setup(t, {
      ...flags, immediate: true, geometry: true, actualRowId: "imported-print-row",
    });
    const report = createLocalCatalogGeometryReport();
    assert.deepEqual(await immediate(report), { applied: outcome === "updated" ? 1 : 0 });
    assert.equal(state.positionRequests, 0, "an exact catalog save does not read all positions");
    assert.deepEqual(report.finish(), outcome === "missing" ? { jobs: [], updated: 0, started: 0, blocked: 0, complete: false }
      : { jobs: [{ kind: "stock", supplyId: source.id, rowId, department: "roll", title: source.name, outcome, article, ...(reason && { reason }) }],
        updated: Number(outcome === "updated"), started: Number(outcome === "started"), blocked: 0 });
  });
}

for (const [label, overrides] of [
  ["work has started", { hasWork: true }],
  ["the edit is for another store", { catalog: { store: "2" } }],
  ["the sheets per product changed", { catalog: { sheetsPerUnit: "1" } }],
  ["two exact cards conflict", { otherCatalog: [sourceCatalog] }],
]) {
  test(`a new size leaves the active plan as saved when ${label}`, async t => {
    const { tick, saveSize, source, state, readBatch } = await setup(t, { geometry: true, ...overrides });
    await tick();
    saveSize();
    await tick();
    assert.equal(state.writes, 0);
    assert.deepEqual(await readBatch("roll"), source);
  });
}
