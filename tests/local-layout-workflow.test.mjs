import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import {
  checkLayoutPreview, initializeLocalLayouts, layoutCatalogMultiplicities, layoutPrintingStatuses, localLayoutApi,
  readLayoutWorkspace, requestSourceLayouts,
} from "../worker/cloud/localLayoutWorkflow.js";
import { applyLayoutAction, createLayoutRequests, importLayoutRegistry, installLayoutWorkflow, lookupSharedLayouts, readLayoutEvents, readLayoutWorkflow, takeLayoutTask } from "../worker/cloud/layout-workflow.js";
import { layoutNoticeLink } from "../worker/cloud/arkadyCards.js";
import { cloudApi } from "../worker/cloud/runtime.js";
import { CloudStore } from "../worker/cloud/store.js";
import { initializeLayoutDesigner } from "../worker/cloud/layoutEmployeeAccess.js";

const assemblyCatalog = {
  RITM_ASSEMBLY_V2_TARGET_URL: "https://assembly-v2.zinovevkirill234.chatgpt.site",
  RITM_ASSEMBLY_V2_FEED_SECRET: "4".repeat(64),
};
const emptyCatalog = async () => Response.json({ ok: true, entries: [] });

test("the signed Design route accepts its dedicated PIN and keeps the session out of Main and review actions", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const key = "a".repeat(64), pin = "1258";
  const env = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", RITM_LOCAL_LAYOUT_KEY: key,
    RITM_LAYOUT_DESIGNER_PIN_HASH: createHmac("sha256", key).update("layout-designer-pin:v1:" + pin).digest("hex") };
  await initializeLayoutDesigner(env);
  const origin = "https://zzz:8671";
  const call = (action, { body, cookie, signed = true, requestOrigin = origin } = {}) => cloudApi(new Request(
    `${origin}/api/layout-workflow-internal?action=${action}`, {
      method: body ? "POST" : "GET",
      headers: { origin: requestOrigin, "content-type": "application/json",
        ...(cookie && { cookie }), ...(signed && { authorization: `Bearer ${env.RITM_LOCAL_LAYOUT_KEY}` }) },
      body: body && JSON.stringify(body),
    }), env);
  assert.equal((await call("employee-session", { signed: false })).status, 403);
  assert.equal((await call("employee-sign-in", { body: { pin }, requestOrigin: "https://zzz:8672" })).status, 403);
  // Mistakes on a shared Printing workstation must not lock out the next login.
  for (let attempt = 0; attempt < 8; attempt++) {
    const denied = await call("employee-sign-in", { body: { pin: "2468" } });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("set-cookie"), null);
  }
  const managerCookie = "__Host-ritm_session=" + "b".repeat(43);
  assert.equal((await call("printing-designer", { cookie: managerCookie })).status, 401);
  assert.deepEqual(await (await call("employee-session", { cookie: managerCookie })).json(), { ok: true, role: null });

  const signIn = await call("employee-sign-in", { body: { pin } });
  assert.equal(signIn.status, 200);
  assert.deepEqual(await signIn.json(), { ok: true, role: "designer" });
  const cookie = signIn.headers.get("set-cookie").split(";")[0];
  assert.match(cookie, /^__Host-ritm_layout_designer=[A-Za-z0-9_-]{43}$/u);
  assert.match(signIn.headers.get("set-cookie"), /; Secure; HttpOnly; SameSite=Strict$/u);
  assert.deepEqual(await (await call("employee-session", { cookie })).json(), { ok: true, role: "designer" });
  const workspace = await call("printing-designer", { cookie });
  assert.equal(workspace.status, 200);
  const access = await workspace.json();
  assert.equal(access.role, "designer");
  assert.equal(access.canEditApproved, false);
  for (const action of ["approve", "edit-approved", "set-availability", "set-availability-batch"]) {
    assert.equal((await call("printing-designer", { cookie, body: { action } })).status, 403);
  }
  const pair = { article: "PIN.A0001", extension: "CBI" };
  await createLayoutRequests(env, { requestId: "pin-request", rows: [pair],
    source: { id: "pin-request", kind: "standalone", name: "Без поставки" } },
  { actor: { id: "manager", role: "manager" } });
  const body = { ...pair, action: "take", expectedRevision: 1 };
  assert.equal((await call("printing-designer", { body, cookie: managerCookie })).status, 401);
  assert.equal((await call("printing-catalog&department=box", { body })).status, 403);
  const taken = await call("printing-designer", { body, cookie });
  assert.equal(taken.status, 200);
  assert.ok((await taken.json()).task.designerStartedAt);
  const confirmed = await (await call("printing-designer", { cookie })).json();
  assert.deepEqual(confirmed.taskCounts, { new: 0, designer: 1, review: 0 });
  assert.equal((await cloudApi(new Request(`${origin}/api/layout-workflow`, { headers: { cookie } }), env)).status, 401);
  assert.equal((await call("printing-designer", { cookie: `${cookie}; ${cookie}` })).status, 401);

  await DB.prepare("UPDATE ritm_layout_designer_sessions SET expires_at=0").run();
  assert.deepEqual(await (await call("employee-session", { cookie })).json(), { ok: true, role: null });
  assert.equal((await call("printing-designer", { cookie })).status, 401);
  const secondSignIn = await call("employee-sign-in", { body: { pin } });
  const secondCookie = secondSignIn.headers.get("set-cookie").split(";")[0];
  assert.equal((await call("employee-sign-out", { cookie: secondCookie, body: {} })).status, 200);
  assert.deepEqual(await (await call("employee-session", { cookie: secondCookie })).json(), { ok: true, role: null });
});

test("layout counters keep new, taken and review distinct on search and catalog views", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const env = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const [fresh, taken, review, ready, unrelated] = [1, 2, 3, 4, 5].map(index => ({
    article: `COUNT.A000${index}`, extension: index === 5 ? "U3" : "CBI",
  }));
  const actor = role => ({ id: role, role });
  await createLayoutRequests(env, { requestId: "counter-fixture", rows: [fresh, taken, review, ready, unrelated],
    source: { id: "counter-fixture", kind: "supply", name: "Счётчики макетов" } }, { actor: actor("manager") });
  await takeLayoutTask(env, { ...taken, requestId: "take-fixture", expectedRevision: 1 }, { actor: actor("designer") });
  for (const pair of [review, ready]) {
    await applyLayoutAction(env, { ...pair, action: "handoff", requestId: `review-${pair.article}`, expectedRevision: 1 }, {
      actor: actor("designer"), findFile: async () => ({ found: true, path: `\\\\ZZZ\\Макеты\\${pair.article}(CBI).cdr` }),
    });
  }
  await applyLayoutAction(env, { ...ready, action: "approve", requestId: "confirm-fixture", expectedRevision: 2 }, { actor: actor("reviewer") });
  const url = new URL("https://zzz:8671/api/layout-workflow");
  const all = await readLayoutWorkspace(env, url, "designer", emptyCatalog);
  assert.deepEqual(all.taskCounts, { new: 1, designer: 1, review: 1 });
  assert.deepEqual(all.rows.map(row => row.article).sort(), [fresh, taken, review, ready].map(row => row.article));
  url.searchParams.set("q", fresh.article);
  const search = await readLayoutWorkspace(env, url, "reviewer", emptyCatalog);
  assert.deepEqual(search.taskCounts, all.taskCounts);
  assert.deepEqual(search.rows.map(row => row.article), [fresh.article]);
  url.searchParams.delete("q");
  url.searchParams.set("view", "catalog");
  const catalog = await readLayoutWorkspace(env, url, "reviewer", emptyCatalog);
  assert.deepEqual(catalog.taskCounts, all.taskCounts);
  assert.deepEqual(catalog.rows.map(row => row.article), [ready.article]);
});

test("the layout list shows an unambiguous catalog code without changing an old task identity", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const source = { kind: "standalone", id: "old-request", name: "Без поставки" };
  const rows = [{ article: "OLD.A0001", extension: "" }, { article: "OLD.A0002", extension: "" },
    { article: "OLD.A0003", extension: "CBI" }];
  await createLayoutRequests(bindings, { requestId: "old-layouts", source, rows }, { actor: { id: "manager", role: "manager" } });
  let currentCode = "CP";
  const fetcher = async (_url, init) => {
    const { market, articles } = JSON.parse(init.body);
    assert.deepEqual(articles, ["OLD.A0001", "OLD.A0002", "OLD.A0003"]);
    return Response.json({ ok: true, entries: [
      { article: "OLD.A0001", printExtension: "cpb" },
      { article: "OLD.A0002", printExtension: market === "OZON" ? "CBI" : "D" },
      { article: "OLD.A0003", printExtension: currentCode },
    ] });
  };
  const url = new URL("https://zzz:8671/api/layout-workflow");
  const workspace = await readLayoutWorkspace(bindings, url, "observer", fetcher);
  assert.deepEqual(workspace.rows.map(row => [row.id, row.extension, row.catalogExtension]), [
    ['["OLD.A0001",""]', "", "CPB"], ['["OLD.A0002",""]', "", undefined],
    ['["OLD.A0003","CBI"]', "CBI", "CP"],
  ]);
  currentCode = "D";
  const updated = (await readLayoutWorkspace(bindings, url, "observer", fetcher)).rows[2];
  assert.equal(updated.id, '["OLD.A0003","CBI"]');
  assert.equal(updated.extension, "CBI");
  assert.equal(updated.catalogExtension, "D");
  const offline = await readLayoutWorkspace(bindings, url, "observer", async () => { throw new Error("offline"); });
  assert.deepEqual(offline.rows.map(row => row.catalogExtension), [undefined, undefined, undefined]);

  const registered = { article: "OLD.A0004", extension: "CBI", rollMultiple: 10 };
  await importLayoutRegistry(bindings, { rows: [registered] }, { actor: { id: "manager", role: "manager" } });
  url.searchParams.set("view", "catalog");
  const { rows: [layout] } = await readLayoutWorkspace(bindings, url, "observer", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).articles, [registered.article]);
    return Response.json({ ok: true, entries: [{ article: registered.article, printExtension: "CP" }] });
  });
  assert.equal(layout.extension, registered.extension);
  assert.equal(layout.catalogExtension, "CP");
  assert.equal(layout.rollMultiple, 10);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
});

