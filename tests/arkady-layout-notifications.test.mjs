import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { arkadyCardCaption, layoutNoticePresentation } from "../worker/cloud/arkadyCards.js";
import { localBitrixStore } from "../worker/cloud/arkadyLocalBitrix.js";
import { layoutApprovalRecipientsKey } from "../worker/cloud/bitrixSettings.js";
import { sendLayoutNotifications } from "../worker/cloud/layoutNotifications.js";
import { setLayoutAvailability } from "../worker/cloud/layoutCatalogAvailability.js";
import { ackLayoutEvent, applyLayoutAction, createLayoutRequests, installLayoutWorkflow, readLayoutEvents, readLayoutWorkflow } from "../worker/cloud/layout-workflow.js";
import { isDesignTask } from "../worker/cloud/layout-workflow-store.js";
import { CloudStore } from "../worker/cloud/store.js";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const config = {
  RITM_BITRIX_WEBHOOK_URL: "https://kaleidoskop.bitrix24.ru/rest/1/testfixture/",
  RITM_BITRIX_BOT_ID: "23", RITM_BITRIX_BOT_TOKEN: "synthetic-token",
  RITM_BITRIX_BOX_CHAT: "chat10", RITM_BITRIX_ROLL_CHAT: "chat10",
};
const users = [
  { ID: "101", NAME: "Кирилл", LAST_NAME: "Хохлов", ACTIVE: true, USER_TYPE: "employee" },
  { ID: "102", NAME: "Константин", LAST_NAME: "Быков", ACTIVE: true, USER_TYPE: "employee" },
];
const pair = { article: "MT0012.A0318", extension: "D" };
const other = { article: "DM0042.A0614", extension: "CBI" };
const filePath = String.raw`\\ZZZ\печать\Бокс\MT0012.A0318(D).cdr`;
const assetBinding = {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    assert.match(path, /^\/images\/arkady-render-assets-v1\.(json|bin)$/u);
    return new Response(await readFile(new URL("../public" + path, import.meta.url)));
  },
};

