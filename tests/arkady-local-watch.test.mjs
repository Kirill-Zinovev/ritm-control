import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { localBitrixBindings, localBitrixStore } from "../worker/cloud/arkadyLocalBitrix.js";
import { runLocalArkady } from "../worker/cloud/arkadyLocalWatch.js";
import { encryptBitrixConfig } from "../worker/cloud/bitrixNotifications.js";
import { cutReminderRecipientsKey } from "../worker/cloud/bitrixSettings.js";
import { localPrintingDocuments, previewLocalSupply, saveLocalSupplyPlan, startLocalSupply } from "../worker/cloud/localProduction.js";
import { closeLocalStocks, readLocalStockHistory } from "../worker/cloud/localStocks.js";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const now = Date.parse("2026-12-01T10:00:00Z");
const at = value => new Date(value).toISOString();
const since = now - 60_000;
const stockReceiptId = randomUUID();
const currentId = randomUUID();
const earlierId = randomUUID();
const rows = [
  { uid: "stock-roll", article: "ROLL.A0001", quantity: 10, department: "roll", destination: "warehouse" },
  { uid: "stock-box", article: "BOX.A0001", quantity: 20, department: "box", destination: "warehouse" },
];

function supply(id, sheetId, createdAt) {
  const documentId = localPrintingDocuments["box-printing"];
  const shipmentId = "RITM-SUPPLY-" + id;
  const parts = [{ department: "box", sheetId, documentId }];
  const name = "OZON Учебная поставка " + id;
  return {
    id, action: "create", status: "verified", createdAt, manager: "Учебный менеджер",
    supply: { id: shipmentId, name, createdAt, parts },
    result: { id, action: "create", name, status: "verified", createdAt, steps: [{ department: "box", status: "verified" }] },
    lines: [{ department: "box", article: "PRODUCT.A0001", quantity: 20 }],
  };
}

async function fixture(t, { stockOnly = false } = {}) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const store = new CloudStore(db, { now: () => now });
  const local = localBitrixStore(store);
  const delivered = [];
  const lists = rows.map(row => ({
    id: "stock-list:" + row.department, sheetId: 1, baselineConfirmed: false,
    department: row.department, destination: row.destination,
    orders: [{ ...row, rawUid: row.uid, row: 5 }],
  }));
  const positions = rows.map(row => ({
    rawUid: row.uid, article: row.article, department: row.department,
    supplyId: "stock-list:" + row.department, plan: row.quantity,
    printed: row.quantity, cut: row.department === "roll" ? row.quantity : 0,
  }));
  positions.push({
    rawUid: `ritm-${currentId}-1`, article: "PRODUCT.A0001", department: "box",
    supplyId: localPrintingDocuments["box-printing"] + ":2", plan: 20,
    printed: 20, cut: 0,
  });
  const service = { fetch: async url => {
    assert.equal(url, "https://ritm-print-state.internal/positions");
    return Response.json({ positions });
  } };
  const env = { RITM_LOCAL_ARKADY_KEY: "a".repeat(64), RITM_LOCAL_PRINTING_STATE: service };
  const config = await encryptBitrixConfig(localBitrixBindings(env), {
    RITM_BITRIX_WEBHOOK_URL: "https://kaleidoskop.bitrix24.ru/rest/42/example/",
    RITM_BITRIX_BOT_ID: "44", RITM_BITRIX_BOT_TOKEN: "fixture-token",
    RITM_BITRIX_ROLL_CHAT: "chat44", RITM_BITRIX_BOX_CHAT: "chat45",
  });
  const hosted = { id: "production:archived:shared", department: "roll", status: "pending", message: "do not send" };
  await store.withScope(scope => {
    scope.meta("bitrixNotificationConfig", config);
    scope.putOperation("bitrix-notification", hosted);
    if (!stockOnly) {
      scope.putOperation("local-production-supply", supply(earlierId, 1, at(since - 100)));
      scope.putOperation("local-production-supply", supply(currentId, 2, at(since + 100)));
      scope.meta("localProductionRevision", now - 100);
    }
    scope.meta("localStockState", { revision: now - 100, lists });
    scope.putOperation("local-stock", {
      id: stockReceiptId, operation: { id: stockReceiptId, status: "verified" },
      date: at(since + 200), added: rows, manager: "Менеджер запасов",
    });
  });
  async function activate() {
    await local.withScope(scope => {
      scope.meta("bitrixNotificationConfig", config);
      scope.meta("bitrixNotificationsEnabled", true);
      scope.meta("bitrixNotificationsEnabledAt", since);
    });
  }
  async function fetcher(url, options) {
    const body = JSON.parse(options.body);
    if (url === "https://kaleidoskop.bitrix24.ru/rest/42/example/user.get")
      return Response.json({ result: [{ ID: String(body.filter.ID), ACTIVE: true, USER_TYPE: "employee", NAME: "Резчик" }] });
    assert.equal(url, "https://kaleidoskop.bitrix24.ru/rest/42/example/imbot.message.add");
    assert.doesNotMatch(JSON.stringify(body), /docs\.google\.com/);
    delivered.push(body.DIALOG_ID);
    if (body.DIALOG_ID === "1698" && JSON.stringify(body.ATTACH).includes("Учебная поставка"))
      throw new Error("Ambiguous delivery");
    return Response.json({ result: 123 });
  }
  return { store, local, env, service, activate, positions, delivered, hosted,
    run: options => runLocalArkady(env, store, { fetcher, ...options }) };
}