test("the approved registry displays a unique known code despite empty aliases, while conflicts and designer guidance remain strict", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const [known, conflict, missing, existing, designer] = ["OLD.A0101", "OLD.A0102", "OLD.A0103", "OLD.A0104", "OLD.A0105"];
  const actor = { actor: { id: "manager", role: "manager" } };
  await importLayoutRegistry(bindings, { rows: [known, conflict, missing, existing].map(article => ({
    article, rollMultiple: 10, ...(article === existing && { extension: "G" }),
  })) }, actor);
  await createLayoutRequests(bindings, { requestId: "old-unresolved-task", rows: [{ article: designer, extension: "" }],
    source: { kind: "standalone", id: "old-task", name: "Без поставки" } }, actor);
  const before = await readLayoutWorkflow(bindings);
  const fetcher = async (_url, init) => {
    const { market, articles } = JSON.parse(init.body);
    const codes = market === "WB" ? ["cbi", "CBI", "", "CP", "CBI"] : ["", "D", "#N/A", "#VALUE!", ""];
    const entries = [known, conflict, missing, existing, designer].flatMap((article, index) =>
      articles.includes(article) ? [{ article, printExtension: codes[index] }] : []);
    return Response.json({ ok: true, entries });
  };
  const url = new URL("https://zzz:8671/api/layout-workflow?view=catalog");
  const catalog = await readLayoutWorkspace(bindings, url, "reviewer", fetcher);
  assert.deepEqual(catalog.rows.map(row => [row.article, row.extension, row.catalogExtension, row.rollMultiple]), [
    [known, "", "CBI", 10], [conflict, "", undefined, 10], [missing, "", undefined, 10], [existing, "G", "CP", 10],
  ]);
  url.searchParams.set("view", "tasks");
  const tasks = await readLayoutWorkspace(bindings, url, "designer", fetcher);
  const unresolved = tasks.rows.find(row => row.article === designer);
  assert.ok(unresolved);
  assert.equal(unresolved.catalogExtension, undefined);
  assert.deepEqual(await readLayoutWorkflow(bindings), before);
});

test("a failed marketplace lookup does not erase confirmed codes from complete registry batches", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const rows = Array.from({ length: 1001 }, (_, index) => ({ article: `REG.A${String(index).padStart(4, "0")}`, rollMultiple: 10 }));
  await importLayoutRegistry(bindings, { rows }, { actor: { id: "manager", role: "manager" } });
  const calls = [];
  const fetcher = async (_url, init) => {
    const { market, articles } = JSON.parse(init.body);
    calls.push([market, articles.length]);
    if (market === "OZON" && articles.includes(rows[500].article)) return Response.json({ error: "fixture timeout" }, { status: 503 });
    return Response.json({ ok: true, entries: articles.map(article => ({ article, printExtension: market === "WB" ? "CBI" : "" })) });
  };
  const result = await readLayoutWorkspace(bindings, new URL("https://zzz:8671/api/layout-workflow?view=catalog"), "reviewer", fetcher);
  assert.equal(result.rows.length, rows.length);
  assert.deepEqual(calls, [["OZON", 500], ["WB", 500], ["OZON", 500], ["WB", 500], ["OZON", 1], ["WB", 1]]);
  assert.ok(result.rows.slice(0, 500).every(row => row.catalogExtension === "CBI"));
  assert.ok(result.rows.slice(500, 1000).every(row => row.catalogExtension === undefined));
  assert.equal(result.rows.at(-1).catalogExtension, "CBI");
});

