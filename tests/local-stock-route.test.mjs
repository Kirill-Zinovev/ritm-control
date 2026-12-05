import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { assemblyV2Origin } from "../worker/cloud/assemblyV2Transport.js";
import { CloudStore } from "../worker/cloud/store.js";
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
  };
  const fetcher = async (_url, init) => {
    assert.equal(JSON.parse(init.body).market, "OZON");
    return Response.json({ ok: true, productDetailsVersion: 1, entries: [sourceCatalog] });
  };
  const input = { destination: "warehouse", lines: [{ article, quantity: plan }] };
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
  const rollPosition = {
    supplyId: source.id, rowId: rawUid, rawUid, article, plan,
    department: "roll", printed: 0, cut: 0, taken: 0,
  };
  const state = { writes: 0, recovered: 0, intent: null };
  env.RITM_LOCAL_PRINTING_STATE = { async fetch(input) {
    const url = new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/positions");
    const position = state.intent ? {
      ...rollPosition, supplyId: state.intent.target.supplyId, department: "box",
    } : rollPosition;
    return Response.json({ positions: [position] });
  } };
  const options = {
    readCatalog: async (_bindings, market, articles) => {
      assert.equal(market, "OZON");
      assert.deepEqual(articles, [article]);
      return [{ ...targetCatalog, ...overrides.catalog }];
    },
    sendPrinting: async (_bindings, path, input) => {
      if (path === "route-probe") {
        assert.deepEqual(input.source, { supplyId: source.id, rowId: rawUid, kind: "stock" });
        return { source: {
          ...rollPosition, machine: "2-GO", extension: "CBI",
          expectedRevision: 7, hasWork: overrides.hasWork ?? false,
        } };
      }
      const { intent } = input;
      const response = status => ({ result: {
        operationId: intent.operationId, status, targetRowId: intent.target.row.id,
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
      assert.equal(intent.target.supplyId, `ritm-stock-${batchId}:2`);
      assert.deepEqual([intent.target.row.id, intent.target.row.plan, intent.target.row.machine,
        intent.target.row.extension, intent.target.row.sheetsInProduct, intent.target.row.multiplicity],
      [rawUid, plan, "XEROX", "X", 2, 8]);
      state.intent = intent;
      state.writes++;
      if (overrides.loseResponse) throw new Error("reply lost");
      return response("applied");
    },
  };
  const tick = () => {
    now += 60_000;
    return runLocalStockRoutes(env, store, options);
  };
  return { tick, readBatch, source, rawUid, state };
}

for (const loseResponse of [false, true]) {
  test(`an untouched stock order moves from Roll to Box exactly once${loseResponse ? " after a lost reply" : ""}`, async t => {
    const { tick, readBatch, source, rawUid, state } = await setup(t, { loseResponse });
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
