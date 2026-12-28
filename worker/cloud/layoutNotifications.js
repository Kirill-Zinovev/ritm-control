import { bitrixConfigured, sendBitrixLayoutNotice } from "./bitrixNotifications.js";
import { layoutNoticeLink, layoutNoticePresentation } from "./arkadyCards.js";
import { machineDepartment } from "../../agent/productionSupplies.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { listBitrixRecipients } from "./bitrixRecipients.js";
import { layoutApprovalRecipientsKey, layoutApprovalRecipientState } from "./bitrixSettings.js";
import { ackLayoutEvent, lookupApprovedLayouts, lookupSharedLayouts, readLayoutEvents, readLayoutWorkflow } from "./layout-workflow.js";
import { isDesignExtension, isDesignSource } from "./layout-workflow-store.js";
import { designPeople, isDesignPerson, layoutWorkflowEnabled, reconcileLayoutIntake } from "./localLayoutWorkflow.js";
import { layoutNoticeDetails } from "./layoutDeliveryJournal.js";

const text = (value, limit = 160) => String(value ?? "").replace(/[\[\]\u0000-\u0008\u000b-\u001f]/gu, "").slice(0, limit);
const productionDepartments = ["box", "roll"];

function layoutNotice(event) {
  const presentation = layoutNoticePresentation(event);
  const { url, linkLabel } = presentation || layoutNoticeLink(event);
  const action = `[URL=${url}]${linkLabel}[/URL]`;
  if (event.kind === "approved") {
    const { heading, subject, description, locations } = presentation;
    return { presentation,
      message: [`[B]${heading}[/B]`, subject, description, ...locations, "", action].join("\n") };
  }
  if (!presentation) {
    const [row] = event.articles;
    const item = text(row.article, 240) + (row.extension ? `(${text(row.extension, 48)})` : "");
    return { message: `[B]Макет вернули на доработку[/B]\nКирилл, проверь замечание по ${item}.\n${text(event.comment, 2000)}\n\n${action}` };
  }
  const { heading, subject, description, articles, fileName } = presentation;
  let detail = "Проверьте файл в карточке.";
  if (event.kind === "request") {
    detail = articles.slice(0, 60).map(article => `• ${article}`).join("\n");
    if (articles.length > 60) detail += `\nИ ещё ${articles.length - 60} в списке задач.`;
  } else if (fileName) {
    detail = `${text(fileName, 300)} · Файл найден`;
  }
  return { presentation, message: `[B]${heading}[/B]\n${subject}\n${description}\n${detail}\n\n${action}` };
}

export async function runLayoutIntake(bindings, store) {
  if (layoutWorkflowEnabled(bindings)) await reconcileLayoutIntake(bindings, store);
}

async function approvedDepartments(bindings, event, fetcher) {
  const sources = event.sources || [];
  const recoded = sources.some(source => source.catalogRecoded === true);
  const linked = productionDepartments.filter(department => sources.some(source => source.department === department));
  if (linked.length && !recoded) return linked;
  const { article, extension } = event.articles[0];
  if ((!recoded && !sources.some(source => source.kind === "standalone")) || !article || article.length > 120 || !extension) return [];
  const catalog = await Promise.all(["OZON", "WB"].map(market =>
    readAssemblyProductionCatalog(bindings, market, [article], fetcher, { timeout: 2500 })));
  const normalize = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
  const matches = catalog.flat().filter(entry => normalize(entry.article) === article && normalize(entry.printExtension) === extension);
  const matchesDepartments = new Set(matches.map(entry => machineDepartment(entry.machine)));
  const [department] = matchesDepartments;
  return matchesDepartments.size === 1 && productionDepartments.includes(department) ? [department] : [];
}

function approvedNoticeSources(event, approved, audience) {
  const { article, extension } = event.articles[0];
  const sources = [...(event.sources || [])];
  if (approved.article === article && approved.extension === extension) sources.push(...approved.sources);
  const relevant = new Map();
  for (const item of sources) {
    // Keep the original supply/stock label while delivering the recoded file to its current section.
    const source = item.catalogRecoded === true ? { ...item, department: audience[0] } : item;
    if (!audience.includes(source.department) && !(source.kind === "standalone" && !source.department)) continue;
    const key = JSON.stringify([source.kind, source.id, source.department || null]);
    if (!relevant.has(key)) relevant.set(key, source);
  }
  return [...relevant.values()];
}