test("the confirmed sheet seed and role-scoped layout actions work in the local app", async t => {
  const db = new LocalD1();
  t.after(() => db.close());
  await db.prepare("CREATE TABLE cloud_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  const article = "MT0012.A0318";
  const extension = "D";
  const pair = { article, extension, department: "box" };
  const file = String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO\MT0012.A0318(D)\MT0012.A0318(D).cdr`;
  const bindings = { DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (url, init) => {
      assert.equal(url, "https://ritm-layout.internal/find");
      assert.deepEqual(JSON.parse(init.body), { article, extension });
      return Response.json({ found: true, path: file });
    } },
  };
  await initializeLocalLayouts(bindings, { capturedAt: "2026-12-04T06:24:00Z", rows: [
    { article: "PT0001.A0277", xeroxMultiple: 4 },
  ] });
  const preview = await checkLayoutPreview(bindings, {
    lines: [pair, { ...pair, article: "PT0001.A0277" }],
  });
  assert.equal(preview.layoutCheck.readyCount, 1);
  assert.deepEqual(preview.layoutCheck.missing.map(row => row.article), [article]);
  assert.equal((await readLayoutEvents(bindings)).length, 0);

  const source = { kind: "supply", id: "supply-1", name: "ОЗОН Москва" };
  await createLayoutRequests(bindings, { requestId: "intake", source, rows: [pair] }, {
    actor: { id: "manager", role: "manager" },
  });
  const parameters = {
    bindings, url: new URL("https://zzz:8671/api/layout-workflow"), printingUrl: "https://zzz:8673",
  };
  const action = { article, extension, action: "handoff", expectedRevision: 1 };
  await assert.rejects(localLayoutApi({ ...parameters, input: action,
    principal: { id: "other", role: "manager", displayName: "Другой сотрудник" },
  }), { status: 403 });
  const designer = { id: "designer", role: "manager", displayName: "Хохлов Кирилл" };
  assert.equal((await localLayoutApi({ ...parameters, input: action, principal: designer })).task.status, "review");
  const reviewer = { id: "review", role: "manager", displayName: "Константин Быков" };
  const approval = { ...action, action: "approve", expectedRevision: 2, xeroxMultiple: 8 };
  const { task } = await localLayoutApi({ ...parameters, input: approval, principal: reviewer });
  assert.equal(task.status, "approved");
  assert.equal(task.filePath, file);
  const values = await layoutCatalogMultiplicities(bindings, [
    pair, { ...pair, extension: "X" }, { article: "PT0001.A0277", extension: "X" },
  ]);
  assert.deepEqual(values.rows.map(row => [row.article, row.extension, row.xeroxMultiple]), [
    [article, extension, 8], ["PT0001.A0277", "X", 4],
  ]);
  const queue = await localLayoutApi({ ...parameters, principal: reviewer });
  assert.equal(queue.role, "reviewer");
  assert.match(queue.rows[0].photoUrl, /view=photo/);
});

test("layout tables remain gated on the local deployment", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const preview = { lines: [] };
  assert.equal(await checkLayoutPreview({ DB }, preview), preview);
});

test("previews and supply requests share the layout extension policy", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  const candidate = (number, extension, extra = {}) => ({
    article: `ZZ0001.A${String(number).padStart(4, "0")}`, extension, department: "box", ...extra,
  });
  const eligible = ["CB", "CBI", "CP", "CPB", "D", "G", "XPA", "X"].map((extension, index) => candidate(index + 1, extension));
  const missingCard = candidate(15, "U5", { department: "roll", catalogMissing: true });
  const lines = [...eligible, missingCard, candidate(9, "U3"), candidate(10, "XP"), candidate(11, "XPA2"),
    candidate(12, ""), candidate(13, "CBI", { action: "skip" }), candidate(14, "CBI", { department: "unknown" })];
  const pairs = rows => rows.map(({ article, extension }) => ({ article, extension }));
  const preview = await checkLayoutPreview(bindings, { lines });
  assert.equal(preview.layoutCheck.status, "available");
  assert.deepEqual(pairs(preview.layoutCheck.missing), pairs([...eligible, missingCard]));
  assert.deepEqual(await readLayoutEvents(bindings), []);

  const id = "f1827382-97f6-4d4a-924a-618da31b8fce";
  const supply = { id: `RITM-SUPPLY-${id}`, name: "OZON Москва", parts: [] };
  const store = { localProductionScope: async () => ({ operations: new Map([[id, {
    kind: "local-production-supply", value: { id, supply, lines },
  }]]), meta: () => null }) };
  await requestSourceLayouts(bindings, store, "supply", supply.id, { id: "manager", name: "Руководитель" });
  const events = await readLayoutEvents(bindings);
  assert.equal(events.length, 1);
  assert.equal(events[0].source.id, supply.id);
  assert.deepEqual(events[0].articles, pairs([...eligible, missingCard]));
  const linked = await DB.prepare("SELECT department, source_id FROM ritm_layout_sources WHERE article=? AND extension=?")
    .bind(missingCard.article, missingCard.extension).first();
  assert.equal(linked.department, "roll");
  assert.equal(linked.source_id, supply.id);
});

test("existing out-of-scope tasks disappear from active views while missing-card requests retain their source", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  const manager = { id: "manager", role: "manager" };
  const oldSupply = { id: "old-supply", kind: "supply", name: "Предыдущая поставка" };
  const currentSupply = { id: "current-supply", kind: "supply", name: "Поставка с новым артикулом" };
  const excluded = { article: "ZZ0066.A0001", extension: "U3", department: "box" };
  const exception = { article: "ZZ0066.A0002", extension: "U3", department: "box" };
  const allowed = { article: "ZZ0066.A0003", extension: "CBI", department: "roll" };
  await createLayoutRequests(bindings, { requestId: "old", source: oldSupply, rows: [excluded, exception, allowed] }, { actor: manager });
  await createLayoutRequests(bindings, { requestId: "confirmed-missing-card", source: currentSupply,
    rows: [{ ...exception, catalogMissing: true }] }, { actor: manager });
  const supply = (source, sheetId) => ({ kind: "local-production-supply", value: { supply: {
    ...source, parts: [{ documentId: "printing", sheetId }],
  } } });
  const store = { localProductionScope: async () => ({ operations: new Map([
    [oldSupply.id, supply(oldSupply, 100)], [currentSupply.id, supply(currentSupply, 101)],
  ]), meta: () => null }) };

  const workspace = await localLayoutApi({ bindings, principal: manager, url: new URL("https://zzz:8671/api/layout-workflow") });
  assert.deepEqual(workspace.rows.map(row => row.article).sort(), [exception.article, allowed.article]);
  const printing = await layoutPrintingStatuses(bindings, store);
  assert.deepEqual([...printing.requiredExtensions].sort(), ["CB", "CBI", "CP", "CPB", "D", "G", "X", "XPA"]);
  assert.deepEqual(printing.rows.map(row => row.article).sort(), [exception.article, allowed.article]);
  assert.deepEqual(printing.rows.find(row => row.article === exception.article).sources.map(({ id, printingIds }) => ({ id, printingIds })),
    [{ id: currentSupply.id, printingIds: ["printing:101"] }]);
  const history = await readLayoutWorkflow(bindings, { source: oldSupply, tasksOnly: true });
  assert.deepEqual(history.tasks.map(row => row.article).sort(), [excluded.article, exception.article, allowed.article]);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
});

test("the office-only Box observer route reads the catalog without accepting writes", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await DB.prepare("CREATE TABLE cloud_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  const env = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", RITM_LOCAL_LAYOUT_KEY: "a".repeat(32) };
  await initializeLocalLayouts(env, { capturedAt: "2026-12-04T06:24:00Z",
    rows: [{ article: "PT0001.A0277", xeroxMultiple: 4 }] });
  const url = "https://zzz:8671/api/layout-workflow-internal?action=box-observer&view=catalog&q=PT0001";
  assert.equal((await cloudApi(new Request(url), env)).status, 403);
  const headers = { authorization: `Bearer ${env.RITM_LOCAL_LAYOUT_KEY}`, "content-type": "application/json" };
  const response = await cloudApi(new Request(url, { headers }), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.role, "observer");
  assert.equal(data.access, "box");
  assert.equal(data.canCreate, undefined);
  assert.equal(data.canEditApproved, undefined);
  assert.deepEqual(data.rows.map(row => [row.article, row.xeroxMultiple]), [["PT0001.A0277", 4]]);
  assert.equal((await cloudApi(new Request(url, { method: "POST", headers }), env)).status, 405);
});

test("the signed Box session reviews layouts with department attribution and existing checks", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  DB.db.exec(cloudSchemaStatements().join(";\n"));
  await installLayoutWorkflow(DB);
  const pair = { article: "ZZ0001.A0009", extension: "CBI" };
  const productionId = "79a02161-d787-424d-a5b1-e9f39713c4a4";
  const source = { kind: "supply", id: `RITM-SUPPLY-${productionId}`, name: "OZON Москва" };
  const file = String.raw`\\ZZZ\печать\Бокс\ZZ0001.A0009(CBI).cdr`;
  let fileResult = { found: true, path: file };
  let fileChecks = 0;
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", RITM_LOCAL_LAYOUT_KEY: "a".repeat(32),
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body), pair);
      fileChecks++;
      return Response.json(fileResult, { status: fileResult ? 200 : 503 });
    } },
  };
  const store = new CloudStore(DB);
  await store.withScope(scope => scope.putOperation("local-production-supply", {
    id: productionId, supply: { id: source.id, name: source.name, parts: [] },
    lines: [{ ...pair, department: "box", layoutMultiplicityPending: true }],
  }));
  await createLayoutRequests(bindings, { requestId: "needs-review", source, rows: [{ ...pair, department: "box" }] },
    { actor: { id: "manager", role: "manager" } });
  const handoff = expectedRevision => localLayoutApi({ bindings, store,
    url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { ...pair, action: "handoff", expectedRevision },
    principal: { id: "designer", role: "manager", displayName: "Кирилл Хохлов" },
  });
  await handoff(1);
  const call = (department, input, signed = true) => cloudApi(new Request(
    `https://zzz:8671/api/layout-workflow-internal?action=printing-catalog&department=${department}`, {
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(signed && { authorization: `Bearer ${bindings.RITM_LOCAL_LAYOUT_KEY}` }) },
      ...(input && { body: JSON.stringify(input) }),
    }), bindings);
  const box = await (await call("box")).json();
  assert.equal(box.role, "reviewer");
  assert.equal(box.canReview, true);
  assert.equal(box.canCreate, undefined);
  assert.equal(box.rows[0].status, "review");
  const approval = { ...pair, action: "approve", expectedRevision: 2 };
  const correction = { ...pair, action: "return", expectedRevision: 2, comment: "Проверьте ширину." };
  for (const department of ["roll", "cutter"]) {
    const show = await (await call(department)).json();
    assert.equal(show.role, "observer");
    assert.equal(show.canReview, false);
    assert.equal((await call(department, { ...approval, department: "box" })).status, 403);
    assert.equal((await call(department, correction)).status, 403);
  }
  for (const action of ["create-standalone", "handoff", "handoff-batch"])
    assert.equal((await call("box", { ...pair, action, expectedRevision: 2 })).status, 403);
  assert.equal((await call("box", approval, false)).status, 403);
  assert.equal(fileChecks, 1);

  for (const result of [{ found: true, path: file.replace("Бокс\\", "Бокс\\Другая папка\\") }, { found: false, ambiguous: true }]) {
    fileResult = result;
    const changed = await call("box", { ...approval, xeroxMultiple: 5 });
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).error, "layout_file_changed");
  }
  fileResult = null;
  assert.equal((await call("box", { ...approval, xeroxMultiple: 5 })).status, 503);
  fileResult = { found: false };
  const missingMultiple = await call("box", approval);
  assert.equal(missingMultiple.status, 400);
  assert.equal((await missingMultiple.json()).error, "layout_multiple_required");
  const returned = await call("box", correction);
  assert.equal(returned.status, 200);
  const returnedTask = (await returned.json()).task;
  assert.equal(returnedTask.status, "designer");
  assert.equal(returnedTask.commentBy, "Бокс");
  assert.equal(returnedTask.updatedBy, "Бокс");
  await assert.rejects(handoff(3), { code: "layout_file_unconfirmed" });
  fileResult = { found: true, path: file };
  await handoff(3);
  fileResult = { found: false };
  const approvalAfterReturn = { ...approval, expectedRevision: 4, xeroxMultiple: 5 };
  const confirmed = await call("box", approvalAfterReturn);
  assert.equal(confirmed.status, 200);
  const confirmedResult = await confirmed.json();
  const confirmedTask = confirmedResult.task;
  assert.equal(confirmedTask.status, "approved");
  assert.equal(confirmedTask.updatedBy, "Бокс");
  assert.equal(confirmedTask.xeroxMultiple, 5);
  assert.equal(confirmedTask.filePath, null);
  assert.deepEqual(await (await call("box", approvalAfterReturn)).json(), confirmedResult);
  const events = await readLayoutEvents(bindings);
  assert.deepEqual(events.filter(event => event.kind === "review").map(event => event.filePath), [file, file]);
  assert.deepEqual(events.filter(event => event.kind === "approved"), [{
    id: confirmedResult.eventId, kind: "approved", createdAt: confirmedTask.approvedAt,
    ...pair, articles: [pair], sources: [{ ...source, department: "box" }], rollMultiple: null, xeroxMultiple: 5,
  }]);
  const refreshed = await (await call("box")).json();
  assert.equal(refreshed.rows[0].status, "approved");
  assert.equal(refreshed.rows[0].filePath, null);
  const audit = (await DB.prepare(`SELECT json_extract(intent,'$[1]') AS actor_id FROM ritm_layout_commands
    WHERE json_extract(intent,'$[0]') IN ('approve','return')`).all()).results;
  assert.deepEqual(audit.map(row => row.actor_id), ["printing:box", "printing:box"]);
});

test("only reviewers can change approved layout numbers and availability from Main or Printing", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_KEY: "a".repeat(32) };
  const manager = { id: "manager", role: "manager", displayName: "Руководитель" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "qc", role: "manager", displayName: "Константин Быков" };
  const first = { article: "ZZ0011.A0001", extension: "CBI" };
  const second = { article: "ZZ0011.A0002", extension: "D" };
  await importLayoutRegistry(bindings, { rows: [first, second] }, { actor: manager });
  const main = (principal, input) => localLayoutApi({ bindings, principal,
    url: new URL("https://zzz:8671/api/layout-workflow?view=catalog"), input });
  const printing = (department, input, { reviewer = false, signed = true } = {}) => {
    const query = new URLSearchParams({ action: "printing-catalog", view: "catalog", department,
      ...(reviewer && { reviewer: "1" }) });
    return cloudApi(new Request(`https://zzz:8671/api/layout-workflow-internal?${query}`, {
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(signed && { authorization: `Bearer ${bindings.RITM_LOCAL_LAYOUT_KEY}` }) },
      body: input ? JSON.stringify(input) : undefined,
    }), bindings);
  };
  const reason = "Устаревший файл";
  const edit = { ...first, action: "edit-approved", expectedRevision: 1, rollMultiple: 5, xeroxMultiple: null };
  const disable = { ...first, action: "set-availability", expectedAvailabilityRevision: 0, disabled: true, reason };
  const batch = { action: "set-availability-batch", disabled: true, reason,
    rows: [first, second].map(pair => ({ ...pair, expectedAvailabilityRevision: 0 })) };

  for (const principal of [manager, designer, { ...manager, role: "owner" }]) {
    assert.equal((await main(principal)).canEditApproved, false);
    for (const input of [edit, disable, batch])
      await assert.rejects(main(principal, input), { code: "layout_role", status: 403 });
  }
  for (const department of ["box", "roll", "cutter"]) {
    const scope = department === "box" ? {} : { reviewer: true };
    assert.equal((await (await printing(department, undefined, scope)).json()).canEditApproved, false);
    for (const input of [edit, disable, batch])
      assert.equal((await printing(department, { ...input, reviewer: true }, scope)).status, 403);
  }
  assert.equal((await printing("box", edit, { reviewer: true, signed: false })).status, 403);
  assert.equal(await DB.prepare("SELECT count(*) AS records FROM ritm_layout_availability").first("records"), 0);

  assert.equal((await main(reviewer)).canEditApproved, true);
  assert.equal((await main(reviewer, disable)).task.availabilityChangedBy, reviewer.displayName);
  const proof = { reviewer: true };
  assert.equal((await (await printing("box", undefined, proof)).json()).canEditApproved, true);
  const editReply = await printing("box", edit, proof);
  assert.equal(editReply.status, 200);
  assert.equal((await editReply.json()).task.rollMultiple, 5);
  const batchReply = await printing("box", batch, proof);
  assert.equal(batchReply.status, 200);
  const { results } = await batchReply.json();
  assert.equal(results[0].error, "layout_availability_conflict");
  assert.equal(results[1].task.availabilityChangedBy, "Бокс");
  assert.equal(results[1].task.disabledReason, reason);
});