async function fixture(t) {
  const DB = new LocalD1();
  t.after(() => DB.close());
  DB.db.exec(cloudSchemaStatements().join(";\n"));
  await installLayoutWorkflow(DB);
  const bindings = { DB, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  const outbox = localBitrixStore(new CloudStore(DB));
  await outbox.withScope(scope => scope.meta("bitrixNotificationsEnabled", true));
  const create = (rows, source = { kind: "supply", id: "shipment-1", name: "OZON Москва" }) =>
    createLayoutRequests(bindings, { requestId: "create", source, rows }, { actor: { id: "manager", role: "manager" } });
  const handoff = () => applyLayoutAction(bindings, { action: "handoff", requestId: "handoff", expectedRevision: 1, ...pair }, {
    actor: { id: "designer", role: "designer", name: "Кирилл Хохлов" },
    findFile: async () => ({ found: true, filePath }),
  });
  const approve = () => applyLayoutAction(bindings, { action: "approve", requestId: "approve", expectedRevision: 2, ...pair }, {
    actor: { id: "printing:box", role: "reviewer", name: "Бокс" },
  });
  const send = (fetcher, ASSETS = assetBinding, settings = config) => sendLayoutNotifications({ ...bindings, ASSETS }, outbox, settings, fetcher);
  return { bindings, outbox, create, handoff, approve, send };
}

async function confirmedForBothDepartments(fixture) {
  const { bindings, create, handoff, approve } = fixture;
  await create([{ ...pair, department: "roll" }], { kind: "supply", id: "shipment-1", name: "OZON Москва" });
  await createLayoutRequests(bindings, { requestId: "stock", source: { kind: "stock", id: "stock-1", name: "Запасы на склад" },
    rows: [{ ...pair, department: "box" }] }, { actor: { id: "manager", role: "manager" } });
  await handoff();
  for (const event of await readLayoutEvents(bindings)) await ackLayoutEvent(bindings, event.id);
  const { eventId } = await approve();
  return eventId;
}

async function setReadyRecipients(outbox, box, roll, from = 1) {
  await outbox.withScope(scope => scope.meta(layoutApprovalRecipientsKey, {
    box: { ids: box, from }, roll: { ids: roll, from },
  }));
}

test("ready layouts notify only named recipients with locations for their department", async t => {
  const state = await fixture(t);
  await setReadyRecipients(state.outbox, ["301", "302"], ["401", "402"]);
  await confirmedForBothDepartments(state);
  const sent = [];
  const fetcher = async (url, init) => {
    assert.ok(url.endsWith("imbot.message.add"), "Approved messages do not use the personal directory");
    sent.push(JSON.parse(init.body));
    return Response.json({ result: 200 + sent.length });
  };
  assert.equal(await state.send(fetcher, null), 4);
  assert.equal(await state.send(fetcher, null), 0);
  assert.deepEqual(sent.map(row => row.DIALOG_ID), ["301", "302", "401", "402"]);
  const messages = sent.map(row => row.MESSAGE + JSON.stringify(row.ATTACH || []));
  for (const box of messages.slice(0, 2)) {
    assert.match(box, /Бокс/u);
    assert.match(box, /Запасы на склад/u);
    assert.doesNotMatch(box, /OZON Москва/u);
  }
  for (const roll of messages.slice(2)) {
    assert.match(roll, /Рулонная печать/u);
    assert.match(roll, /OZON Москва/u);
    assert.doesNotMatch(roll, /Запасы на склад/u);
  }
  assert.ok(sent.every(row => (row.MESSAGE + JSON.stringify(row.ATTACH || [])).includes("MT0012.A0318")));
});

test("approval receipts list linked supplies and stock once for the exact layout and recipient department", async t => {
  const state = await fixture(t);
  const { bindings, outbox } = state;
  await setReadyRecipients(outbox, ["301"], ["401"]);
  const eventId = await confirmedForBothDepartments(state);
  const link = (requestId, kind, name, department, row = pair) => createLayoutRequests(bindings, {
    requestId, source: { kind, id: requestId, name }, rows: [{ ...row, department }],
  }, { actor: { id: "manager", role: "manager" } });
  await link("late-supply", "supply", "OZON Санкт-Петербург", "roll");
  await link("late-stock", "stock", "Срочное на 2 этаж", "roll");
  await link("other-extension", "supply", "Не тот код", "roll", { ...pair, extension: "CBI" });
  await ackLayoutEvent(bindings, "other-extension");
  const messages = new Map();
  const fetcher = async (url, init) => {
    assert.ok(url.endsWith("imbot.message.add"));
    const { DIALOG_ID, ATTACH } = JSON.parse(init.body);
    assert.ok(!messages.has(DIALOG_ID));
    messages.set(DIALOG_ID, JSON.stringify(ATTACH));
    return Response.json({ result: 800 + messages.size });
  };
  assert.equal(await state.send(fetcher, null), 2);
  const roll = messages.get("401");
  assert.match(roll, /OZON Москва/u);
  assert.equal(roll.match(/OZON Москва/gu).length, 1);
  assert.match(roll, /OZON Санкт-Петербург/u);
  assert.match(roll, /Срочное на 2 этаж/u);
  assert.doesNotMatch(roll, /Запасы на склад|Не тот код/u);
  assert.match(messages.get("301"), /Запасы на склад/u);
  assert.doesNotMatch(messages.get("301"), /OZON|Срочное на 2 этаж/u);
  const sentBeforeRelink = (await outbox.scope()).operations.get(`bitrix-notification:layout:${eventId}:approved:401`);
  await link("after-delivery", "supply", "OZON Казань", "roll");
  assert.equal(await state.send(fetcher, null), 0);
  // Even if processing resumes from an old unacknowledged event, its existing receipt owns the send.
  await bindings.DB.prepare("UPDATE ritm_layout_events SET acknowledged_at=NULL WHERE id=?").bind(eventId).run();
  assert.equal(await state.send(fetcher, null), 0);
  assert.deepEqual((await outbox.scope()).operations.get(`bitrix-notification:layout:${eventId}:approved:401`), sentBeforeRelink);
  assert.deepEqual(await readLayoutEvents(bindings), []);
});

test("a recipient selected for both departments gets one message even when delivery is uncertain", async t => {
  const state = await fixture(t);
  await setReadyRecipients(state.outbox, ["chat90"], ["chat90"]);
  const eventId = await confirmedForBothDepartments(state);
  const sent = [];
  const fetcher = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ result: true });
  };
  await state.outbox.withScope(scope => scope.meta("bitrixNotificationsEnabled", false));
  assert.equal(await state.send(fetcher, null), 0);
  assert.deepEqual(sent, []);
  await state.outbox.withScope(scope => scope.meta("bitrixNotificationsEnabled", true));
  assert.equal(await state.send(fetcher, null), 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].DIALOG_ID, "chat90");
  const message = sent[0].MESSAGE + JSON.stringify(sent[0].ATTACH || []);
  assert.match(message, /Бокс/u);
  assert.match(message, /Рулонная печать/u);
  const record = (await state.outbox.scope()).operations.get(`bitrix-notification:layout:${eventId}:approved:chat90`);
  assert.equal(record.value.status, "uncertain");
  await state.bindings.DB.prepare("UPDATE ritm_layout_events SET acknowledged_at=NULL WHERE id=?").bind(eventId).run();
  assert.equal(await state.send(fetcher, null), 0);
  assert.equal(sent.length, 1);
});

