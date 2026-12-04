import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import { checkLayoutPreview, initializeLocalLayouts, layoutCatalogMultiplicities, localLayoutApi } from "../worker/cloud/localLayoutWorkflow.js";
import { createLayoutRequests, installLayoutWorkflow, readLayoutEvents } from "../worker/cloud/layout-workflow.js";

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