test("the signed reviewer corrects an existing standalone layout using its catalog code", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, ...assemblyCatalog, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_KEY: "a".repeat(32) };
  const manager = { id: "manager", role: "owner", displayName: "Руководитель" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const pair = { article: "TEST.A1000", extension: "X" };
  const alternate = { ...pair, extension: "XPA" };
  const fetcher = async (_url, init) => Response.json({ ok: true,
    entries: JSON.parse(init.body).articles.map(article => ({ article, printExtension: "CBI" })) });
  const main = (principal, input) => localLayoutApi({ bindings, principal, input, fetcher,
    url: new URL("https://zzz:8671/api/layout-workflow") });
  const printing = (input, department = "box", reviewer = true) => cloudApi(new Request(
    `https://zzz:8671/api/layout-workflow-internal?action=printing-catalog&department=${department}&reviewer=${reviewer ? "1" : "0"}`, {
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${bindings.RITM_LOCAL_LAYOUT_KEY}` },
      ...(input && { body: JSON.stringify(input) }),
    }), bindings, undefined, { fetcher });

  await main(manager, { action: "create-standalone", rows: [pair, alternate] });
  const original = (await main(manager)).rows.find(row => row.extension === pair.extension);
  assert.equal(original.catalogExtension, "CBI");
  const action = { ...pair, action: "edit-extension", nextExtension: " cbi ", expectedRevision: original.revision };
  for (const principal of [manager, designer]) await assert.rejects(main(principal, action), { status: 403 });
  assert.equal((await printing(action, "box", false)).status, 403);
  assert.equal((await printing(action, "roll")).status, 403);
  assert.equal((await printing({ ...action, nextExtension: alternate.extension })).status, 409);
  const first = await printing(action);
  const retry = await printing({ ...action, nextExtension: "CBI" });
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  const reply = await first.json();
  assert.deepEqual(await retry.json(), reply);
  assert.equal(reply.task.extension, "CBI");
  assert.equal(reply.task.status, "designer");
  assert.equal(reply.task.updatedBy, "Константин Быков");
  assert.equal(reply.task.createdAt, original.createdAt);
  assert.equal(reply.task.sources[0].id, original.sources[0].id);
  assert.equal(reply.task.revision, original.revision + 1);
  assert.deepEqual((await main(manager)).rows.map(row => row.extension).sort(), ["CBI", "XPA"]);
  assert.equal((await printing({ ...action, nextExtension: "G" })).status, 409);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
});

test("correcting a layout on review retires the old file and the next handoff uses the corrected code", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "reviewer", role: "manager", displayName: "Константин Быков" };
  const pair = { article: "TEST.A1001", extension: "CBI", department: "roll" };
  const files = [];
  const bindings = { DB, ...assemblyCatalog, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (_url, init) => {
      const { article, extension } = JSON.parse(init.body);
      files.push(extension);
      return Response.json({ found: true, path: `\\\\ZZZ\\Макеты\\${article}(${extension}).cdr` });
    } },
  };
  const fetcher = async () => Response.json({ ok: true, entries: [{ article: pair.article, printExtension: "CBI" }] });
  const main = (principal, input) => localLayoutApi({ bindings, principal, input, fetcher,
    url: new URL("https://zzz:8671/api/layout-workflow") });
  const source = { kind: "stock", id: "fixture-stock", name: "Запасы" };
  await createLayoutRequests(bindings, { source, requestId: "fixture-request", rows: [pair] },
    { actor: { id: "manager", role: "manager" } });
  const { task: submitted } = await main(designer, { ...pair, action: "handoff", expectedRevision: 1 });
  const { task: corrected } = await main(reviewer, { ...pair, action: "edit-extension", nextExtension: "CP", expectedRevision: 2 });
  assert.equal(corrected.status, "designer");
  assert.equal(corrected.handedOffAt, null);
  assert.equal(corrected.filePath, null);
  assert.equal(corrected.createdAt, submitted.createdAt);
  assert.equal(corrected.designerStartedAt, submitted.designerStartedAt);
  assert.deepEqual(corrected.sources, submitted.sources.map(link => ({ ...link, catalogRecoded: true })));
  assert.equal((await readLayoutEvents(bindings, { kind: "review" })).length, 0);
  const history = await DB.prepare("SELECT snapshot FROM ritm_layout_deletions WHERE article=? AND extension=?")
    .bind(pair.article, pair.extension).first("snapshot");
  assert.equal(JSON.parse(history).filePath, submitted.filePath);
  const [current] = (await main(designer)).rows;
  assert.equal(current.extension, "CP");
  assert.equal(current.extensionCorrectedByReviewer, true);
  assert.equal(current.catalogExtension, "CBI");
  const { task: reviewedAgain } = await main(designer, { article: pair.article, extension: "CP", action: "handoff", expectedRevision: current.revision });
  assert.equal(reviewedAgain.status, "review");
  assert.equal(reviewedAgain.extension, "CP");
  assert.match(reviewedAgain.filePath, /\(CP\)\.cdr$/u);
  assert.deepEqual(files, ["CBI", "CP"]);
});

test("only the reviewer can delete an exact layout and the same standalone request starts a new revision", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", RITM_LOCAL_LAYOUT_KEY: "a".repeat(32) };
  const origin = "https://zzz:8671";
  const manager = { id: "manager", role: "owner", displayName: "Владелец QA" };
  const reviewer = { id: "qc", role: "manager", displayName: "Константин Быков" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const main = (principal, input) => localLayoutApi({ bindings, principal, input, url: new URL("/api/layout-workflow", origin) });
  const signed = (department, input, authorized = true) => cloudApi(new Request(
    `${origin}/api/layout-workflow-internal?action=printing-catalog&department=${department}`, {
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(authorized && { authorization: `Bearer ${bindings.RITM_LOCAL_LAYOUT_KEY}` }) },
      ...(input && { body: JSON.stringify(input) }),
    }), bindings);
  const pair = { article: "QA0001.A0001", extension: "CBI" };
  const create = { ...pair, action: "create-standalone" };
  assert.equal((await main(manager, create)).task.revision, 1);
  assert.equal((await main(manager)).canDeleteLayout, false);
  assert.equal((await main(reviewer)).canDeleteLayout, true);
  assert.equal((await (await signed("box")).json()).canDeleteLayout, true);
  const remove = { ...pair, action: "delete-layout", expectedRevision: 1 };
  await assert.rejects(main(manager, remove), { status: 403 });
  await assert.rejects(main(designer, remove), { status: 403 });
  for (const scope of ["roll", "cutter"]) {
    assert.equal((await (await signed(scope)).json()).canDeleteLayout, false);
    assert.equal((await signed(scope, { ...remove, department: "box" })).status, 403);
  }
  assert.equal((await signed("box", remove, false)).status, 403);
  const removed = await signed("box", remove);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true, deleted: true, ...pair });
  assert.equal((await main(manager)).rows.length, 0);
  assert.deepEqual(await readLayoutEvents(bindings), []);
  const recreated = await main(manager, create);
  assert.equal(recreated.created, true);
  assert.equal(recreated.task.revision, 2);
  assert.equal((await main(manager, create)).created, false);
  assert.deepEqual(await (await signed("box", remove)).json(), { ok: true, deleted: true, ...pair });
  assert.equal((await main(manager)).rows[0].revision, 2);
  assert.deepEqual((await readLayoutEvents(bindings)).map(event => event.articles), [[pair]]);

  const legacy = { article: "QA0001.A0002", extension: "" };
  await importLayoutRegistry(bindings, { rows: [{ ...legacy, rollMultiple: 5 }] }, { actor: { ...manager, role: "manager" } });
  await assert.rejects(main(reviewer, { article: legacy.article, action: "delete-layout", expectedRevision: 1 }), { status: 400 });
  assert.deepEqual(await main(reviewer, { ...legacy, action: "delete-layout", expectedRevision: 1 }), { ok: true, deleted: true, ...legacy });
  assert.equal((await readLayoutWorkflow(bindings)).catalog.length, 0);
});

test("Box registers an already ready design with catalog suggestions and a review audit, without creating work or notifications", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_KEY: "a".repeat(32), ...assemblyCatalog };
  const manager = { id: "manager", role: "manager" };
  const roll = { article: "ZZ0012.A0001", extension: "D" };
  const xerox = { article: "ZZ0012.A0002", extension: "CPB" };
  const flatbed = { article: "ZZ0012.A0003", extension: "U3" };
  const noCard = { article: "ZZ0012.A0004", extension: "CP" };
  const genericReady = { article: "ZZ0012.A0005", extension: "" };
  const genericActive = { article: "ZZ0012.A0006", extension: "" };
  const exactActive = { article: "ZZ0012.A0007", extension: "G" };
  await importLayoutRegistry(bindings, { rows: [genericReady] }, { actor: manager });
  await createLayoutRequests(bindings, { requestId: "active-layouts", rows: [genericActive, exactActive],
    source: { id: "active-layouts", kind: "standalone", name: "Без поставки" } }, { actor: manager });
  const initialEvents = await readLayoutEvents(bindings);
  const entries = [{ ...roll, machine: " 2-go " }, { ...xerox, machine: "Xerox" }, { ...flatbed, machine: "УФ ПЛАНШЕТ" }];
  let lookups = 0;
  const fetcher = async (_url, init) => {
    lookups++;
    const { articles } = JSON.parse(init.body);
    return Response.json({ ok: true, entries: entries.filter(row => articles.includes(row.article))
      .map(row => ({ article: row.article, printExtension: row.extension, machine: row.machine })) });
  };
  const call = (department, { input, view, article, signed = true } = {}) => {
    const query = new URLSearchParams({ action: "printing-catalog", department, ...(view && { view }), ...(article && { article }) });
    return cloudApi(new Request(`https://zzz:8671/api/layout-workflow-internal?${query}`, {
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(signed && { authorization: `Bearer ${bindings.RITM_LOCAL_LAYOUT_KEY}` }) },
      ...(input && { body: JSON.stringify(input) }),
    }), bindings, undefined, { fetcher });
  };
  const add = (input, department = "box", signed = true) => call(department,
    { input: { action: "register-approved", ...input }, signed });
  const capabilities = await (await call("box", { view: "capabilities" })).json();
  assert.equal(capabilities.canRegisterApproved, true);
  assert.deepEqual(capabilities.registerApprovedOptions.filter(option => option.extension === "X"), [{ extension: "X", unit: "xerox" }]);
  assert.equal((await (await call("roll", { view: "capabilities" })).json()).canRegisterApproved, false);
  assert.equal(lookups, 0);
  assert.equal((await call("cutter", { view: "register-options", article: roll.article })).status, 403);
  for (const [record, unit] of [[roll, "roll"], [xerox, "xerox"], [flatbed, null]]) {
    const reply = await call("box", { view: "register-options", article: record.article.toLowerCase() });
    assert.deepEqual((await reply.json()).options, [{ extension: record.extension, unit }]);
  }
  assert.deepEqual((await (await call("box", { view: "register-options", article: noCard.article })).json()).options, []);
  const resolvedLookups = lookups;
  assert.equal((await add({ ...roll, rollMultiple: 5 }, "box", false)).status, 403);
  for (const department of ["roll", "cutter"])
    assert.equal((await add({ ...roll, rollMultiple: 5 }, department)).status, 403);
  await assert.rejects(localLayoutApi({ bindings, url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { action: "register-approved", ...roll, rollMultiple: 5 },
    principal: { role: "manager", id: "reviewer", displayName: "Константин Быков" } }), { status: 400 });
  assert.equal((await (await add({ ...noCard, extension: "X", rollMultiple: 5 })).json()).error, "layout_multiple_type");
  for (const value of [0, -1, 1.5, "5", 10_000_001])
    assert.equal((await add({ ...noCard, xeroxMultiple: value })).status, 400);
  assert.equal((await add({ ...noCard })).status, 400);
  assert.equal((await add({ ...noCard, rollMultiple: 5, xeroxMultiple: 5 })).status, 400);

  const added = await add({ ...roll, extension: "d", rollMultiple: 5, filePath: "not-from-RITM.cdr" });
  assert.equal(added.status, 200);
  const { task } = await added.json();
  assert.deepEqual([task.article, task.extension, task.status, task.rollMultiple, task.xeroxMultiple], [roll.article, "D", "approved", 5, null]);
  assert.equal(task.updatedBy, "Бокс");
  assert.equal(task.filePath, null);
  assert.equal(task.createdAt, null);
  assert.equal(task.handedOffAt, null);
  assert.equal(task.registeredApproved, true);
  assert.ok(Number.isFinite(Date.parse(task.approvedAt)));
  assert.equal((await add({ ...noCard, xeroxMultiple: 1 })).status, 200);
  const selectedRoll = await add({ ...xerox, rollMultiple: 4 });
  assert.equal(selectedRoll.status, 200);
  assert.equal((await selectedRoll.json()).task.rollMultiple, 4);
  const activeReply = await add({ ...genericActive, extension: "D", rollMultiple: 5 });
  assert.equal(activeReply.status, 409);
  assert.equal((await activeReply.json()).error, "layout_active_task");
  assert.equal((await (await add({ ...exactActive, rollMultiple: 5 })).json()).error, "layout_active_task");
  assert.equal((await (await add({ ...genericReady, extension: "D", rollMultiple: 5 })).json()).error, "layout_already_approved");
  assert.equal((await (await add({ ...roll, rollMultiple: 5 })).json()).error, "layout_already_approved");
  assert.equal(lookups, resolvedLookups);
  const { catalog } = await readLayoutWorkflow(bindings, { search: roll.article });
  assert.deepEqual(catalog, [task]);
  const workspace = await readLayoutWorkspace(bindings, new URL(`https://zzz:8671/api/layout-workflow?q=${roll.article}`), "reviewer", fetcher);
  assert.deepEqual(workspace.rows, []);
  const printing = await layoutPrintingStatuses(bindings);
  assert.deepEqual(printing.rows.filter(row => row.article === roll.article), [{ ...roll, status: "approved", rollMultiple: 5, xeroxMultiple: null }]);
  assert.deepEqual((await layoutCatalogMultiplicities(bindings, [roll])).rows, [{ ...roll, rollMultiple: 5, xeroxMultiple: null }]);
  assert.deepEqual(await readLayoutEvents(bindings), initialEvents);
  const audit = (await DB.prepare(`SELECT json_extract(intent,'$[1]') AS actor_id FROM ritm_layout_commands
    WHERE json_extract(intent,'$[0]')='register-approved'`).all()).results;
  assert.deepEqual(audit.map(row => row.actor_id), ["printing:box", "printing:box", "printing:box"]);
});