test("local assignments and whole-plan completion use current facts and never replay imported or uncertain events", async t => {
  const { store, local, service, activate, positions, delivered, hosted, run } = await fixture(t);
  assert.equal((await run()).queued, 0);
  assert.deepEqual(delivered, []);
  await activate();
  assert.equal((await run()).queued, 2);
  assert.deepEqual(delivered, ["chat44", "chat44"]);

  const stockRoll = (await readLocalStockHistory(store, service)).ready[0];
  assert.equal(stockRoll.department, "roll");
  assert.equal((await closeLocalStocks({ entryId: stockRoll.id, operationId: randomUUID() }, store, service,
    "Руководитель", false)).operation.status, "verified");
  assert.equal((await run()).queued, 0);

  positions.forEach(row => { row.cut = row.plan; });
  assert.equal((await run()).queued, 2);
  assert.deepEqual(delivered.slice(2).sort(), ["1698", "1698", "2374", "2374"]);
  const events = (await local.scope()).operations;
  assert.equal(events.size, 4);
  assert.equal(events.get(`bitrix-notification:watch:RITM-SUPPLY-${currentId}:box:complete`).value.status, "uncertain");
  assert.equal(events.get(`bitrix-notification:stock-batch:${stockReceiptId}:complete`).value.status, "sent");
  assert.equal((await run()).queued, 0);
  assert.equal(delivered.length, 6);
  assert.deepEqual((await store.readOperationsByKind("bitrix-notification"))[0], hosted);
});

test("stock-only installations send each new confirmed request even without a production revision", async t => {
  const { store, local, activate, delivered, run } = await fixture(t, { stockOnly: true });
  const operations = [
    { id: randomUUID(), destination: "warehouse", batchName: "Запасы склад · Заявка №1", date: at(since + 500) },
    { id: randomUUID(), destination: "urgent", batchName: "Срочные 2 этаж · Заявка №2", date: at(since + 600) },
    { id: randomUUID(), destination: "warehouse", batchName: "Запасы склад · Заявка №3", date: at(since - 1) },
  ];
  await store.withScope(scope => {
    for (const { id, batchName, destination, date } of operations) {
      scope.putOperation("local-stock", {
        id, operation: { id, status: "verified", batchName }, date,
        added: [{ ...rows[1], uid: randomUUID(), destination }],
      });
    }
  });
  await activate();
  assert.equal((await run()).queued, 3);
  const staged = (await local.scope()).operations;
  for (const [index, { id, batchName }] of operations.entries()) {
    const notice = staged.get(`bitrix-notification:stock:${id}:shared`)?.value;
    if (index === 2) {
      assert.equal(notice, undefined);
      continue;
    }
    assert.equal(notice.status, "sent");
    assert.equal(notice.presentation.title, batchName);
    assert.equal(notice.presentation.urgent, index === 1);
  }
  assert.equal((await run()).queued, 0);
  assert.deepEqual(delivered, ["chat44", "chat44", "chat44"]);
});

