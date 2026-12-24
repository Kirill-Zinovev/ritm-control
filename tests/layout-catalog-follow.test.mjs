import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import { createLayoutRequests, installLayoutWorkflow, readLayoutEvents, readLayoutWorkflow, takeLayoutTask }
  from "../worker/cloud/layout-workflow.js";
import { isDesignTask } from "../worker/cloud/layout-workflow-store.js";
import { runLocalCatalogRouteTick } from "../worker/cloud/localCatalogRouteTick.mjs";
import { followLayoutCatalogChanges, readLayoutWorkspace } from "../worker/cloud/localLayoutWorkflow.js";

const origin = { kind: "standalone", id: "designer-group", name: "Без поставки" };
const manager = { actor: { id: "manager", role: "manager" } };
const future = () => new Date(Date.now() + 1000).toISOString();
const change = (article, to, { id = "catalog-edit:" + article, createdAt = future() } = {}) => ({
  id, createdAt, before: { article, machine: "2-GO", printExtension: "CBI" },
  after: { article, machine: "2-GO", printExtension: to },
});

async function setup(t, pairs) {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await installLayoutWorkflow(DB);
  const request = (requestId, rows) => createLayoutRequests(bindings, { requestId, source: origin, rows }, manager);
  await request("original-request", pairs);
  return { bindings, request };
}

test("the normal catalog tick follows a code-only edit for an unstarted task and keeps the original grouped request", async t => {
  const article = "TEST.A0001";
  const { bindings } = await setup(t, [{ article, extension: "CBI" }, { article, extension: "XPA" }]);
  const before = (await readLayoutWorkflow(bindings)).tasks.find(row => row.extension === "CBI");
  const notifications = await readLayoutEvents(bindings);
  const edits = [change(article + "(OZ)", "D")];
  const recent = new Map([["localCatalogRouteStartedAt", Date.now() - 10_000]]);
  const options = {
    readPage: async () => ({ changes: edits, nextCursor: "fixture-cursor", hasMore: false }),
    readCatalog: async (_bindings, market, articles) => {
      assert.deepEqual(articles, [article]);
      assert.ok(market === "OZON" || market === "WB");
      return [{ article, printExtension: "D" }];
    },
    readSupplies: async () => assert.fail("This edit needs no supply transfer"),
    sendPrinting: async () => assert.fail("The layout sync must not write production jobs"),
  };
  const store = { withScope: callback => callback({
    operations: new Map(),
    meta(...args) {
      return args.length > 1 ? recent.set(...args) : recent.get(...args);
    },
  }) };
  await runLocalCatalogRouteTick(bindings, store, options);
  const tasks = (await readLayoutWorkflow(bindings)).tasks;
  assert.deepEqual(tasks.map(row => row.extension).sort(), ["D", "XPA"]);
  const updated = tasks.find(row => row.extension === "D");
  assert.equal(updated.status, "designer");
  assert.equal(updated.designerStartedAt, null);
  assert.equal(updated.filePath, null);
  assert.equal(updated.createdAt, before.createdAt);
  assert.equal(updated.sources[0].id, origin.id);
  assert.equal(updated.revision, before.revision + 1);
  assert.deepEqual(await readLayoutEvents(bindings), notifications);
  assert.equal(recent.get("localCatalogRouteCursor"), "fixture-cursor");
  await runLocalCatalogRouteTick(bindings, store, options);
  assert.deepEqual((await readLayoutWorkflow(bindings)).tasks, tasks);
});

test("the exact older code follows confirmed Xerox, while competing codes, later tasks and started tasks stay untouched", async t => {
  const [unstarted, started, collision, later] = ["A0001", "A0002", "A0003", "A0004"].map(code => "TEST." + code);
  const oldPairs = [unstarted, started, collision, later].map(article => ({ article, extension: "CBI" }));
  const { bindings, request } = await setup(t, oldPairs);
  await request("existing-target", [{ article: collision, extension: "X" }]);
  await takeLayoutTask(bindings, { requestId: "taken", ...oldPairs[1], expectedRevision: 1 },
    { actor: { id: "designer", role: "designer" } });
  const { tasks: before } = await readLayoutWorkflow(bindings);
  const edits = oldPairs.map(({ article }) => change(article, "X", {
    createdAt: article === later ? "2026-01-01T10:00:00.000Z" : future(),
  }));
  const catalog = stable => async (_bindings, market, articles) =>
    articles.map(article => ({ article, printExtension: market === "WB" && !stable ? "CBI" : "X" }));
  await followLayoutCatalogChanges(bindings, edits, null, catalog(false));
  assert.deepEqual((await readLayoutWorkflow(bindings)).tasks, before);
  await followLayoutCatalogChanges(bindings, edits, null, async (_bindings, market, articles) =>
    articles.map(article => ({ article, printExtension: market === "WB" ? "X" : "" })));
  assert.deepEqual((await readLayoutWorkflow(bindings)).tasks, before);
  await followLayoutCatalogChanges(bindings, edits, null, catalog(true));
  const { tasks: after } = await readLayoutWorkflow(bindings);
  const updated = after.find(task => task.article === unstarted);
  assert.equal(updated.extension, "X");
  assert.equal(updated.status, "designer");
  assert.ok(isDesignTask(updated));
  assert.equal(updated.sources[0].catalogRecoded, true);
  assert.deepEqual(after.filter(task => task.article !== unstarted), before.filter(task => task.article !== unstarted));
  const workspace = await readLayoutWorkspace(bindings, new URL("https://zzz:8671/api/layout-workflow"), "observer",
    async (_url, init) => Response.json({ ok: true, entries: await catalog(true)(bindings, "WB", JSON.parse(init.body).articles) }));
  assert.equal(workspace.rows.find(row => row.article === unstarted).extension, "X");
});