test("a standalone task produces a designer request and a checked handoff without any supply or stock", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const pair = { article: "ZZ0001.A0002", extension: "CBI" };
  const path = String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO\ZZ0001.A0002(CBI).cdr`;
  let found = false;
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body), pair);
      return Response.json({ found, path });
    } },
  };
  const args = { bindings, url: new URL("https://zzz:8671/api/layout-workflow"), printingUrl: "https://zzz:8673" };
  const manager = { id: "manager", role: "manager", displayName: "Руководитель" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "review", role: "manager", displayName: "Константин Быков" };
  const input = { ...pair, action: "create-standalone" };
  const request = (principal, payload) => localLayoutApi({ ...args, input: payload, principal });
  await assert.rejects(request({ id: "box", role: "box" }, input), { status: 401 });
  await assert.rejects(request(manager, { ...input, extension: "CBI?U3" }), { status: 400 });
  assert.equal((await request(manager)).canCreate, true);
  const saved = await request(manager, { ...input, article: pair.article.toLowerCase(), extension: "cbi" });
  assert.equal(saved.created, true);
  assert.equal(saved.task.status, "designer");
  assert.equal(saved.task.sources[0].kind, "standalone");
  assert.equal(saved.task.sources[0].name, "Без поставки");
  assert.equal((await request(manager, input)).created, false);
  const before = await readLayoutEvents(bindings);
  assert.deepEqual(before.map(event => [event.kind, event.source.kind, event.articles]),
    [["request", "standalone", [pair]]]);
  const print = await layoutPrintingStatuses(bindings, undefined);
  assert.deepEqual(print.rows.map(row => row.sources.flatMap(source => source.printingIds)), [[]]);
  const handoff = { ...pair, action: "handoff", expectedRevision: 1 };
  await assert.rejects(request(manager, handoff), { status: 403 });
  await assert.rejects(request(designer, handoff), { status: 409 });
  assert.equal((await readLayoutEvents(bindings)).length, 1);
  found = true;
  assert.equal((await request(designer, handoff)).task.status, "review");
  const events = await readLayoutEvents(bindings);
  assert.deepEqual(events.map(event => event.kind), ["request", "review"]);
  assert.equal(events[1].filePath, path);
  const approved = await request(reviewer, { ...pair, action: "approve", expectedRevision: 2, rollMultiple: 5 });
  assert.equal(approved.task.status, "approved");
  assert.equal((await layoutCatalogMultiplicities(bindings, [pair])).rows[0].rollMultiple, 5);
  await assert.rejects(request(manager, input), { status: 409, code: "layout_already_approved" });
  assert.deepEqual((await readLayoutEvents(bindings)).map(event => event.kind), ["request", "review", "approved"]);
});

test("the designer transfers a batch with one file lookup and keeps failures individually retryable", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const exact = { article: "ZZ0010.A0001", extension: "CBI", expectedRevision: 1 };
  const missing = { article: "ZZ0010.A0002", extension: "D", expectedRevision: 1 };
  const stale = { article: "ZZ0010.A0003", extension: "G", expectedRevision: 2 };
  const generic = { article: "ZZ0010.A0004", extension: "", expectedRevision: 1, fileExtension: "d" };
  const resolved = { article: generic.article, extension: "D", expectedRevision: 1 };
  const ambiguous = { article: "ZZ0010.A0005", extension: "", expectedRevision: 1 };
  const conflicting = { article: "ZZ0010.A0006", extension: "CP", expectedRevision: 1 };
  const calls = [];
  let missingFixed = false;
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (target, init) => {
      assert.equal(target, "https://ritm-layout.internal/find-batch");
      assert.equal(init.method, "POST");
      const { rows } = JSON.parse(init.body);
      calls.push(rows);
      return Response.json({ rows: rows.map(({ article, extension }) => {
        if (article === missing.article && !missingFixed) return { found: false };
        if (article === ambiguous.article) return { found: false, ambiguous: true };
        return { found: true, extension, path: String.raw`\\ZZZ\печать\Бокс` + `\\${article}(${extension}).cdr` };
      }) });
    } },
  };
  const manager = { id: "manager", role: "manager", displayName: "Руководитель" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "reviewer", role: "manager", displayName: "Константин Быков" };
  const source = { kind: "standalone", id: "legacy-batch", name: "Без поставки" };
  await createLayoutRequests(bindings, { requestId: "batch-fixture", source,
    rows: [exact, missing, stale, generic, resolved, ambiguous, conflicting] }, { actor: manager });

  const invoke = (principal, input) => localLayoutApi({ bindings, principal, input,
    url: new URL("https://zzz:8671/api/layout-workflow") });
  const handoff = (principal, rows) => invoke(principal, { action: "handoff-batch", rows });
  await assert.rejects(handoff(manager, [exact]), { status: 403 });
  await assert.rejects(handoff(reviewer, [exact]), { status: 403 });
  await assert.rejects(handoff(designer, []), { status: 400 });
  await assert.rejects(handoff(designer, Array.from({ length: 61 }, () => exact)), { status: 400 });
  assert.deepEqual(calls, []);

  const duplicate = { ...exact, article: exact.article.toLowerCase(), extension: "cbi" };
  const response = await handoff(designer, [exact, missing, stale, generic, ambiguous, conflicting, duplicate,
    { ...conflicting, expectedRevision: 2 }, null, resolved]);
  assert.equal(response.ok, true);
  assert.deepEqual(response.rows.map(row => row.ok), [true, false, false, true, false, false, true, false, false, true]);
  assert.equal(response.rows[0].task.status, "review");
  assert.deepEqual(response.rows[0], response.rows[6]);
  assert.match(response.rows[1].message, /не найден/iu);
  assert.match(response.rows[2].message, /состояние задания изменилось/iu);
  assert.equal(response.rows[3].extension, "");
  assert.equal(response.rows[3].task.extension, "D");
  assert.equal(response.rows[3].reused, true);
  assert.equal(response.rows[3].task.id, response.rows[9].task.id);
  assert.match(response.rows[4].message, /несколько файлов/iu);
  assert.match(response.rows[5].message, /разные версии/iu);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].filter(row => row.article === exact.article).length, 1);
  assert.equal(calls[0].filter(row => row.article === generic.article).length, 1);
  const reviewEvents = async () => (await readLayoutEvents(bindings)).filter(event => event.kind === "review");
  assert.deepEqual((await reviewEvents()).map(event => event.articles[0].article).sort(), [exact.article, generic.article]);

  await handoff(designer, [exact, generic]);
  assert.equal((await invoke(designer, { ...exact, action: "handoff" })).task.status, "review");
  assert.equal(calls.length, 1);
  assert.equal((await reviewEvents()).length, 2);

  missingFixed = true;
  assert.equal((await handoff(designer, [missing])).rows[0].task.status, "review");
  assert.deepEqual(calls[1], [{ article: missing.article, extension: missing.extension }]);
  assert.equal((await reviewEvents()).length, 3);
});

test("an existing layout is handed off with the current catalog code from either action", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "reviewer", role: "manager", displayName: "Константин Быков" };
  const source = { kind: "stock", id: "2b760633-b334-45a0-8236-476ed8001936", name: "Запасы склад · Заявка №6" };
  const first = { article: "PT0003.A0007", extension: "CBI", department: "roll" };
  const second = { article: "PT0003.A0008", extension: "CBI", department: "roll" };
  const fallback = { article: "PT0003.A0009", extension: "CP", department: "roll" };
  const catalog = new Map([[first.article, "X"], [second.article, "X"], [fallback.article, "CP"]]);
  const files = [];
  const file = (article, extension) => String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO` + `\\${article}(${extension}).cdr`;
  let newFileReady = false;
  let catalogUnavailable = false;
  const matches = ({ article, extension }) => article === first.article && extension === "X" && !newFileReady
    ? { found: false } : { found: true, extension, path: file(article, extension) };
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog,
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (target, init) => {
      const request = JSON.parse(init.body);
      if (target.endsWith("/find-batch")) {
        files.push(request.rows);
        return Response.json({ rows: request.rows.map(matches) });
      }
      files.push([request]);
      return Response.json(matches(request));
    } },
  };
  const fetcher = async (_url, init) => {
    if (catalogUnavailable) return Response.json({ ok: false }, { status: 503 });
    const { market, articles } = JSON.parse(init.body);
    return Response.json({ ok: true, entries: market === "OZON"
      ? articles.filter(article => catalog.has(article)).map(article => ({ article, printExtension: catalog.get(article) })) : [] });
  };
  await createLayoutRequests(bindings, { requestId: "before-catalog-edit", source, rows: [first, second, fallback] },
    { actor: { id: "manager", role: "manager" } });
  const invoke = (principal, input) => localLayoutApi({ bindings, principal, input, fetcher,
    url: new URL("https://zzz:8671/api/layout-workflow") });
  const handoff = { ...first, action: "handoff", expectedRevision: 1, catalogExtension: "D", fileExtension: "G" };
  catalogUnavailable = true;
  await assert.rejects(invoke(designer, handoff), { status: 503, code: "layout_catalog_unavailable" });
  assert.equal(files.length, 0);
  catalogUnavailable = false;
  await assert.rejects(invoke(designer, handoff), { status: 409, code: "layout_file_unconfirmed" });
  assert.deepEqual(files[0], [{ article: first.article, extension: "X" }]);
  assert.equal((await invoke(reviewer)).rows.find(row => row.article === first.article).status, "designer");

  newFileReady = true;
  const { task } = await invoke(designer, handoff);
  assert.equal(task.status, "review");
  assert.equal(task.extension, "X");
  assert.equal(task.filePath, file(first.article, "X"));
  assert.equal(task.sources[0].id, source.id);
  assert.ok(task.createdAt && task.handedOffAt);
  const batch = await invoke(designer, { action: "handoff-batch", rows: [second, fallback].map(row => ({ ...row, expectedRevision: 1 })) });
  assert.deepEqual(batch.rows.map(row => [row.ok, row.extension, row.task.extension]), [[true, "CBI", "X"], [true, "CP", "CP"]]);
  assert.deepEqual(files[2], [{ article: second.article, extension: "X" }, { article: fallback.article, extension: "CP" }]);
  assert.equal((await invoke(reviewer)).rows.find(row => row.article === first.article).extension, "X");

  catalog.set(first.article, "D");
  assert.deepEqual((await invoke(designer, handoff)).task, task);
  assert.equal(files.length, 3);
  assert.deepEqual((await readLayoutEvents(bindings)).filter(event => event.kind === "review")
    .map(event => [event.article, event.extension, event.filePath]).sort(), [[first.article, "X", file(first.article, "X")],
    [second.article, "X", file(second.article, "X")], [fallback.article, "CP", file(fallback.article, "CP")]]);
});