async function sendApprovedLayouts(bindings, outbox, config, events, fetcher) {
  if (!events.length) return 0;
  const teams = layoutApprovalRecipientState(await outbox.readMeta(layoutApprovalRecipientsKey));
  const states = await lookupApprovedLayouts(bindings, events.map(event => event.articles[0]));
  let sent = 0;
  for (const [index, event] of events.entries()) {
    const { approved } = states[index];
    const approvedAt = Date.parse(event.createdAt);
    if (!approved ||
        !productionDepartments.some(department => teams[department].ids.length && approvedAt > teams[department].from)) {
      await ackLayoutEvent(bindings, event.id);
      continue;
    }
    let departments;
    try { departments = await approvedDepartments(bindings, event, fetcher); }
    catch { continue; }
    const destinations = new Map();
    for (const department of departments) {
      if (approvedAt <= teams[department].from) continue;
      for (const dialogId of teams[department].ids)
        destinations.set(dialogId, [...(destinations.get(dialogId) || []), department]);
    }
    const approvedRecipients = [...destinations.keys()];
    for (const [dialogId, audience] of destinations) {
      const sources = approvedNoticeSources(event, approved, audience);
      const notice = layoutNotice({ ...event, departments: audience, sources });
      const id = "layout:" + event.id + ":approved:" + dialogId;
      const record = { id, departments: audience, department: audience[0], createdAt: event.createdAt,
        layout: layoutNoticeDetails({ ...event, source: sources[0] }, audience),
        sendingAt: new Date(outbox.now()).toISOString() };
      const reserved = await outbox.withScope(scope => {
        if (scope.meta("bitrixNotificationsEnabled") !== true) return "disabled";
        const current = layoutApprovalRecipientState(scope.meta(layoutApprovalRecipientsKey));
        if (audience.some(department => !current[department].ids.includes(dialogId) || approvedAt <= current[department].from))
          return "changed";
        if (scope.operations.has("bitrix-notification:" + id)) return "reserved";
        scope.putOperation("bitrix-notification", { ...record, status: "sending" });
        return "ready";
      }, { waitMs: 1200 });
      if (reserved === "disabled" || reserved === "changed") return sent;
      if (reserved !== "ready") continue;
      const delivery = await sendBitrixLayoutNotice({ ...config, ASSETS: bindings.ASSETS }, dialogId, notice, fetcher,
        { approvedRecipients });
      await outbox.withScope(scope => scope.putOperation("bitrix-notification", {
        ...record, ...delivery, updatedAt: new Date(outbox.now()).toISOString(),
      }), { waitMs: 1200 });
      if (delivery.status === "sent") sent++;
    }
    await ackLayoutEvent(bindings, event.id);
  }
  return sent;
}

export async function sendLayoutNotifications(bindings, outbox, config, fetcher) {
  if (!layoutWorkflowEnabled(bindings) || !bitrixConfigured(config)) return 0;
  const [approved, personal, requests] = await Promise.all([
    readLayoutEvents(bindings, { limit: 12, kind: "approved" }),
    readLayoutEvents(bindings, { limit: 12, excludeKind: "approved" }),
    readLayoutEvents(bindings, { limit: 12, kind: "request" }),
  ]);
  let sent = await sendApprovedLayouts(bindings, outbox, config, approved, fetcher);
  const events = [...new Map([...personal, ...requests].map(event => [event.id, event])).values()];
  if (!events.length) return sent;
  const pairKey = ({ article, extension }) => JSON.stringify([article, extension]);
  const review = events.some(event => event.articles.some(row => !isDesignExtension(row.extension)));
  const { tasks } = review ? await readLayoutWorkflow(bindings, { tasksOnly: true }) : { tasks: [] };
  const sources = new Map(tasks.map(task => [pairKey(task), task.sources]));
  const requested = [...new Map(events.flatMap(event => event.articles).map(row => [pairKey(row), row])).values()];
  const states = [];
  for (let offset = 0; offset < requested.length; offset += 5000)
    states.push(...await lookupSharedLayouts(bindings, requested.slice(offset, offset + 5000)));
  const sharedStates = new Map(states.map(row => [pairKey(row), row]));
  const eligible = [];
  for (const event of events) {
    const articles = event.articles.filter(row => {
      const state = sharedStates.get(pairKey(row));
      if (state?.approved && state.approved.article !== row.article) return false;
      if (state?.task && state.task.article !== row.article) return false;
      if (isDesignExtension(row.extension) || (!row.extension && event.source?.kind === "standalone")) return true;
      return sources.get(pairKey(row))?.some(source => isDesignSource(row.extension, source) &&
        (event.kind !== "request" || (source.kind === event.source?.kind && source.id === event.source?.id)));
    });
    if (articles.length) eligible.push({ ...event, articles });
    else await ackLayoutEvent(bindings, event.id);
  }
  if (!eligible.length) return sent;
  const directory = await listBitrixRecipients(config, fetcher);
  const recipients = new Map(Object.keys(designPeople).flatMap(role => {
    const matches = directory.filter(person => isDesignPerson(person.name, role));
    return matches.length === 1 ? [[role, matches[0].id]] : [];
  }));
  for (const event of eligible) {
    const role = event.kind === "review" ? "reviewer" : "designer";
    const recipient = recipients.get(role);
    if (!recipient) continue;
    const notice = layoutNotice(event);
    const id = "layout:" + event.id;
    const record = { id, department: "roll", createdAt: event.createdAt, layout: layoutNoticeDetails(event, [role]),
      sendingAt: new Date(outbox.now()).toISOString() };
    const reserved = await outbox.withScope(scope => {
      if (scope.meta("bitrixNotificationsEnabled") !== true) return "disabled";
      if (scope.operations.has("bitrix-notification:" + id)) return "reserved";
      scope.putOperation("bitrix-notification", { ...record, status: "sending" });
      return "ready";
    }, { waitMs: 1200 });
    if (reserved === "disabled") break;
    if (reserved === "ready") {
      const delivery = await sendBitrixLayoutNotice({ ...config, ASSETS: bindings.ASSETS }, recipient, notice, fetcher);
      await outbox.withScope(scope => scope.putOperation("bitrix-notification", {
        ...record, ...delivery, updatedAt: new Date(outbox.now()).toISOString(),
      }), { waitMs: 1200 });
      if (delivery.status === "sent") sent++;
    }
    // Unknown delivery is retained in the outbox for operator reconciliation.
    // Resending after the transport has started could duplicate a personal message.
    await ackLayoutEvent(bindings, event.id);
  }
  return sent;
}