test("no default chat and no deliveries for approvals preceding recipient configuration", async t => {
  const state = await fixture(t);
  const eventId = await confirmedForBothDepartments(state);
  const fetcher = async () => assert.fail("This event should never contact Bitrix");
  assert.equal(await state.send(fetcher, null), 0);
  await state.bindings.DB.prepare("UPDATE ritm_layout_events SET acknowledged_at=NULL WHERE id=?").bind(eventId).run();
  const [event] = await readLayoutEvents(state.bindings, { kind: "approved" });
  await setReadyRecipients(state.outbox, ["301"], ["401"], Date.parse(event.createdAt));
  assert.equal(await state.send(fetcher, null), 0);
  assert.deepEqual(await readLayoutEvents(state.bindings), []);
});

test("a layout disabled before Arkady sends does not produce a readiness notice", async t => {
  const state = await fixture(t);
  await setReadyRecipients(state.outbox, ["301"], ["401"]);
  await confirmedForBothDepartments(state);
  await setLayoutAvailability(state.bindings, { ...pair, disabled: true, reason: "Макет не актуален",
    expectedAvailabilityRevision: 0 }, { id: "printing:box", name: "Бокс" });
  assert.equal(await state.send(async () => assert.fail("Disabled layout must not reach Bitrix"), null), 0);
  assert.deepEqual(await readLayoutEvents(state.bindings), []);
});

test("a standalone approved layout uses the exact catalog route and waits if the catalog is unavailable", async t => {
  const state = await fixture(t);
  await setReadyRecipients(state.outbox, ["301"], ["401"]);
  const { bindings } = state;
  bindings.RITM_ASSEMBLY_V2_TARGET_URL = "https://assembly-v2.zinovevkirill234.chatgpt.site";
  bindings.RITM_ASSEMBLY_V2_FEED_SECRET = "2".repeat(64);
  await state.create([pair], { kind: "standalone", id: "job-1", name: "Без поставки" });
  await state.handoff();
  for (const event of await readLayoutEvents(bindings)) await ackLayoutEvent(bindings, event.id);
  await state.approve();
  let catalogOnline = false;
  const sent = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/api/ritm/production-catalog")) {
      assert.deepEqual(body.articles, [pair.article]);
      if (!catalogOnline) return new Response(null, { status: 503 });
      return Response.json({ ok: true, entries: body.market === "OZON" ? [
        { article: pair.article, printExtension: pair.extension, machine: "2-GO" },
        { article: pair.article, printExtension: "X", machine: "XEROX" },
        { article: other.article, printExtension: pair.extension, machine: "XEROX" },
      ] : [] });
    }
    assert.ok(url.endsWith("imbot.message.add"));
    sent.push(body);
    return Response.json({ result: 501 });
  };
  assert.equal(await state.send(fetcher, null), 0);
  assert.equal((await readLayoutEvents(bindings)).length, 1);
  catalogOnline = true;
  assert.equal(await state.send(fetcher, null), 1);
  assert.deepEqual(sent.map(row => row.DIALOG_ID), ["401"]);
  const message = sent[0].MESSAGE + JSON.stringify(sent[0].ATTACH || []);
  assert.match(message, /Отдельное задание/u);
  assert.match(message, /Рулонная печать/u);
  assert.deepEqual(await readLayoutEvents(bindings), []);
});