test("the standalone layout keeps its assigned XPA file even when Printing catalog uses X", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const principal = { id: "manager", role: "manager" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const rows = ["TEST35.A0350", "TEST35.A0351"].map(article => ({ article, extension: "XPA" }));
  const path = article => String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO` + `\\${article}(XPA).cdr`;
  const requested = [];
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog,
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (_target, init) => {
      const request = JSON.parse(init.body);
      const files = (request.rows || [request]).map(pair => {
        requested.push(pair);
        return { ...pair, found: pair.extension === "XPA", path: path(pair.article) };
      });
      return Response.json(request.rows ? { rows: files } : files[0]);
    } },
  };
  const fetcher = async (_url, init) => Response.json({ ok: true,
    entries: JSON.parse(init.body).articles.map(article => ({ article, printExtension: "X" })) });
  const invoke = (actor, input) => localLayoutApi({ bindings, principal: actor, input, fetcher,
    url: new URL("https://zzz:8671/api/layout-workflow") });
  const { created } = await invoke(principal, { action: "create-standalone", rows });
  assert.equal(created, 2);
  const { rows: view } = await invoke(principal);
  assert.deepEqual(view.map(({ extension, catalogExtension, keepStandaloneCode }) => [extension, catalogExtension, keepStandaloneCode]),
    [["XPA", "X", true], ["XPA", "X", true]]);
  const actions = rows.map(row => ({ ...row, expectedRevision: 1 }));
  const { task } = await invoke(designer, { ...actions[0], action: "handoff" });
  const { rows: batch } = await invoke(designer, { action: "handoff-batch", rows: [actions[1]] });
  assert.deepEqual(requested, rows);
  assert.deepEqual([task, batch[0].task].map(row => [row.status, row.extension, row.filePath]),
    rows.map(({ article }) => ["review", "XPA", path(article)]));
});

test("a standalone batch groups new work and links pending tasks without repeating notifications", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const manager = { id: "manager", role: "manager", name: "Руководитель" };
  const imported = { article: "ZZ0002.A0001", extension: "D" };
  const approved = { article: "ZZ0002.A0002", extension: "D" };
  const existing = { article: "ZZ0002.A0003", extension: "D" };
  const first = { article: "ZZ0002.A0004(OZ)", extension: "D" };
  const second = { article: "ZZ0002.A0004(OZ)", extension: "CBI" };
  const sharedFirst = { ...first, article: "ZZ0002.A0004" };
  const sharedSecond = { ...second, article: "ZZ0002.A0004" };
  await importLayoutRegistry(bindings, { rows: [{ article: imported.article }] }, { actor: manager });
  await createLayoutRequests(bindings, {
    requestId: "previous-supply", source: { id: "supply-1", kind: "supply", name: "Поставка" },
    rows: [approved, existing],
  }, { actor: manager });
  await DB.prepare("UPDATE ritm_layout_workflow SET status='approved' WHERE article=? AND extension=?")
    .bind(approved.article, approved.extension).run();
  const request = (rows, principal = manager) => localLayoutApi({
    bindings, principal, url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { action: "create-standalone", rows },
  });
  await assert.rejects(request([]), { status: 400 });
  await assert.rejects(request([first, { article: "НЕ СОЗДАВАТЬ?" }]), { status: 400, message: /^Строка 2\./u });
  await assert.rejects(request([first], { id: "box", role: "box" }), { status: 401 });
  const rows = [first, existing, imported, second, approved, { ...first, article: first.article.toLowerCase(), extension: "d" }];
  const batch = await request(rows);
  assert.equal(batch.created, 2);
  assert.deepEqual(batch.skipped, []);
  assert.deepEqual(batch.approved, [imported, approved]);
  assert.deepEqual(batch.tasks.map(({ article, extension }) => ({ article, extension })), [sharedFirst, existing, sharedSecond]);
  assert.equal(batch.source.kind, "standalone");
  assert.ok(batch.tasks.every(task => task.sources.some(source => source.id === batch.source.id)));
  const attached = await DB.prepare("SELECT article,extension FROM ritm_layout_sources WHERE source_id=?").bind(batch.source.id).all();
  assert.equal(attached.results.length, 3);
  const events = await readLayoutEvents(bindings);
  assert.equal(events.length, 2);
  const notice = events.find(event => event.source.id === batch.source.id);
  assert.deepEqual(notice.articles, [sharedSecond, sharedFirst]);
  const url = new URL(layoutNoticeLink(notice).url);
  assert.equal(url.origin + url.pathname, "https://zzz:8673/layouts");
  assert.equal(url.searchParams.get("sourceKind"), "standalone");
  assert.equal(url.searchParams.get("sourceId"), batch.source.id);
  const retry = await request([...rows].reverse());
  assert.equal(retry.created, 0);
  assert.equal(retry.source.id, batch.source.id);
  assert.equal((await readLayoutEvents(bindings)).length, 2);
  const noWork = await request([approved, imported]);
  assert.deepEqual(noWork, { ok: true, source: null, tasks: [], created: 0, approved: [approved, imported], skipped: [] });

  const third = { article: "ZZ0002.A0005", extension: "D" };
  const fourth = { article: "ZZ0002.A0006", extension: "D" };
  // D1 serializes batches. The SQLite test adapter shares a single connection.
  const transact = DB.batch.bind(DB);
  let idle = Promise.resolve();
  DB.batch = statements => {
    const result = idle.then(() => transact(statements));
    idle = result.then(() => undefined, () => undefined);
    return result;
  };
  const [a, b] = await Promise.all([
    request([third, fourth]), request([third], { ...manager, id: "second-manager" }),
  ]);
  assert.equal(a.created + b.created, 2);
  assert.equal(a.tasks.length + b.tasks.length, 3);
  const newEvents = (await readLayoutEvents(bindings)).filter(event => [a.source.id, b.source.id].includes(event.source.id));
  assert.equal(newEvents.flatMap(event => event.articles).length, 2);
});

test("standalone Xerox batch resolves all four X cards and reaches Printing without duplicate requests", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const articles = ["CS0003.A6029", "CS0003.A6032", "RT0001.A0051", "PT0003.A0070"];
  const request = () => localLayoutApi({
    bindings, principal: { id: "manager", role: "manager" }, url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { action: "create-standalone", rows: articles.map(article => ({ article })) },
    fetcher: async (_, init) => Response.json({ ok: true, entries: JSON.parse(init.body).articles
      .map(article => ({ article, printExtension: "X" })) }),
  });
  const first = await request();
  assert.equal(first.created, 4);
  assert.deepEqual(first.skipped, []);
  assert.equal((await request()).created, 0);
  const result = await layoutPrintingStatuses(bindings, {});
  assert.ok(result.requiredExtensions.includes("X"));
  assert.deepEqual(result.rows.map(row => [row.article, row.extension, row.status]).sort(),
    articles.map(article => [article, "X", "designer"]).sort());
  assert.equal((await readLayoutEvents(bindings)).length, 1);

  const pair = { article: articles[0], extension: "X" };
  bindings.RITM_LOCAL_LAYOUT_FILES = { fetch: async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), pair);
    return Response.json({ found: true, path: String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO\CS0003.A6029(X).cdr` });
  } };
  const update = (displayName, action, expectedRevision, extra = {}) => localLayoutApi({
    bindings, principal: { id: displayName, role: "manager", displayName }, url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { ...pair, action, expectedRevision, ...extra },
  });
  const forPrinting = async () => (await layoutPrintingStatuses(bindings, {})).rows.find(row => row.article === pair.article);
  await update("Кирилл Хохлов", "handoff", 1);
  assert.equal((await forPrinting()).status, "review");
  await update("Константин Быков", "approve", 2, { xeroxMultiple: 8 });
  const ready = await forPrinting();
  assert.deepEqual([ready.status, ready.extension, ready.xeroxMultiple], ["approved", "X", 8]);
  assert.equal((await request()).created, 0);
  assert.equal((await forPrinting()).status, "approved");
});

