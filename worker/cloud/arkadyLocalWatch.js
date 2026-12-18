import { stockCompletionPresentation, supplyWatchPresentation } from "./arkadyCards.js";
import { runArkadyCutReminders } from "./arkadyCutReminders.js";
import { formatStockCompletion } from "./arkadyStockWatch.js";
import { evaluateArkadyWatch } from "./arkadyWatch.js";
import { localBitrixBindings, localBitrixStore } from "./arkadyLocalBitrix.js";
import { readAssemblyV2Events } from "./assemblyV2Events.js";
import { completionPraise, decryptBitrixConfig, drainBitrixNotifications, queueBitrixNotifications, sendBitrixCutReminder } from "./bitrixNotifications.js";
import { readBitrixRecipient } from "./bitrixRecipients.js";
import { cutReminderRecipients, cutReminderRecipientsKey } from "./bitrixSettings.js";
import { readLocalPrintingState } from "./local-printing-state.mjs";
import { localProductionSource, localSupplyDelivered, readLocalSupplyReceipts } from "./localProduction.js";
import { readLocalStockHistory } from "./localStocks.js";
import { runLayoutIntake, sendLayoutNotifications } from "./layoutNotifications.js";

const departments = ["roll", "box"];
const sentOrQueued = (scope, id) => scope.operations.has("bitrix-notification:" + id);
const supplyCompletionId = (id, department) => `watch:${id}:${department}:complete`;
const stockCompletionId = id => `stock-batch:${id}:complete`;
const stockKey = ({department, destination, uid}) => JSON.stringify([department, destination, uid]);

function activationTime(scope) {
  const at = scope.meta("bitrixNotificationsEnabledAt");
  return scope.meta("bitrixNotificationsEnabled") === true && scope.meta("bitrixNotificationConfig") &&
    Number.isSafeInteger(at) && at > 0 ? at : null;
}

function verifiedAfter(status, time, since, now) {
  const at = Date.parse(time);
  return status === "verified" && at > since && at <= now;
}

function supplyAssignment(receipt) {
  return {
    ...receipt.result,
    steps: receipt.result.steps.map(step => ({
      ...step, lines: receipt.lines.filter(line => line.department === step.department),
    })),
  };
}

function noticeShipmentId(id) {
  const assignment = /^production:([a-f0-9-]{36}):(?:shared|roll|box)$/i.exec(id);
  if (assignment) return "RITM-SUPPLY-" + assignment[1];
  return /^watch:(RITM-SUPPLY-[a-f0-9-]{36}):(?:roll|box):complete$/i.exec(id)?.[1];
}

function stockAssignment(receipt) {
  const steps = departments.map(department => ({ department, status: "verified",
    plan: { entries: receipt.added.filter(line => line.department === department) } }));
  return { ...receipt.operation, destination: receipt.added[0].destination, createdAt: receipt.date, steps };
}

async function localPrintingSnapshot(store, readPrinting) {
  const { snapshot } = await localProductionSource(store);
  const printing = await readPrinting(snapshot.value);
  return printing?.localPrinting?.state === "ready" ? printing : null;
}

function supplyCompletions(printing, receipts, now) {
  const supplies = receipts.map(receipt => receipt.supply);
  const watches = Object.fromEntries(supplies.map(supply => [supply.id, { createdAt: supply.createdAt }]));
  return evaluateArkadyWatch({ printing, supplies, watches, now }).events;
}

async function localCutReminders(store, outbox, printing, production, since, config, fetcher) {
  const supplies = production.map(receipt => receipt.supply);
  const byShipment = new Map(supplies.map(supply => [supply.id, supply]));
  const events = await readAssemblyV2Events(store);
  const packing = events.filter(event => event.kind === "work" && event.operation === "packing" &&
    byShipment.has(event.shipmentId) && Date.parse(event.createdAt) >= Date.parse(byShipment.get(event.shipmentId).createdAt));
  const packingIds = new Set(packing.map(event => event.eventId));
  const workEvents = [...packing, ...events.filter(event => event.kind === "cancel" && packingIds.has(event.eventId))];
  const isLocal = row => row.localD1 === true && byShipment.has(row.assemblyShipmentId);
  const current = {
    ...printing, supplies: printing.supplies.filter(isLocal), sheets: printing.sheets.filter(isLocal),
    _assemblyStages: { checkedAt: printing.snapshotAt },
  };
  return runArkadyCutReminders(outbox, current, {
    localSource: {
      supplies, workEvents,
      isCurrent: async scope => activationTime(scope) === since &&
        await store.readMeta("localProductionRevision") === printing.productionSupplyRevision,
    },
    readRecipient: id => readBitrixRecipient(config, id, fetcher),
    send: (id, event) => sendBitrixCutReminder(config, id, event, fetcher),
  });
}

async function stockCompletions(store, service, seed, receipts) {
  if (!receipts.length) return [];
  const [history, closes] = await Promise.all([
    readLocalStockHistory(store, service, seed), store.readOperationsByKind("local-stock-close"),
  ]);
  const verifiedCloses = new Set(closes.filter(row => row.status === "verified").map(row => row.entryId));
  const confirmed = new Map([
    ...history.ready.filter(row => row.confirmed),
    ...history.entries.filter(row => row.event === "close" && verifiedCloses.has(row.id)),
  ].map(row => [stockKey(row), row]));
  return receipts.filter(receipt => receipt.added.every(entry => {
    const row = confirmed.get(stockKey(entry));
    return row?.article === entry.article && row.quantity >= entry.quantity &&
      row.print === "done" && row.cut === "done" &&
      (!row.closedAt || Date.parse(row.closedAt) >= Date.parse(receipt.date));
  })).map(receipt => ({
    id: stockCompletionId(receipt.id), manager: receipt.manager, destination: receipt.added[0].destination,
    batchName: receipt.operation.batchName,
    quantity: receipt.added.reduce((sum, entry) => sum + entry.quantity, 0),
    sections: departments.map(department => ({
      department, entries: receipt.added.filter(entry => entry.department === department),
    })).filter(section => section.entries.length),
  }));
}

