import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { cloudApi } from "../worker/cloud/runtime.js";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const origin = "https://zzz.test:8671";
const owner = "fixture-local-owner";
const deadlines = { readyAt: "2026-12-01T10:00:00.000Z", packingAt: "2026-12-02T10:00:00.000Z", shipAt: null };
const resource = { id: "xerox", unit: "sheets", rate: 200, start: 540, end: 1080, days: [1, 2, 3, 4, 5] };

function setup(t, overrides = {}) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const store = new CloudStore(db);
  const requests = [];
  const bindings = { DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_OWNER_USER_IDS: owner, ...overrides };
  const call = async (path, { input, status = 200, anonymous = false } = {}) => {
    const request = new Request(origin + path, {
      method: input ? "POST" : "GET",
      headers: { ...(!anonymous && { "oai-authenticated-user-id": owner }),
        ...(input && { "content-type": "application/json", origin }) },
      body: input ? JSON.stringify(input) : undefined,
    });
    const response = await cloudApi(request, bindings, undefined, { fetcher: url => {
      requests.push(url);
      throw new Error("Local planning must not require external requests");
    } });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  return { store, call, requests };
}

test("local calendar restores older settings and supports revisions for new and restored supplies", async t => {
  const { store, call, requests } = setup(t);
  const id = randomUUID();
  const key = "shipment:RITM-SUPPLY-" + id;
  const old = "shipment:RITM-ROLL-12";
  await store.withScope(scope => {
    scope.meta("productionPlanning", [{ revision: 3, resources: [resource], deadlines: { [old]: deadlines } }]);
    scope.meta("productionSupplies", [{ id: "RITM-ROLL-13", planning: deadlines }]);
    scope.putOperation("local-production-supply", {
      id, action: "create", status: "verified", lines: [],
      supply: { id: "RITM-SUPPLY-" + id, name: "OZON ТЕСТ", parts: [], planning: deadlines },
    });
    scope.putOperation("assembly-only-item", { id: "test-item", shipmentId: "RITM-SUPPLY-" + id,
      positionId: "test-position", article: "EXTRA", quantity: 3, createdAt: deadlines.readyAt });
  });
  const lease = await store.acquire("refresh:printing");
  await store.saveSnapshot("printing", { ok: true, sheets: [{ sourceId: "roll-printing", sheetId: 12 }], supplies: [] }, lease);
  await store.release(lease);
  const path = "/api/production-planning";
  await call(path, { status: 401, anonymous: true });
  const first = await call(path);
  assert.equal(first.planning.revision, 3);
  assert.deepEqual(first.planning.resources, [resource]);
  assert.deepEqual(first.planning.deadlines, { [old]: deadlines, [key]: deadlines, "shipment:RITM-ROLL-13": deadlines });
  assert.equal(first.extraItemsConfirmed, true);
  assert.deepEqual(first.extraItems.map(item => [item.article, item.quantity]), [["EXTRA", 3]]);
  const second = await call(path, { input: { action: "resources", revision: 3, resources: [{ ...resource, rate: 225 }] } });
  assert.equal(second.planning.resources[0].rate, 225);
  assert.deepEqual(second.planning.deadlines, first.planning.deadlines);
  const changed = { ...deadlines, shipAt: "2026-12-03T10:00:00.000Z" };
  const write = { action: "deadlines", revision: 4, key: old, deadlines: changed };
  const third = await call(path, { input: write });
  assert.deepEqual(third.planning.deadlines[old], changed);
  assert.deepEqual(third.planning.deadlines[key], deadlines);
  await call(path, { input: write, status: 409 });
  await call(path, { input: { ...write, revision: 5, key: "shipment:missing" }, status: 409 });
  assert.deepEqual((await call(path)).planning, third.planning);
  assert.deepEqual(requests, []);
});

test("the local warehouse forecast checks restored identities against current native Printing", async t => {
  const books = {
    box: ["1VWIy6t3cIJzTMHgtwkiZKUbzjHf1TBSDNV1TJSrUMaI", 122063726, 1669332875],
    roll: ["1vzLLRe7oi4IlvzIaWZd08dte7byCkqeXVAL4iSFqhOg", 119710351, 805775441],
  };
  const source = department => {
    const [spreadsheetId, warehouse, urgent] = books[department];
    return { status: "available", workspaceReady: true,
      sheets: [{ gid: warehouse, name: "Запасы склад" }, { gid: urgent, name: "Срочные 2 этаж" }],
      orders: [{ sourceId: department + "-printing", spreadsheetId, sheetId: warehouse, sheetName: "Запасы склад",
        rawUid: "warehouse-" + department, row: 5, article: department.toUpperCase(), quantity: 20,
        printProgress: 0, cutProgress: 0, areaKnown: true, plannedArea: 1 }],
    };
  };
  const seed = { at: Date.now() - 1000, value: { stockBox: source("box"), stockRoll: source("roll") } };
  const native = Object.entries(books).map(([department, [documentId, sheetId]]) => ({
    department, supplyId: `${documentId}:${sheetId}`, rawUid: "warehouse-" + department,
    article: department.toUpperCase(), plan: 20, printed: 20, cut: department === "box" ? 20 : 10,
  }));
  let online = true;
  const { call, requests } = setup(t, { RITM_LOCAL_STOCK_SEED: JSON.stringify(seed),
    RITM_LOCAL_PRINTING_STATE: { async fetch(url) {
      assert.equal(url, "https://ritm-print-state.internal/positions");
      return online ? Response.json({ positions: native }) : new Response(null, { status: 503 });
    } },
  });
  const path = "/api/assembly-stocks?view=forecast";
  const result = await call(path);
  assert.equal(result.shipmentId, "RITM-STOCK-WAREHOUSE");
  assert.deepEqual(result.items.map(item => [item.department, item.uid, item.print, item.cut]), [
    ["box", "warehouse-box", "done", "done"], ["roll", "warehouse-roll", "done", "partial"],
  ]);
  assert.equal(result.items.every(item => item.positionId.endsWith(`:${item.uid}|${item.article}`)), true);
  assert.equal((await call("/api/printing")).stockBox.orders[0].cutProgress, 20);
  online = false;
  const unavailable = await call(path, { status: 503 });
  assert.equal(unavailable.error, "assembly_stock_unavailable");
  assert.deepEqual(requests, []);
});