test("standalone requests use confirmed catalog extensions and skip only ineligible known cards", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const principal = { id: "manager", role: "manager" };
  const article = suffix => `ZZ0070.A${suffix}`;
  const explicit = { article: article("0001"), extension: "CPB" };
  const resolved = { article: article("0002"), extension: "CBI" };
  const wrong = { article: article("0003"), extension: "UD" };
  const noExtension = { article: article("0004"), extension: "" };
  const conflicting = { article: article("0005"), extension: "" };
  const unlisted = { article: article("0006"), extension: "" };
  const unlistedWithExtension = { article: article("0007"), extension: "MU" };
  const resolvedDisallowed = { article: article("0008"), extension: "" };
  const codes = { WB: [[resolved.article, "cbi"], [wrong.article, "CBI"], [noExtension.article, ""],
    [conflicting.article, "D"], [resolvedDisallowed.article, "U3"]],
    OZON: [[resolved.article, "CBI"], [conflicting.article, "G"]] };
  const seen = new Map();
  const fetcher = async (target, init) => {
    assert.equal(target, assemblyCatalog.RITM_ASSEMBLY_V2_TARGET_URL + "/api/ritm/production-catalog");
    assert.equal(init.method, "POST");
    const { market, articles } = JSON.parse(init.body);
    seen.set(market, articles);
    return Response.json({ ok: true, entries: codes[market].filter(([key]) => articles.includes(key))
      .map(([article, printExtension]) => ({ article, printExtension })) });
  };
  const request = input => localLayoutApi({ bindings, fetcher, principal, url: new URL("https://zzz:8671/api/layout-workflow"),
    input: { action: "create-standalone", ...input } });
  const batch = await request({ rows: [explicit, { article: resolved.article }, wrong, noExtension, conflicting,
    unlisted, unlistedWithExtension, resolvedDisallowed] });
  assert.equal(batch.created, 3);
  assert.deepEqual([...seen.keys()].sort(), ["OZON", "WB"]);
  for (const examined of seen.values()) {
    assert.deepEqual([...examined].sort(), [resolved, wrong, noExtension, conflicting, unlisted, unlistedWithExtension, resolvedDisallowed]
      .map(row => row.article).sort());
  }
  assert.deepEqual(batch.tasks.map(row => row.article).sort(), [explicit, resolved, unlistedWithExtension].map(row => row.article));
  assert.equal(batch.tasks.find(row => row.article === resolved.article).extension, "CBI");
  assert.equal(batch.tasks.find(row => row.article === unlistedWithExtension.article).extension, "MU");
  const skipped = batch.skipped.map(({ article, reason }) => [article, reason]);
  assert.deepEqual(skipped, [[wrong.article, "disallowed"], [noExtension.article, "extension_unresolved"],
    [conflicting.article, "extension_unresolved"], [unlisted.article, "extension_required"], [resolvedDisallowed.article, "disallowed"]]);
  const events = await readLayoutEvents(bindings);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].articles.map(row => row.article).sort(), batch.tasks.map(row => row.article).sort());

  const single = await request(wrong);
  assert.deepEqual({ ok: single.ok, created: single.created, task: single.task }, { ok: true, created: false, task: null });
  assert.equal(single.skipped[0].reason, "disallowed");
  const singleNew = await request(unlisted);
  assert.equal(singleNew.task, null);
  assert.equal(singleNew.skipped[0].reason, "extension_required");
  const allSkipped = await request({ rows: [wrong, noExtension, unlisted] });
  assert.equal(allSkipped.source, null);
  assert.equal(allSkipped.created, 0);
  assert.deepEqual(allSkipped.tasks, []);
  assert.equal(allSkipped.skipped.length, 3);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
});

test("editing approved registry numbers is exact, audited and independent of the notification queue", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const principal = { id: "reviewer", role: "manager", name: "Константин Быков", displayName: "Константин Быков" };
  const article = "AS0010.A4897";
  const legacy = { article, extension: "", rollMultiple: 15, xeroxMultiple: 8 };
  const variant = { article, extension: "CBI", rollMultiple: 10 };
  const seed = { rows: [legacy, variant] };
  await importLayoutRegistry(bindings, seed, { actor: principal });
  const url = new URL("https://zzz:8671/api/layout-workflow?view=catalog");
  const request = (input, actor = principal) => localLayoutApi({ bindings, url, input, principal: actor });
  const edit = { action: "edit-approved", article, extension: "", expectedRevision: 1, rollMultiple: 20, xeroxMultiple: null };
  assert.equal((await request()).canEditApproved, true);
  await assert.rejects(request(edit, { id: "box", role: "box" }), { status: 401 });
  await assert.rejects(request({ ...edit, extension: undefined }), { status: 400 });
  await assert.rejects(request({ ...edit, rollMultiple: 10_000_001 }), { status: 400 });
  await assert.rejects(request({ ...edit, extension: "D" }), { status: 404 });
  const updated = await request(edit);
  assert.equal(updated.task.status, "approved");
  assert.equal(updated.task.source, "import");
  assert.equal(updated.task.revision, 2);
  assert.equal(updated.task.updatedBy, principal.name);
  assert.equal(updated.task.rollMultiple, 20);
  assert.equal(updated.task.xeroxMultiple, null);
  assert.deepEqual(await request(edit), updated);
  await assert.rejects(request({ ...edit, rollMultiple: 22 }, { ...principal, id: "second" }), { status: 409 });
  await importLayoutRegistry(bindings, seed, { actor: principal });
  const values = await layoutCatalogMultiplicities(bindings, [{ article, extension: "D" }, variant]);
  assert.deepEqual(values.rows.map(row => [row.extension, row.rollMultiple, row.xeroxMultiple]), [
    ["D", 20, null], ["CBI", 10, null],
  ]);
  assert.deepEqual(await readLayoutEvents(bindings), []);
});

test("the catalog shares an approved layout with the Ozon card for the same print code", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const actor = { id: "manager", name: "Проверяющий", role: "manager" };
  const base = { article: "AS0011.A4920", extension: "CBI" };
  const ozon = { ...base, article: base.article + "(OZ)" };
  const legacy = { article: "AS0011.A4921", extension: "" };
  const legacyOzon = { article: legacy.article + "(OZ)", extension: "CBI" };
  const separate = { article: "AS0011.A4922(OZ)", extension: "CBI" };
  await importLayoutRegistry(bindings, { rows: [
    { ...base, rollMultiple: 25 },
    { ...legacy, rollMultiple: 15 },
    { ...separate, article: "AS0011.A4922", rollMultiple: 10 },
    { ...separate, rollMultiple: 20 },
  ] }, { actor });

  const { rows } = await layoutCatalogMultiplicities(bindings, [
    base, ozon, { ...ozon, extension: "X" }, legacyOzon, separate,
  ]);
  assert.deepEqual(rows.map(({ article, extension, rollMultiple }) => [article, extension, rollMultiple]), [
    [base.article, "CBI", 25],
    [ozon.article, "CBI", 25],
    [legacyOzon.article, "CBI", 15],
    [separate.article, "CBI", 20],
  ]);

  await localLayoutApi({ bindings, principal: { ...actor, displayName: "Константин Быков" },
    url: new URL("https://zzz:8671/api/layout-workflow"), input: {
      ...separate, action: "set-availability", expectedAvailabilityRevision: 0,
      disabled: true, reason: "Макет больше не применяется",
    },
  });
  assert.deepEqual((await layoutCatalogMultiplicities(bindings, [separate])).rows, []);
});

