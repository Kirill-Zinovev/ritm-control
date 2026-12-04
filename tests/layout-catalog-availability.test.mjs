import assert from "node:assert/strict";
import test from "node:test";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";
import { importLayoutRegistry, installLayoutWorkflow, lookupApprovedLayouts, readLayoutWorkflow } from "../worker/cloud/layout-workflow.js";
import {
  layoutAvailabilityFields, layoutAvailabilityJoin, setLayoutAvailability,
} from "../worker/cloud/layoutCatalogAvailability.js";

const pair = { article: "ZZ0001.A0001", extension: "CBI" };
const legacy = { article: "ZZ0002.A0002", extension: "" };
const actor = { id: "fixture-employee", name: "Сотрудник Печати", role: "box" };
const reviewer = { id: "fixture-reviewer", name: "Проверяющий", role: "reviewer" };

async function setup(t) {
  const DB = new LocalD1();
  t.after(() => DB.close());
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true" };
  await installLayoutWorkflow(DB);
  await importLayoutRegistry(bindings, { rows: [{ ...pair, rollMultiple: 5 }, legacy] }, { actor: { ...reviewer, role: "manager" } });
  return { bindings, DB };
}

test("доступность готового макета меняется с проверкой версии и хранит историю", async t => {
  const { bindings, DB } = await setup(t);
  const disable = { ...pair, expectedAvailabilityRevision: 0, disabled: true, reason: "   Устарел файл  " };
  const first = await setLayoutAvailability(bindings, disable, actor);
  assert.deepEqual(first, {
    ...pair, availabilityRevision: 1, disabled: true, disabledReason: "Устарел файл",
    availabilityChangedAt: first.availabilityChangedAt, availabilityChangedBy: actor.name,
  });
  assert.ok(Number.isFinite(Date.parse(first.availabilityChangedAt)));
  await installLayoutWorkflow(DB);
  const [unavailable] = await lookupApprovedLayouts(bindings, [pair]);
  assert.equal(unavailable.approved, null);
  assert.equal(unavailable.disabled.disabledReason, first.disabledReason);
  const { catalog } = await readLayoutWorkflow(bindings, { search: pair.article });
  assert.equal(catalog[0].disabledReason, first.disabledReason);
  await assert.rejects(setLayoutAvailability(bindings, disable, actor), { code: "layout_availability_conflict" });
  await assert.rejects(setLayoutAvailability(bindings, { ...pair, expectedAvailabilityRevision: 0, disabled: false }, reviewer),
    { code: "layout_availability_conflict" });

  const enabled = await setLayoutAvailability(bindings, { ...pair, expectedAvailabilityRevision: 1, disabled: false }, reviewer);
  assert.equal(enabled.availabilityRevision, 2);
  assert.equal(enabled.disabled, false);
  assert.equal(enabled.disabledReason, null);
  assert.equal(enabled.availabilityChangedBy, reviewer.name);
  const [available] = await lookupApprovedLayouts(bindings, [pair]);
  assert.equal(available.approved.rollMultiple, 5);
  assert.deepEqual(await setLayoutAvailability(bindings, { ...pair, expectedAvailabilityRevision: 2, disabled: false }, actor), enabled);
  const history = (await DB.prepare(`SELECT revision,disabled,reason,changed_by,changed_actor_id
    FROM ritm_layout_availability WHERE article=? AND extension=? ORDER BY revision`).bind(pair.article, pair.extension).all()).results;
  assert.deepEqual(history, [
    { revision: 1, disabled: 1, reason: "Устарел файл", changed_by: actor.name, changed_actor_id: actor.id },
    { revision: 2, disabled: 0, reason: null, changed_by: reviewer.name, changed_actor_id: reviewer.id },
  ]);
  const row = await DB.prepare(`SELECT w.status,w.revision,w.roll_multiple,${layoutAvailabilityFields}
    FROM ritm_layout_workflow w ${layoutAvailabilityJoin} WHERE w.article=? AND w.extension=?`)
    .bind(pair.article, pair.extension).first();
  assert.deepEqual([row.status, row.revision, row.roll_multiple, row.availability_revision], ["approved", 1, 5, 2]);
});

test("операция проверяет точный вариант и содержательную причину перед записью", async t => {
  const { bindings, DB } = await setup(t);
  const disable = { ...legacy, expectedAvailabilityRevision: 0, disabled: true, reason: "Файл на замене" };
  await assert.rejects(setLayoutAvailability(bindings, { ...disable, extension: "D" }, actor), { code: "layout_catalog_unknown" });
  for (const reason of ["", "  ", "П".repeat(241), "первая\nвторая", null])
    await assert.rejects(setLayoutAvailability(bindings, { ...disable, reason }, actor), { code: "layout_invalid" });
  await assert.rejects(setLayoutAvailability(bindings, { ...disable, extension: undefined }, actor), { code: "layout_invalid" });
  const initial = await DB.prepare("SELECT count(*) AS records FROM ritm_layout_availability").first("records");
  assert.equal(initial, 0);
  assert.equal((await setLayoutAvailability(bindings, disable, actor)).extension, "");
  const enabled = await setLayoutAvailability(bindings,
    { ...disable, expectedAvailabilityRevision: 1, disabled: false, reason: "Файл обновлён" }, reviewer);
  assert.equal(enabled.disabledReason, null);
  const reason = await DB.prepare("SELECT reason FROM ritm_layout_availability WHERE revision=2").first("reason");
  assert.equal(reason, "Файл обновлён");
});

test("два запроса на одну версию добавляют только одну запись", async t => {
  const { bindings, DB } = await setup(t);
  const disable = { ...pair, expectedAvailabilityRevision: 0, disabled: true };
  const changes = await Promise.allSettled([
    setLayoutAvailability(bindings, { ...disable, reason: "Файл требует проверки" }, actor),
    setLayoutAvailability(bindings, { ...disable, reason: "Заменили в общей папке" }, reviewer),
  ]);
  assert.equal(changes.filter(change => change.status === "fulfilled").length, 1);
  assert.equal(changes.find(change => change.status === "rejected").reason.code, "layout_availability_conflict");
  assert.equal(await DB.prepare("SELECT count(*) AS records FROM ritm_layout_availability").first("records"), 1);
});