test("a confirmed local supply delivers its saved priority and actual department links", async t => {
  for (const [priority, name] of [
    ["urgent", "OZON Учебная срочная"],
    ["normal", "OZON Учебная обычная 🔥"],
  ]) {
    await t.test(priority, async t => {
      const { store, local, env, activate, run } = await fixture(t);
      const catalogBindings = {
        RITM_ASSEMBLY_V2_TARGET_URL: "https://assembly-v2.zinovevkirill234.chatgpt.site",
        RITM_ASSEMBLY_V2_FEED_SECRET: "b".repeat(64),
      };
      const input = {
        action: "create", operationId: randomUUID(), name, priority, explicitWriteApproval: true,
        lines: [{article: "ROLL.A0001", quantity: 10}, {article: "BOX.A0001", quantity: 20}],
      };
      const catalog = async (url, init) => {
        assert.equal(url, catalogBindings.RITM_ASSEMBLY_V2_TARGET_URL + "/api/ritm/production-catalog");
        assert.deepEqual(JSON.parse(init.body).articles, input.lines.map(line => line.article));
        return Response.json({ ok: true, productDetailsVersion: 1, entries: [
          { article: "ROLL.A0001", store: "1", machine: "2-GO", printExtension: "CBI", rollMultiplicity: "10" },
          { article: "BOX.A0001", store: "1", machine: "УФ планшет", printExtension: "U3" },
        ] });
      };
      const preview = await previewLocalSupply(input, catalogBindings, store, catalog);
      const request = { ...input, previewId: preview.id };
      const plan = await saveLocalSupplyPlan(request, catalogBindings, store, catalog, "Менеджер");
      assert.equal(plan.priority, priority);
      assert.deepEqual(await saveLocalSupplyPlan(request, catalogBindings, store, catalog, "Менеджер"), plan);
      await activate();

      const deliveries = [];
      const fetcher = async (url, init) => {
        assert.match(url, /imbot\.message\.add$/);
        deliveries.push(JSON.parse(init.body));
        return Response.json({ result: 101 });
      };
      await run({ fetcher, readPrinting: async () => null });
      const notificationKey = `bitrix-notification:production:${plan.id}:shared`;
      assert.equal((await local.scope()).operations.get(notificationKey), undefined);
      const start = { action: "startPlan", explicitWriteApproval: true, operationId: plan.id, planRevision: plan.revision };
      const operation = await startLocalSupply(start, catalogBindings, store, catalog, "Менеджер");
      assert.equal(operation.priority, priority);
      assert.deepEqual(await startLocalSupply(start, catalogBindings, store, catalog, "Менеджер"), operation);
      let assemblyRows = 1;
      env.RITM_LOCAL_POSITION_TARGETS = { fetch: async (url, init) => {
        assert.equal(url, "https://ritm-position.internal/supply-launch");
        const { shipmentId, supplyIds } = JSON.parse(init.body);
        assert.equal(shipmentId, operation.shipmentId);
        return Response.json({
          assembly: { rows: assemblyRows, quantity: assemblyRows === 1 ? 10 : 30 },
          printing: supplyIds.map(supplyId => ({ supplyId, rows: 1, quantity: supplyId.includes("ROLL") ? 10 : 20 })),
        });
      } };
      await run({ fetcher, readPrinting: async () => null });
      assert.equal((await local.scope()).operations.get(notificationKey), undefined);
      assemblyRows = 2;
      await run({ fetcher, readPrinting: async () => null });
      assert.equal((await run({ fetcher, readPrinting: async () => null })).queued, 0);

      const event = (await local.scope()).operations.get(notificationKey).value;
      assert.equal(event.status, "sent");
      assert.equal(event.presentation.urgent, priority === "urgent");
      assert.deepEqual(event.presentation.sections.map(({ department, articles, quantity }) => [department, articles, quantity]),
        [["roll", 1, 10], ["box", 1, 20]]);
      const matching = deliveries.filter(delivery => delivery.ATTACH.BLOCKS.some(block =>
        block.GRID?.some(row => row.VALUE === operation.name)));
      assert.equal(matching.length, 1);
      assert.equal(matching[0].DIALOG_ID, "chat44");
      const links = matching[0].ATTACH.BLOCKS.flatMap(block => block.GRID || [])
        .flatMap(row => row.LINK ? [row.LINK] : []);
      assert.deepEqual(links, ["https://zzz:8673/roll", "https://zzz:8673/box"]);
    });
  }
});

test("turning local notifications off while reading facts prevents queuing and sending", async t => {
  const { local, activate, delivered, run } = await fixture(t);
  await activate();
  assert.equal((await run({ readPrinting: async snapshot => {
    await local.withScope(scope => scope.meta("bitrixNotificationsEnabled", false));
    return snapshot;
  } })).queued, 0);
  assert.deepEqual(delivered, []);
  assert.equal((await local.scope()).operations.size, 0);
});

test("local cut reminders join packing to the active supply and skip cartons from before activation", async t => {
  const { store, local, activate, positions, delivered, run } = await fixture(t);
  await activate();
  await local.withScope(scope => scope.meta(cutReminderRecipientsKey, { roll: null, box: "43" }));
  positions.push({
    rawUid: `ritm-${earlierId}-1`, article: "PRODUCT.A0001", department: "box",
    supplyId: localPrintingDocuments["box-printing"] + ":1", plan: 20, printed: 20, cut: 0,
  });
  async function pack(id, sheetId) {
    const shipmentId = "RITM-SUPPLY-" + id;
    const eventId = randomUUID();
    const event = {
      kind: "work", eventId, shipmentId,
      positionId: `${shipmentId}|box:${sheetId}|uid:ritm-${id}-1|PRODUCT.A0001`,
      operation: "packing", sku: "PRODUCT.A0001", qty: 5, employeeId: "employee-1", employee: "Сборщик",
      createdAt: at(now),
    };
    await store.db.prepare("INSERT INTO assembly_v2_work_events(id,kind,event_id,payload,hash,received_at) VALUES(?,?,?,?,?,?)")
      .bind(eventId, event.kind, eventId, JSON.stringify(event), eventId, now).run();
  }
  await pack(earlierId, 1);
  assert.equal((await run()).cutReminders.sent, 0);
  await pack(currentId, 2);
  assert.equal((await run()).cutReminders.sent, 1);
  assert.equal((await run()).cutReminders.sent, 0);
  assert.deepEqual(delivered, ["chat44", "chat44", "43"]);
});