test("a catalog-rekeyed layout reaches the reviewer and the new Xerox section with its original stock link", async t => {
  const state = await fixture(t);
  const { bindings, outbox } = state;
  bindings.RITM_ASSEMBLY_V2_TARGET_URL = "https://assembly-v2.zinovevkirill234.chatgpt.site";
  bindings.RITM_ASSEMBLY_V2_FEED_SECRET = "2".repeat(64);
  await setReadyRecipients(outbox, ["301"], ["401"]);
  const original = { article: "PT0003.A0007", extension: "CBI" };
  const current = { ...original, extension: "X" };
  const stock = { kind: "stock", id: "stock-96", name: "Запасы склад · Заявка №96" };
  await state.create([{ ...original, department: "roll" }], stock);
  await ackLayoutEvent(bindings, "create");
  await applyLayoutAction(bindings, { action: "handoff", requestId: "catalog-rekey", expectedRevision: 1, ...original }, {
    actor: { id: "designer", role: "designer", name: "Кирилл Хохлов" },
    catalogExtension: current.extension,
    findFile: async target => {
      assert.deepEqual(target, current);
      return { found: true, filePath: String.raw`\\ZZZ\печать\Бокс\PT0003.A0007(X).cdr` };
    },
  });
  const { tasks: [review] } = await readLayoutWorkflow(bindings, { source: stock, tasksOnly: true });
  assert.equal(review.status, "review");
  assert.equal(review.extension, "X");
  assert.equal(isDesignTask(review), true);
  assert.deepEqual(review.sources, [{ ...stock, department: "roll", catalogRecoded: true }]);

  const sent = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("user.get")) return Response.json({ result: users });
    if (url.endsWith("/api/ritm/production-catalog")) {
      assert.deepEqual(body.articles, [current.article]);
      return Response.json({ ok: true, entries: body.market === "OZON"
        ? [{ article: current.article, printExtension: current.extension, machine: "XEROX" }] : [] });
    }
    assert.ok(url.endsWith("imbot.message.add"));
    sent.push(body);
    return Response.json({ result: 600 + sent.length });
  };
  assert.equal(await state.send(fetcher, null), 1);
  assert.equal(sent[0].DIALOG_ID, "102");
  assert.match(sent[0].MESSAGE + JSON.stringify(sent[0].ATTACH || []), /PT0003\.A0007\(X\)\.cdr/u);

  await applyLayoutAction(bindings, { action: "approve", requestId: "approve-rekey", expectedRevision: review.revision,
    ...current, xeroxMultiple: 5 }, { actor: { id: "printing:box", role: "reviewer", name: "Бокс" } });
  assert.equal(await state.send(fetcher, null), 1);
  assert.equal(await state.send(fetcher, null), 0);
  assert.deepEqual(sent.map(row => row.DIALOG_ID), ["102", "301"]);
  const message = sent[1].MESSAGE + JSON.stringify(sent[1].ATTACH || []);
  assert.match(message, /Бокс/u);
  assert.match(message, /Запасы склад · Заявка №96/u);
  assert.doesNotMatch(message, /Рулонная печать/u);
});

function assertCaption(caption, label, expectedPair, expectedSource) {
  const matches = /^\[URL=([^\]]+)\]([^\[]+)\[\/URL\]$/u.exec(caption);
  assert.ok(matches);
  assert.equal(matches[2], label);
  const target = new URL(matches[1]);
  assert.equal(target.origin, "https://zzz:8673");
  assert.equal(target.pathname, "/layouts");
  if (expectedPair) {
    assert.equal(target.searchParams.get("article"), expectedPair.article);
    assert.deepEqual(JSON.parse(target.searchParams.get("task")), [expectedPair.article, expectedPair.extension]);
  } else if (expectedSource) {
    assert.equal(target.searchParams.get("sourceKind"), expectedSource.kind);
    assert.equal(target.searchParams.get("sourceId"), expectedSource.id);
  }
}

