import assert from "node:assert/strict";
import test from "node:test";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudApi } from "../worker/cloud/runtime.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const origin = "https://zzz.test:8671";
const assembly = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const owner = "fixture-area-owner";
const endpoint = "/api/printing-area-repair";
const stockSupplyId = "1vzLLRe7oi4IlvzIaWZd08dte7byCkqeXVAL4iSFqhOg:119710351";
const target = { supplyId: stockSupplyId, rowId: "fixture-stock-position", rawUid: "fixture-stock-position", revision: 3,
  department: "roll", kind: "stock", supplyName: "Запасы склад", market: "OZON", store: "1", article: "WT0017.A7527", machine: "УФ",
  extension: "CP", plan: 70, size: "", widthM: null, heightM: .2, sheetsInProduct: 1, areaPerPiece: null };
const card = { article: target.article, store: "1", machine: "УФ", printExtension: "CP", size: "100х20", sheetsPerUnit: "1" };

function fixture(t) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";"));
  const state = { job: { ...target }, catalog: [{ ...card }, { ...card, store: "2", size: "40x12" }], nativeCalls: [], catalogCalls: [], local: true };
  async function printing(request) {
    const url = new URL(request.url);
    const input = await request.json();
    assert.equal(url.origin, "https://printing.internal");
    assert.equal(request.method, "POST");
    state.nativeCalls.push({ path: url.pathname, input });
    if (url.pathname === "/area-repair-probe") {
      assert.deepEqual(input, { target: { supplyId: target.supplyId, rowId: target.rowId } });
      return Response.json(state.job ? { status: "ready", target: state.job } : { status: "unavailable" });
    }
    assert.equal(url.pathname, "/area-repair-apply");
    if (state.applyConflict) return Response.json({ status: "stale" }, { status: 409 });
    const { widthM, heightM, sheetsInProduct } = input.dimensions;
    state.job = { ...state.job, widthM, heightM, sheetsInProduct, areaPerPiece: widthM * heightM * sheetsInProduct,
      revision: state.job.revision + 1 };
    return Response.json({ status: "applied", target: state.job });
  }
  async function fetcher(url, init) {
    assert.equal(url, assembly + "/api/ritm/production-catalog");
    const body = JSON.parse(init.body);
    assert.ok([target.article, target.article + "(OZ)"].includes(body.articles[0]));
    assert.deepEqual(body, { market: "OZON", articles: [body.articles[0]], includeProductDetails: true });
    assert.match(init.headers["x-assembly-v2-signature"], /^[a-f0-9]{64}$/);
    state.catalogCalls.push(body);
    return Response.json({ ok: true, productDetailsVersion: 1, entries: state.catalog });
  }
  async function api(path, { input, headers = { "oai-authenticated-user-id": owner }, requestOrigin = origin, status = 200 } = {}) {
    const request = new Request(origin + path, { method: input ? "POST" : "GET",
      headers: { ...headers, ...(input && { origin: requestOrigin, "content-type": "application/json" }) },
      body: input ? JSON.stringify(input) : undefined });
    const bindings = { DB: db, RITM_OWNER_USER_IDS: owner, RITM_LOCAL_D1_PRODUCTION: String(state.local),
      RITM_ASSEMBLY_V2_TARGET_URL: assembly, RITM_ASSEMBLY_V2_FEED_SECRET: "db".repeat(32),
      RITM_LOCAL_PRINTING_STATE: { fetch: printing } };
    const response = await cloudApi(request, bindings, undefined, { fetcher });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return { result, headers: response.headers };
  }
  const detail = endpoint + "?" + new URLSearchParams({ supply: target.supplyId, row: target.rowId });
  const preview = async options => (await api(detail, options)).result;
  const apply = async (result, options = {}) => (await api(endpoint, { ...options, input: {
    supplyId: target.supplyId, rowId: target.rowId, revision: result.target.revision, confirmation: result.confirmation,
  } })).result;
  return { db, state, api, preview, apply, detail };
}

test("verified exact local catalog creates a read-only preview and only sends area metadata to Printing", async t => {
  const { state, api, preview, apply, detail } = fixture(t);
  await api(detail, { headers: { cookie: "__Host-av2-workplace=" + "a".repeat(43) }, status: 401 });
  assert.equal(state.nativeCalls.length, 0);
  const plan = await preview();
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.catalog, { widthM: 1, heightM: .2, sheetsInProduct: 1, areaPerPiece: .2, plannedArea: 14 });
  assert.equal(plan.target.store, "1");
  assert.equal(plan.target.areaPerPiece, null);
  assert.equal(plan.job, undefined);
  assert.deepEqual(state.nativeCalls.map(call => call.path), ["/area-repair-probe"]);
  await apply(plan, { requestOrigin: "https://other.invalid", status: 403 });
  await api(endpoint, { input: { supplyId: target.supplyId, rowId: target.rowId, revision: 3, confirmation: plan.confirmation,
    widthM: 900 }, status: 400 });
  assert.equal(state.nativeCalls.length, 1);
  const saved = await apply(plan);
  const write = state.nativeCalls.at(-1);
  assert.equal(write.path, "/area-repair-apply");
  assert.deepEqual(write.input, { target,
    dimensions: { widthM: 1, heightM: .2, sheetsInProduct: 1 } });
  assert.equal(saved.target.areaPerPiece, .2);
  assert.equal(saved.target.revision, 4);
  assert.equal((await preview()).status, "unchanged");
  assert.equal((await apply(plan, { status: 409 })).status, "conflict");
  assert.equal(state.catalogCalls.length, 2);
  assert.equal(state.nativeCalls.filter(call => call.path === "/area-repair-apply").length, 1);
});

