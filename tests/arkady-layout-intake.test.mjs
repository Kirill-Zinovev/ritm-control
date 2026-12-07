import assert from "node:assert/strict";
import test from "node:test";
import { localBitrixSettings, localBitrixStore } from "../worker/cloud/arkadyLocalBitrix.js";
import { readLayoutDeliveryJournal } from "../worker/cloud/layoutDeliveryJournal.js";
import { drainLayoutIntake } from "../worker/cloud/layoutIntakeQueue.js";
import { createLayoutRequests, installLayoutWorkflow } from "../worker/cloud/layout-workflow.js";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

function fixture(t) {
  const DB = new LocalD1();
  t.after(() => DB.close());
  DB.db.exec(cloudSchemaStatements().join(";\n"));
  const start = Date.parse("2026-12-07T08:00:00Z");
  let now = start;
  const open = () => new CloudStore(DB, { now: () => now });
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  const enqueue = rows => open().withScope(scope => {
    for (const [id, fields] of rows) scope.putOperation("layout-intake", {
      id, sourceKind: "supply", sourceId: id, status: "pending", ...fields,
    });
  });
  const read = async id => (await open().operationReadScope("layout-intake", id)).operations.get(`layout-intake:${id}`).value;
  return { DB, start, open, bindings, enqueue, read, advance: ms => { now += ms; } };
}

test("intake advances around repeatedly failing items and preserves state across store instances", async t => {
  const { DB, start, open, enqueue, read, advance } = fixture(t);
  await enqueue(Array.from({ length: 10 }, (_, index) => [`shipment-${index}`, {}]));
  const calls = [];
  let available = false;
  const process = async (item, originalAt) => {
    calls.push([item.id, originalAt]);
    if (item.id === "shipment-9") throw Object.assign(new Error("not active"), { code: "layout_source_missing" });
    if (!available && item.id !== "shipment-8")
      throw Object.assign(new Error("private provider details"), { code: "layouts_unavailable" });
  };
  await drainLayoutIntake(open(), DB, process);
  assert.equal(calls.length, 8);
  assert.equal((await read("shipment-0")).nextAttemptAt, start + 30_000);
  assert.equal((await read("shipment-0")).attempts, 1);
  assert.equal((await read("shipment-0")).reason, "registry");
  assert.doesNotMatch(JSON.stringify(await read("shipment-0")), /private provider/);
  const idx = DB.db.prepare("select sql from sqlite_schema where name='cloud_layout_intake_due'").get();
  assert.ok(idx?.sql.includes("where") || idx?.sql.includes("WHERE"));
  await drainLayoutIntake(open(), DB, process);
  assert.deepEqual(calls.slice(8).map(([id]) => id), ["shipment-8", "shipment-9"]);
  assert.equal((await read("shipment-8")).status, "complete");
  assert.equal((await read("shipment-9")).outcome, "source-removed");
  advance(29_999);
  await drainLayoutIntake(open(), DB, process);
  assert.equal(calls.length, 10);
  advance(1);
  await drainLayoutIntake(open(), DB, process);
  assert.equal((await read("shipment-0")).nextAttemptAt, start + 90_000);
  available = true;
  advance(60_000);
  await drainLayoutIntake(open(), DB, process);
  assert.equal((await read("shipment-0")).attempts, 3);
  assert.equal((await read("shipment-0")).status, "complete");
  assert.equal((await read("shipment-0")).nextAttemptAt, null);
  assert.equal(calls.length, 26);
  assert.ok(calls.every(([, at]) => at === new Date(start).toISOString()));
});

test("concurrent intake ticks share a fenced lease and advance the same source only once", async t => {
  const { DB, open, enqueue, read } = fixture(t);
  await enqueue([["row-1", {}]]);
  let allow;
  const hold = new Promise(resolve => { allow = resolve; });
  let started;
  const inFlight = new Promise(resolve => { started = resolve; });
  const first = drainLayoutIntake(open(), DB, async () => { started(); await hold; });
  await inFlight;
  try {
    await drainLayoutIntake(open(), DB, () => assert.fail("another tick received the same source"));
  } finally { allow(); }
  await first;
  assert.equal((await read("row-1")).status, "complete");
});

test("owner layout journal separates queued and uncertain delivery, retaining only operator details", async t => {
  const { DB, start, open, bindings, enqueue } = fixture(t);
  await installLayoutWorkflow(DB);
  await enqueue([["request", { sourceName: "Поставка для проверки" }]]);
  await drainLayoutIntake(open(), DB, async () => { throw new Error("private registry details"); });
  const create = (id, article) => createLayoutRequests(bindings, {
    requestId: id,
    rows: [{ article, extension: "CBI", department: "roll" }],
    source: { id, kind: "supply", name: `Поставка ${article}` },
  }, { actor: { id: "fixture-manager", role: "manager" } });
  await create("pending-event", "TEST.A0001");
  await create("existing-event", "TEST.A0002");
  await localBitrixStore(open()).withScope(scope => {
    scope.putOperation("bitrix-notification", {
      id: "layout:existing-event", status: "uncertain", createdAt: new Date(start).toISOString(),
      message: "private message contents", token: "secret fixture token",
    });
    scope.putOperation("bitrix-notification", {
      id: "layout:new-receipt:approved:chat921", status: "sent", messageId: 712, createdAt: new Date(start).toISOString(),
      layout: { action: "approved", articles: ["TEST.A0003 (CBI)"], articleCount: 1, source: "Поставка А", audience: ["box"] },
    });
  });
  const journal = await readLayoutDeliveryJournal(bindings, open());
  assert.deepEqual(journal.intake[0], {
    sourceKind: "supply", source: "Поставка для проверки", status: "retry", reason: "temporary",
    at: new Date(start).toISOString(), nextAttemptAt: new Date(start + 30_000).toISOString(), attempts: 1,
  });
  assert.deepEqual(journal.deliveries.map(row => [row.status, row.action, row.articles[0], row.messageId]), [
    ["pending", "request", "TEST.A0001 (CBI)", null],
    ["sent", "approved", "TEST.A0003 (CBI)", 712],
    ["uncertain", "request", "TEST.A0002 (CBI)", null],
  ]);
  assert.doesNotMatch(JSON.stringify(journal), /private|secret|chat921|existing-event/u);
  const url = "https://zzz.test/api/bitrix-settings?view=layout-journal";
  assert.deepEqual(await localBitrixSettings(new Request(url), bindings, open()), journal);
  await assert.rejects(localBitrixSettings(new Request(url, { method: "POST" }), bindings, open()),
    { code: "method_not_allowed" });
});