test("the Arkady outbox delivers distinct private layout cards with links to Printing", async t => {
  const { bindings, outbox, create, handoff, send } = await fixture(t);
  await create([pair, other]);
  await handoff();
  const sent = [], updated = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("user.get")) return Response.json({ result: users });
    if (url.endsWith("File.upload")) {
      sent.push(body);
      return Response.json({ result: { messageId: sent.length, dialogId: body.dialogId, file: { id: 8 } } });
    }
    if (url.endsWith("Chat.Message.update")) {
      updated.push(body);
      return Response.json({ result: true });
    }
    return Response.json({ error: "Unexpected test request" }, { status: 500 });
  };
  assert.equal(await send(fetcher), 2);
  assert.equal(await send(fetcher), 0);
  assert.deepEqual(sent.map(row => row.dialogId).sort(), ["101", "102"]);
  const designer = sent.find(row => row.dialogId === "101");
  const reviewer = sent.find(row => row.dialogId === "102");
  assertCaption(designer.fields.message, "Открыть задачи ↗", null, { kind: "supply", id: "shipment-1" });
  assertCaption(reviewer.fields.message, "Открыть проверку ↗", pair);
  for (const [index, notice] of sent.entries()) {
    assert.equal(notice.fields.name, "arkady-layout.png");
    assert.equal(Buffer.from(notice.fields.content, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.deepEqual(updated.find(row => row.messageId === index + 1).fields, { message: notice.fields.message, urlPreview: "N" });
  }
  assert.deepEqual(await readLayoutEvents(bindings), []);
  const entries = [...(await outbox.scope()).operations.values()];
  assert.equal(entries.length, 2);
  assert.ok(entries.every(({ value }) => value.id.startsWith("layout:") && value.status === "sent"));
});

test("Arkady skips old out-of-scope requests and keeps explicitly routed new products", async t => {
  const { bindings, create, send } = await fixture(t);
  const legacy = { article: "NI0026.A4745", extension: "U3" };
  const newProduct = { article: "TEST-NEW", extension: "DTF", catalogMissing: true, department: "box" };
  await create([legacy, newProduct]);
  const sent = [];
  const fetcher = async (url, init) => {
    if (url.endsWith("user.get")) return Response.json({ result: users });
    if (url.endsWith("message.add")) {
      sent.push(JSON.parse(init.body));
      return Response.json({ result: 7 });
    }
    throw new Error("Unexpected test request");
  };
  const unavailableAssets = { fetch: async () => new Response(null, { status: 404 }) };
  assert.equal(await send(fetcher, unavailableAssets), 1);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /TEST-NEW/u);
  assert.doesNotMatch(JSON.stringify(sent[0]), /NI0026\.A4745/u);
  assert.deepEqual(await readLayoutEvents(bindings), []);
});

test("standalone notices reach the designer even when earlier reviews await their recipient", async t => {
  const { bindings, create, send } = await fixture(t);
  const createdAt = "2026-01-01T00:00:00.000Z";
  for (let index = 0; index < 12; index++) {
    const event = { id: "waiting-review-" + index, kind: "review", createdAt, articles: [pair], filePath };
    await bindings.DB.prepare("INSERT INTO ritm_layout_events (id,kind,created_at,payload) VALUES (?,?,?,?)")
      .bind(event.id, event.kind, event.createdAt, JSON.stringify(event)).run();
  }
  await create([pair], { kind: "standalone", id: "standalone-new", name: "Без поставки" });
  const delivered = [];
  const fetcher = async (url, init) => {
    if (url.endsWith("user.get")) return Response.json({ result: [users[0]] });
    if (url.endsWith("message.add")) {
      delivered.push(JSON.parse(init.body));
      return Response.json({ result: 50 });
    }
    throw new Error("Unexpected test request");
  };
  assert.equal(await send(fetcher, null), 1);
  assert.equal(await send(fetcher, null), 0);
  assert.deepEqual(delivered.map(notice => notice.DIALOG_ID), ["101"]);
  assert.match(delivered[0].MESSAGE, /Отдельное задание/u);
  const pending = await readLayoutEvents(bindings);
  assert.equal(pending.length, 12);
  assert.ok(pending.every(event => event.kind === "review"));
});