test("preview detects conflicting fields and refuses a changed catalog or target revision at confirmation", async t => {
  const { state, preview, apply, api, detail } = fixture(t);
  for (const invalid of [{ sheetsPerUnit: "0x1" }, { sheetsPerUnit: "2" }, { size: "100×30" },
    { size: "100×20×2" }, { machine: "2-GO" }, { printExtension: "CBI" }, { article: "OTHER.A0001" }]) {
    state.catalog = [{ ...card, ...invalid }];
    assert.equal((await preview()).status, "conflict");
  }
  state.catalog = [card, { ...card, primary: true }];
  assert.equal((await preview()).status, "conflict");
  state.catalog = [card];
  const plan = await preview();
  state.catalog = [{ ...card, size: "101×20" }];
  assert.equal((await apply(plan, { status: 409 })).status, "conflict");
  state.catalog = [card];
  state.job.revision++;
  assert.equal((await apply(plan, { status: 409 })).status, "conflict");
  assert.ok(state.nativeCalls.every(call => call.path === "/area-repair-probe"));
  state.applyConflict = true;
  assert.equal((await apply(await preview(), { status: 409 })).status, "conflict");
  state.job.rowId = "wrong-row";
  assert.equal((await preview()).status, "unavailable");
  await api(detail + "&row=other", { status: 400 });
  state.local = false;
  await api(detail, { status: 503 });
});

test("a stock job without a saved shop only uses the matching local stock position to select the card", async t => {
  const { state, db, preview, apply } = fixture(t);
  state.job.store = "";
  assert.equal((await preview()).status, "conflict");
  assert.equal(state.catalogCalls.length, 0);
  const store = new CloudStore(db);
  const order = { rawUid: target.rawUid, article: target.article, quantity: 71, shop: "1" };
  const configure = () => store.withScope(async scope => scope.meta("localStockState", { revision: Date.now(), lists: [{ id: target.supplyId,
    name: target.supplyName, destination: "warehouse", department: "roll", orders: [order] }] }));
  await configure();
  assert.equal((await preview()).status, "conflict");
  order.quantity = 70;
  await configure();
  const plan = await preview();
  assert.equal(plan.status, "ready");
  assert.equal(plan.target.store, "1");
  assert.equal((await apply(plan)).status, "applied");
  assert.equal(state.nativeCalls.at(-1).input.target.store, "", "only the native shop goes into the CAS target");
});

test("falls back only to the exact Ozon suffix alias in the same store", async t => {
  const { state, preview } = fixture(t);
  const article = target.article + "(OZ)";
  const alternate = { ...card, article, size: "100 × 20 см" };
  state.catalog = [alternate, { ...alternate, store: "2" }];
  assert.equal((await preview()).status, "ready");
  assert.deepEqual(state.catalogCalls.map(call => call.articles[0]), [target.article, article]);
  state.catalog.push({ ...alternate, primary: true });
  assert.equal((await preview()).status, "conflict");
  state.catalog = [{ ...alternate, article: target.article + "(OZZ)" }];
  assert.equal((await preview()).status, "conflict");
});

test("a manager authenticated with the normal PIN session can preview and apply after changing the temporary PIN", async t => {
  const { api, preview, apply } = fixture(t);
  const { result: { user } } = await api("/api/auth/users", { input: { username: "fixture.area", displayName: "Manager" }, status: 201 });
  const { headers } = await api("/api/auth/login", { headers: {}, input: { username: user.username, pin: user.temporaryPin } });
  const cookie = headers.get("set-cookie").split(";", 1)[0];
  assert.match(cookie, /^__Host-ritm_session=/);
  const asManager = { headers: { cookie } };
  assert.equal((await preview({ ...asManager, status: 403 })).error, "pin_change_required");
  await api("/api/auth/change-pin", { ...asManager, input: { newPin: "93281957" } });
  const plan = await preview(asManager);
  assert.equal(plan.status, "ready");
  assert.equal((await apply(plan, asManager)).status, "applied");
});
