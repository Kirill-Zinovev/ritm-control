import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import {
  checkLayoutPreview, initializeLocalLayouts, layoutCatalogMultiplicities, layoutPrintingStatuses, localLayoutApi,
} from "../worker/cloud/localLayoutWorkflow.js";
import { createLayoutRequests, installLayoutWorkflow, readLayoutEvents } from "../worker/cloud/layout-workflow.js";
import { cloudApi } from "../worker/cloud/runtime.js";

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