function queueCompletion(scope, event, kind) {
  if (sentOrQueued(scope, event.id)) return 0;
  const joke = completionPraise(scope, event.id);
  const title = String(event.name || "").replace(/[\r\n\[\]]/g, " ").trim().slice(0, 180);
  const department = event.department === "roll" ? "Рулонная печать" : "Бокс";
  const message = kind === "stock" ? formatStockCompletion(event, { joke }) :
    `🦎 [B]Аркадий на связи![/B]\n\n✅ [B]ПЕЧАТЬ И ПОРЕЗКА ЗАВЕРШЕНЫ[/B]\n\n📍 Поставка: [B]${title}[/B]\nУчасток: [B]${department}[/B]\nКоличество: ${event.quantity} шт.${joke ? `\n\n[I]${joke}[/I]` : ""}`;
  scope.putOperation("bitrix-notification", {
    id: event.id, status: "pending", department: "roll", message,
    presentation: kind === "stock" ? stockCompletionPresentation(event, { joke }) : supplyWatchPresentation(event, joke),
    createdAt: new Date().toISOString(),
  });
  return 1;
}

export async function runLocalArkady(bindings, store, {
  fetcher = fetch,
  readPrinting = snapshot => readLocalPrintingState(snapshot, bindings.RITM_LOCAL_PRINTING_STATE),
} = {}) {
  await runLayoutIntake(bindings, store).catch(() => undefined);
  const outbox = localBitrixStore(store);
  const bitrix = localBitrixBindings(bindings);
  if (!bitrix.RITM_ASSEMBLY_SYNC_SECRET || await outbox.readMeta("bitrixNotificationsEnabled") !== true)
    return { ok: true, queued: 0 };
  const previous = await outbox.scope();
  const since = activationTime(previous);
  if (!since) return { ok: true, queued: 0 };
  let config;
  try { config = await decryptBitrixConfig(bitrix, previous.meta("bitrixNotificationConfig")); }
  catch { return { ok: true, queued: 0 }; }
  await sendLayoutNotifications(bindings, outbox, config, fetcher).catch(() => undefined);

  const now = store.now();
  const [productionReceipts, stocks] = await Promise.all([
    readLocalSupplyReceipts(store),
    store.readOperationsByKind("local-stock").then(rows => rows.filter(row =>
      row.added?.length && verifiedAfter(row.operation?.status, row.date, since, now))),
  ]);
  const production = productionReceipts.active.filter(row => row.action === "create" && verifiedAfter(row.status, row.createdAt, since, now));
  const pendingAssignments = production.filter(({ id }) =>
    !["shared", "roll", "box"].some(area => sentOrQueued(previous, `production:${id}:${area}`)));
  const assignments = [];
  for (const receipt of pendingAssignments) {
    if (!receipt.planRevision || await localSupplyDelivered(bindings.RITM_LOCAL_POSITION_TARGETS, receipt))
      assignments.push(receipt);
  }
  const recipients = cutReminderRecipients(previous.meta(cutReminderRecipientsKey));
  const checkCut = production.length > 0 && Boolean(recipients.roll || recipients.box);
  const pendingSupplyReports = production.filter(receipt => receipt.supply.parts.some(part =>
    !sentOrQueued(previous, supplyCompletionId(receipt.supply.id, part.department))));
  const [printingSource, stockDone] = await Promise.allSettled([
    checkCut || pendingSupplyReports.length ? localPrintingSnapshot(store, readPrinting) : null,
    stockCompletions(store, bindings.RITM_LOCAL_PRINTING_STATE, bindings.RITM_LOCAL_STOCK_SEED,
      stocks.filter(receipt => !sentOrQueued(previous, stockCompletionId(receipt.id)))),
  ]);
  const printing = printingSource.value;
  const productionDone = printing ? supplyCompletions(printing, pendingSupplyReports, now) : [];

  const queued = await outbox.withScope(async scope => {
    if (activationTime(scope) !== since) return null;
    if ((await store.readMeta("localProductionRevision") ?? null) !== (productionReceipts.revision ?? null)) return null;
    for (const { value } of scope.operations.values()) {
      if (value.status === "pending" && productionReceipts.retiredIds.has(noticeShipmentId(value.id)))
        scope.putOperation("bitrix-notification", { ...value, status: "superseded" });
    }
    let count = 0;
    for (const receipt of assignments)
      count += queueBitrixNotifications(scope, supplyAssignment(receipt),
        { kind: "production", enabled: true, manager: receipt.manager });
    for (const receipt of stocks)
      count += queueBitrixNotifications(scope, stockAssignment(receipt),
        { kind: "stock", enabled: true, manager: receipt.manager });
    for (const event of productionDone) count += queueCompletion(scope, event, "production");
    for (const event of stockDone.value || []) count += queueCompletion(scope, event, "stock");
    return count;
  });
  if (queued === null) return { ok: true, queued: 0 };
  const presentationBindings = { ASSETS: bindings.ASSETS, RITM_BITRIX_LOCAL_MODE: true };
  await drainBitrixNotifications({ ...bitrix, ...presentationBindings }, outbox, fetcher);
  if (checkCut && printing) {
    const cutReminders = await localCutReminders(store, outbox, printing, production, since,
      { ...config, ...presentationBindings }, fetcher).catch(() => ({ ok: false }));
    return { ok: true, queued, cutReminders };
  }
  return { ok: true, queued };
}