test("an approved Ozon layout resolves an existing WB designer task and prevents repeated requests", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const actor = { id: "manager", name: "Руководитель", role: "manager" };
  const wb = { article: "CS0003.A6029", extension: "X", department: "box" };
  const oz = { ...wb, article: `${wb.article}(OZ)` };
  await createLayoutRequests(bindings, { requestId: "old-wb-task", source: { id: "wb-supply", kind: "supply", name: "WB Москва" }, rows: [wb] }, { actor });
  await importLayoutRegistry(bindings, { rows: [{ ...oz, xeroxMultiple: 4 }] }, { actor });
  const states = await lookupSharedLayouts(bindings, [wb, oz, { ...wb, extension: "CBI" }]);
  assert.equal(states[0].approved.article, oz.article);
  assert.equal(states[0].approved.xeroxMultiple, 4);
  assert.equal(states[1].approved.article, oz.article);
  assert.equal(states[2].approved, null);
  const workspace = await readLayoutWorkspace(bindings, new URL("https://zzz:8671/api/layout-workflow"), "designer", emptyCatalog);
  assert.equal(workspace.taskCounts.new, 0);
  assert.equal(workspace.rows.some(row => row.article === wb.article && row.status === "designer"), false);
  const repeat = await createLayoutRequests(bindings, { requestId: "new-wb-supply", source: { id: "wb-next", kind: "supply", name: "WB СПБ" }, rows: [wb] }, { actor });
  assert.equal(repeat.created, 0);
  assert.equal((await readLayoutWorkflow(bindings)).tasks.length, 1, "historical pending task is retained");
  assert.deepEqual((await layoutCatalogMultiplicities(bindings, [wb, oz])).rows.map(row => row.xeroxMultiple), [4, 4]);
});

test("designer queue uses the active registry by article, without granting another print format", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const actor = { id: "manager", name: "Руководитель", role: "manager" };
  const roll = { article: "CS0003.A6029", extension: "CBI", department: "roll" };
  const second = { ...roll, article: "ZD0002.A0094" };
  const box = { article: roll.article + "(OZ)", extension: "X", xeroxMultiple: 4 };
  const queue = (q = "") => readLayoutWorkspace(bindings, new URL("https://zzz:8671/api/layout-workflow?q=" + q), "designer", emptyCatalog);
  await createLayoutRequests(bindings, { requestId: "wb-two", source: { id: "wb", kind: "supply", name: "WB" }, rows: [roll, second] }, { actor });
  assert.equal((await queue()).taskCounts.new, 2);
  await importLayoutRegistry(bindings, { rows: [box] }, { actor });
  for (const q of ["", "CBI", "CS0003.A6029"]) {
    const { rows, taskCounts } = await queue(q);
    assert.equal(taskCounts.new, 1);
    assert.deepEqual(rows.map(row => row.article), q.startsWith("CS") ? [] : [second.article]);
  }
  assert.equal((await lookupSharedLayouts(bindings, [roll]))[0].approved, null);
  assert.equal((await readLayoutWorkflow(bindings)).tasks.length, 2);
  await DB.prepare("INSERT INTO ritm_layout_availability VALUES(?,?,1,1,'test','2026-12-28','manager','id')").bind(box.article, box.extension).run();
  assert.equal((await queue()).taskCounts.new, 2);
});

test("new WB and Ozon requests create one shared task while retaining both supply links", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const actor = { id: "manager", name: "Руководитель", role: "manager" };
  const wb = { article: "TEST0001.A0001", extension: "X", department: "box" };
  const oz = { ...wb, article: `${wb.article}(OZ)` };
  const first = await createLayoutRequests(bindings, { requestId: "oz-first", source: { id: "oz", kind: "supply", name: "Ozon" }, rows: [oz] }, { actor });
  const second = await createLayoutRequests(bindings, { requestId: "wb-next", source: { id: "wb", kind: "supply", name: "WB" }, rows: [wb] }, { actor });
  assert.equal(first.created, 1);
  assert.equal(second.created, 0);
  const { tasks } = await readLayoutWorkflow(bindings);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].article, wb.article);
  assert.deepEqual(tasks[0].sources.map(source => source.id).sort(), ["oz", "wb"]);
  assert.equal((await lookupSharedLayouts(bindings, [oz]))[0].task.id, tasks[0].id);
});

test("existing article-only jobs preserve their group and dates when a CDR resolves the exact variant", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const first = "GI0001.A0018";
  const second = "GI0001.A0019";
  const roots = String.raw`\\ZZZ\печать\Бокс\!НОВЫЙ FBO`;
  const prefix = roots + "\\";
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    ...assemblyCatalog,
    RITM_LOCAL_LAYOUT_FILES: { fetch: async (_url, init) => {
      const { article, extension } = JSON.parse(init.body);
      if (article === first && !extension) return Response.json({ found: false, ambiguous: true });
      const suffix = extension ? `(${extension})` : "";
      return Response.json({ found: true, extension, path: `${prefix}${article}${suffix}.cdr` });
    } },
  };
  const manager = { id: "manager", role: "manager", displayName: "Руководитель" };
  const designer = { id: "designer", role: "manager", displayName: "Кирилл Хохлов" };
  const reviewer = { id: "review", role: "manager", displayName: "Константин Быков" };
  const request = (principal, input) => localLayoutApi({
    bindings, principal, url: new URL("https://zzz:8671/api/layout-workflow"), input, fetcher: emptyCatalog,
  });
  const source = { id: "legacy-group", kind: "standalone", name: "Без поставки" };
  const legacyRows = [{ article: first }, { article: second, extension: "" }];
  await createLayoutRequests(bindings, { requestId: "legacy-group-create", source, rows: legacyRows }, { actor: manager });
  const batch = await readLayoutWorkflow(bindings, { source, tasksOnly: true });
  assert.deepEqual(batch.tasks.map(row => row.extension), ["", ""]);
  const opened = batch.tasks.find(row => row.article === first);
  assert.ok(opened.createdAt);
  assert.equal(opened.handedOffAt, null);
  const handoff = { action: "handoff", article: first, extension: "", expectedRevision: 1 };
  await assert.rejects(request(designer, handoff), { status: 409, code: "layout_file_ambiguous" });
  const sent = await request(designer, { ...handoff, fileExtension: "d" });
  assert.equal(sent.task.extension, "D");
  assert.equal(sent.task.status, "review");
  assert.equal(sent.task.createdAt, opened.createdAt);
  assert.ok(sent.task.handedOffAt >= opened.createdAt);
  assert.equal(sent.task.sources[0].id, source.id);
  assert.equal((await request(designer, { ...handoff, fileExtension: "d" })).eventId, sent.eventId);
  const bare = await request(designer, { ...handoff, article: second });
  assert.equal(bare.task.fileName, second + ".cdr");
  assert.equal(bare.task.extension, "");
  const accepted = await request(reviewer, {
    action: "approve", article: first, extension: "D", expectedRevision: sent.task.revision, rollMultiple: 5,
  });
  assert.ok(accepted.task.approvedAt >= sent.task.handedOffAt);
  const after = await readLayoutWorkflow(bindings, { source, tasksOnly: true });
  assert.deepEqual(after.tasks.map(row => row.extension).sort(), ["", "D"]);
  assert.deepEqual((await readLayoutEvents(bindings)).map(event => [event.kind, event.articles[0].extension]), [
    ["request", ""], ["review", "D"], ["review", ""], ["approved", "D"],
  ]);
  assert.equal(await DB.prepare("SELECT count(*) n FROM ritm_layout_workflow WHERE article=?").bind(first).first("n"), 1);
});

test("a resolved article links to an existing review and creates no duplicate notice", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const article = "GI0001.A0018";
  const path = String.raw`\\ZZZ\печать\Бокс\GI0001.A0018(D).cdr`;
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true",
    ...assemblyCatalog,
    RITM_LOCAL_LAYOUT_FILES: { fetch: async () => Response.json({ found: true, extension: "D", path }) } };
  const auth = {
    manager: { id: "manager", role: "manager" },
    designer: { id: "designer", role: "manager", displayName: "Кирилл Хохлов" },
  };
  const request = (actor, input) => localLayoutApi({
    bindings, url: new URL("https://zzz:8671/api/layout-workflow"), principal: auth[actor], input, fetcher: emptyCatalog,
  });
  const generic = { id: "legacy-article-only", kind: "standalone", name: "Без поставки" };
  await createLayoutRequests(bindings, { requestId: "legacy-article-create", source: generic, rows: [{ article }] },
    { actor: auth.manager });
  const exact = await request("manager", { action: "create-standalone", rows: [{ article, extension: "D" }] });
  const handoff = { action: "handoff", article, expectedRevision: 1 };
  await request("designer", { ...handoff, extension: "D" });
  const merged = await request("designer", { ...handoff, extension: "" });
  assert.equal(merged.reused, true);
  assert.equal(merged.task.status, "review");
  assert.equal(merged.eventId, null);
  assert.deepEqual(merged.task.sources.map(source => source.id).sort(), [generic.id, exact.source.id].sort());
  assert.equal((await readLayoutEvents(bindings)).filter(event => event.kind === "review").length, 1);
});

test("layout edit X to XP is retried in order after Assembly goes offline", async t => {
  const {deliverLayoutChanges} = await import("../worker/cloud/layoutCatalogMoves.js");
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, ...assemblyCatalog, RITM_LOCAL_D1_PRODUCTION:"true", RITM_LOCAL_LAYOUTS:"true" };
  const pair = {article:"KS0023.A7869",extension:"X",department:"box"};
  await createLayoutRequests(bindings, {source:{kind:"stock",id:"stock1",name:"Запасы"}, requestId:"fixture-request",rows:[pair]},
    {actor:{id:"manager",role:"manager"}});
  const sent=[];
  const fetcher=async (url,init)=>{
    assert.match(url,/production-extensions$/);
    sent.push(JSON.parse(init.body).layoutEdit);
    return sent.length===1 ? new Response("",{status:503}) : Response.json({ok:true,matched:2,updated:2});
  };
  const args={bindings,fetcher,principal:{id:"reviewer",role:"manager",displayName:"Константин Быков"},
    url:new URL("https://zzz:8671/api/layout-workflow"),
    input:{...pair,action:"edit-extension",nextExtension:"XP",expectedRevision:1}};
  const reply=await localLayoutApi(args);
  assert.equal(reply.task.extension,"XP");
  assert.equal(sent.length,1);
  await deliverLayoutChanges(bindings,fetcher);
  await localLayoutApi(args);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[0],sent[1]);
  assert.deepEqual(sent[0],{id:sent[0].id,article:pair.article,from:"X",to:"XP"});
});
