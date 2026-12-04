import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import {
  checkLayoutPreview, initializeLocalLayouts, layoutCatalogMultiplicities, layoutPrintingStatuses, localLayoutApi,
  readLayoutWorkspace, requestSourceLayouts,
} from "../worker/cloud/localLayoutWorkflow.js";
import { createLayoutRequests, importLayoutRegistry, installLayoutWorkflow, readLayoutEvents, readLayoutWorkflow } from "../worker/cloud/layout-workflow.js";
import { layoutNoticeLink } from "../worker/cloud/arkadyCards.js";
import { cloudApi } from "../worker/cloud/runtime.js";

const assemblyCatalog = {
  RITM_ASSEMBLY_V2_TARGET_URL: "https://assembly-v2.zinovevkirill234.chatgpt.site",
  RITM_ASSEMBLY_V2_FEED_SECRET: "4".repeat(64),
};
const emptyCatalog = async () => Response.json({ ok: true, entries: [] });

test("the layout list shows an unambiguous catalog code without changing an old task identity", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true", ...assemblyCatalog };
  const source = { kind: "standalone", id: "old-request", name: "Без поставки" };
  const rows = [{ article: "OLD.A0001", extension: "" }, { article: "OLD.A0002", extension: "" },
    { article: "OLD.A0003", extension: "CBI" }];
  await createLayoutRequests(bindings, { requestId: "old-layouts", source, rows }, { actor: { id: "manager", role: "manager" } });
  const fetcher = async (_url, init) => {
    const { market, articles } = JSON.parse(init.body);
    assert.deepEqual(articles, ["OLD.A0001", "OLD.A0002"]);
    return Response.json({ ok: true, entries: [
      { article: "OLD.A0001", printExtension: "cpb" },
      { article: "OLD.A0002", printExtension: market === "OZON" ? "CBI" : "D" },
    ] });
  };
  const url = new URL("https://zzz:8671/api/layout-workflow");
  const workspace = await readLayoutWorkspace(bindings, url, "observer", fetcher);
  assert.deepEqual(workspace.rows.map(row => [row.id, row.extension, row.catalogExtension]), [
    ['["OLD.A0001",""]', "", "CPB"], ['["OLD.A0002",""]', "", undefined],
    ['["OLD.A0003","CBI"]', "CBI", undefined],
  ]);
  const offline = await readLayoutWorkspace(bindings, url, "observer", async () => { throw new Error("offline"); });
  assert.deepEqual(offline.rows.map(row => row.catalogExtension), [undefined, undefined, undefined]);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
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
  assert.equal((await localLayoutApi({ ...parameters, input: approval, principal: reviewer })).task.status, "approved");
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
  const eligible = ["CB", "CBI", "CP", "CPB", "D", "G", "XPA"].map((extension, index) => candidate(index + 1, extension));
  const missingCard = candidate(8, "U5", { department: "roll", catalogMissing: true });
  const lines = [...eligible, missingCard, candidate(9, "U3"), candidate(10, "X"), candidate(11, "XPA2"),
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
  assert.deepEqual([...printing.requiredExtensions].sort(), ["CB", "CBI", "CP", "CPB", "D", "G", "XPA"]);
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
  assert.equal((await readLayoutEvents(bindings)).length, 2);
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
  assert.deepEqual(batch.tasks.map(({ article, extension }) => ({ article, extension })), [first, existing, second]);
  assert.equal(batch.source.kind, "standalone");
  assert.ok(batch.tasks.every(task => task.sources.some(source => source.id === batch.source.id)));
  const attached = await DB.prepare("SELECT article,extension FROM ritm_layout_sources WHERE source_id=?").bind(batch.source.id).all();
  assert.equal(attached.results.length, 3);
  const events = await readLayoutEvents(bindings);
  assert.equal(events.length, 2);
  const notice = events.find(event => event.source.id === batch.source.id);
  assert.deepEqual(notice.articles, [second, first]);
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
  const principal = { id: "manager", role: "manager", name: "Руководитель", displayName: "Руководитель" };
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
    ["request", ""], ["review", "D"], ["review", ""],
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
