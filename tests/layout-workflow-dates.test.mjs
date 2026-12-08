import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import {
  ackLayoutEvent, applyLayoutAction, createLayoutRequests, editApprovedLayoutMultiples,
  importLayoutRegistry, installLayoutWorkflow, lookupApprovedLayouts, readLayoutWorkflow,
} from "../worker/cloud/layout-workflow.js";
import { lookupStandaloneCandidates } from "../worker/cloud/layout-workflow-store.js";

test("workflow shows evidence-based milestones even after delivery, a return and a catalog edit", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const env = { DB, RITM_LOCAL_D1_PRODUCTION: "true" };
  await installLayoutWorkflow(DB);

  const creation = "2026-12-01T10:01:00.000Z";
  const firstReview = "2026-12-01T11:02:00.000Z";
  const returned = "2026-12-01T12:03:00.000Z";
  const otherReview = "2026-12-02T08:04:00.000Z";
  const lastReview = "2026-12-02T09:05:00.000Z";
  const approved = "2026-12-02T10:06:00.000Z";
  const edited = "2026-12-03T10:07:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(creation) });
  const at = iso => t.mock.timers.setTime(Date.parse(iso));

  const pair = { article: "AB0001.A0179", extension: "CBI" };
  const other = { ...pair, extension: "D" };
  const legacy = { article: "AA0001.A0014", extension: "" };
  const manager = { actor: { id: "manager", role: "manager" } };
  const designer = { actor: { id: "kirill", role: "designer" }, findFile: async ({ article, extension }) =>
    ({ found: true, path: `\\\\ZZZ\\Макеты\\${article}(${extension}).cdr`, extension }) };
  const reviewer = { actor: { id: "konstantin", role: "reviewer" } };
  const action = (item, id, type, revision, actor, extra = {}) => applyLayoutAction(env, {
    ...item, requestId: id, action: type, expectedRevision: revision, ...extra,
  }, actor);
  const dates = record => ({
    createdAt: record.createdAt, handedOffAt: record.handedOffAt, approvedAt: record.approvedAt,
  });

  await importLayoutRegistry(env, { rows: [legacy] }, manager);
  await createLayoutRequests(env, {
    requestId: "request",
    source: { id: "manual-section", kind: "standalone", name: "Без поставки" },
    rows: [pair, other],
  }, manager);
  await ackLayoutEvent(env, "request");
  assert.deepEqual(dates((await readLayoutWorkflow(env)).tasks[0]), {
    createdAt: creation, handedOffAt: null, approvedAt: null,
  });

  at(firstReview);
  await action(pair, "review-1", "handoff", 1, designer);
  at(returned);
  await action(pair, "returned", "return", 2, reviewer, { comment: "Проверить поля" });
  at(otherReview);
  await action(other, "review-other-variant", "handoff", 1, designer);
  at(lastReview);
  await action(pair, "review-2", "handoff", 3, designer);
  await ackLayoutEvent(env, "review-2");
  at(approved);
  await action(pair, "approved", "approve", 4, reviewer, { rollMultiple: 5 });
  at(edited);
  await editApprovedLayoutMultiples(env, {
    ...pair, requestId: "edited", expectedRevision: 5, rollMultiple: 6, xeroxMultiple: null,
  }, reviewer);

  const [selected, parallel, imported] = await lookupApprovedLayouts(env, [pair, other, legacy]);
  const actual = { createdAt: creation, handedOffAt: lastReview, approvedAt: approved };
  assert.deepEqual(dates(selected.approved), actual);
  assert.equal(selected.approved.updatedAt, edited);
  assert.deepEqual(dates(parallel.task), {
    createdAt: creation, handedOffAt: otherReview, approvedAt: null,
  });
  assert.deepEqual(dates(imported.approved), { createdAt: null, handedOffAt: null, approvedAt: null });
  const dashboard = await readLayoutWorkflow(env);
  assert.deepEqual(dates(dashboard.catalog.find(record => record.article === pair.article)), actual);
});

test("a draft with no extension is never a fallback for an exact print variant", async t => {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const env = { DB, RITM_LOCAL_D1_PRODUCTION: "true" };
  await installLayoutWorkflow(DB);
  const article = "AB0001.A0179";
  await DB.prepare(`INSERT INTO ritm_layout_workflow(article,extension,status,source,revision,updated_at,updated_by)
    VALUES(?,'','designer','manual',1,?,'Менеджер'),(?,'CBI','approved','import',1,?,'Импорт')`)
    .bind(article, "2026-12-01T10:00:00.000Z", article, "2026-12-01T10:00:00.000Z").run();

  assert.deepEqual(await lookupStandaloneCandidates(env, [article, article.toLowerCase(), "OTHER"]), [
    { article, extension: "", status: "designer" },
    { article, extension: "CBI", status: "approved" },
  ]);
  const [unresolved, existing, absent] = await lookupApprovedLayouts(env, [
    { article }, { article, extension: "CBI" }, { article, extension: "U3" },
  ]);
  assert.equal(unresolved.task.status, "designer");
  assert.equal(existing.approved.extension, "CBI");
  assert.equal(absent.task, null);
  assert.equal(absent.approved, null);
});