test("standalone layout requests and review show only a verified exact CDR name", () => {
  const presentation = layoutNoticePresentation({ kind: "request",
    source: { kind: "standalone", name: "Без поставки" }, articles: [pair] });
  assert.equal(presentation.subject, "Отдельное задание");
  assert.match(presentation.description, /Кирилл.*для этого артикула/u);
  assertCaption(arkadyCardCaption(presentation), "Открыть задачи ↗", pair);
  const batch = layoutNoticePresentation({ kind: "request",
    source: { kind: "standalone", id: "batch-1", name: "Без поставки" }, articles: [pair, other] });
  assert.equal(batch.articleCount, 2);
  assert.equal(batch.description, "Кирилл, подготовь макеты для этих артикулов.");
  assertCaption(arkadyCardCaption(batch), "Открыть задачи ↗", null, { kind: "standalone", id: "batch-1" });
  const stock = layoutNoticePresentation({ kind: "request",
    source: { kind: "stock", name: "Запасы на склад" }, articles: [pair] });
  assert.equal(stock.subject, "Запасы на склад");
  assert.equal(stock.description, "Кирилл, подготовь макеты для заявки на запасы.");

  const request = { kind: "review", articles: [pair], filePath };
  const review = layoutNoticePresentation(request);
  assert.equal(review.subject, "MT0012.A0318(D)");
  assert.equal(review.fileName, "MT0012.A0318(D).cdr");
  assert.equal(layoutNoticePresentation({ ...request, filePath: filePath.replace("(D)", "(CBI)") }).fileName, null);
});

test("layout notifications fall back before a send and never resend an ambiguous upload", async t => {
  const { bindings, outbox, create, handoff, send } = await fixture(t);
  await create([pair], { kind: "standalone", id: "standalone-1", name: "Без поставки" });
  let uploadCalls = 0, textCalls = 0;
  const sentText = [];
  const fetcher = async (url, init) => {
    if (url.endsWith("user.get")) return Response.json({ result: users });
    if (url.endsWith("File.upload")) {
      uploadCalls++;
      return Response.json({ result: true });
    }
    if (url.endsWith("message.add")) {
      textCalls++;
      sentText.push(JSON.parse(init.body));
      return Response.json({ result: 50 + textCalls });
    }
    return Response.json({ error: "Unexpected test request" }, { status: 500 });
  };
  const brokenAssets = { fetch: async () => new Response(null, { status: 404 }) };
  assert.equal(await send(fetcher, brokenAssets), 1);
  assert.equal(uploadCalls, 0);
  assert.equal(textCalls, 1);
  assert.equal(sentText[0].DIALOG_ID, "101");
  assert.match(sentText[0].MESSAGE, /Нужны макеты.*Отдельное задание.*Открыть задачи/su);
  assert.match(sentText[0].MESSAGE, /https:\/\/zzz:8673\/layouts\?article=MT0012.A0318&task=/u);
  await handoff();
  assert.equal(await send(fetcher), 0);
  assert.equal(await send(fetcher), 0);
  assert.equal(uploadCalls, 1);
  assert.equal(textCalls, 1);
  const state = await outbox.scope();
  assert.equal(state.operations.get("bitrix-notification:layout:handoff").value.status, "uncertain");
  await applyLayoutAction(bindings, { action: "return", requestId: "return", expectedRevision: 2, ...pair, comment: "Поправь размер." }, {
    actor: { id: "printing:box", role: "reviewer", name: "Бокс" },
  });
  assert.equal(await send(fetcher), 1);
  assert.equal(uploadCalls, 1);
  assert.equal(textCalls, 2);
  assert.equal(sentText[1].DIALOG_ID, "101");
  assert.match(sentText[1].MESSAGE, /Макет вернули на доработку/u);
  assert.doesNotMatch(sentText[1].MESSAGE, /Константин Быков/u);
  assert.match(sentText[1].MESSAGE, /Поправь размер\./u);
  assert.match(sentText[1].MESSAGE, /Открыть замечание/u);
});
