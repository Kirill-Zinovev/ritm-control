import { bitrixConfigured, sendBitrixLayoutNotice } from "./bitrixNotifications.js";
import { layoutNoticeLink, layoutNoticePresentation } from "./arkadyCards.js";
import { listBitrixRecipients } from "./bitrixRecipients.js";
import { ackLayoutEvent, readLayoutEvents, readLayoutWorkflow } from "./layout-workflow.js";
import { isDesignExtension, isDesignSource } from "./layout-workflow-store.js";
import { designPeople, isDesignPerson, layoutWorkflowEnabled, reconcileLayoutIntake } from "./localLayoutWorkflow.js";

const text = (value, limit = 160) => String(value ?? "").replace(/[\[\]\u0000-\u0008\u000b-\u001f]/gu, "").slice(0, limit);

function layoutNotice(event) {
  const presentation = layoutNoticePresentation(event);
  const { url, linkLabel } = presentation || layoutNoticeLink(event);
  const action = `[URL=${url}]${linkLabel}[/URL]`;
  if (!presentation) {
    const [row] = event.articles;
    const item = text(row.article, 240) + (row.extension ? `(${text(row.extension, 48)})` : "");
    return { message: `[B]Макет возвращён на доработку[/B]\nКирилл, Константин Быков вернул ${item}.\n${text(event.comment, 2000)}\n\n${action}` };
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

export async function sendLayoutNotifications(bindings, outbox, config, fetcher) {
  if (!layoutWorkflowEnabled(bindings) || !bitrixConfigured(config)) return 0;
  const events = await readLayoutEvents(bindings, { limit: 12 });
  if (!events.length) return 0;
  const pairKey = ({ article, extension }) => JSON.stringify([article, extension]);
  const review = events.some(event => event.articles.some(row => !isDesignExtension(row.extension)));
  const { tasks } = review ? await readLayoutWorkflow(bindings, { tasksOnly: true }) : { tasks: [] };
  const sources = new Map(tasks.map(task => [pairKey(task), task.sources]));
  const eligible = [];
  for (const event of events) {
    const articles = event.articles.filter(row => {
      if (isDesignExtension(row.extension) || (!row.extension && event.source?.kind === "standalone")) return true;
      return sources.get(pairKey(row))?.some(source => isDesignSource(row.extension, source) &&
        (event.kind !== "request" || (source.kind === event.source?.kind && source.id === event.source?.id)));
    });
    if (articles.length) eligible.push({ ...event, articles });
    else await ackLayoutEvent(bindings, event.id);
  }
  if (!eligible.length) return 0;
  const directory = await listBitrixRecipients(config, fetcher);
  const recipients = new Map(Object.keys(designPeople).flatMap(role => {
    const matches = directory.filter(person => isDesignPerson(person.name, role));
    return matches.length === 1 ? [[role, matches[0].id]] : [];
  }));
  let sent = 0;
  for (const event of eligible) {
    const role = event.kind === "review" ? "reviewer" : "designer";
    const recipient = recipients.get(role);
    if (!recipient) continue;
    const notice = layoutNotice(event);
    const id = "layout:" + event.id;
    const reserved = await outbox.withScope(scope => {
      if (scope.meta("bitrixNotificationsEnabled") !== true) return "disabled";
      if (scope.operations.has("bitrix-notification:" + id)) return "reserved";
      scope.putOperation("bitrix-notification", {
        id, status: "sending", department: "roll", createdAt: event.createdAt,
      });
      return "ready";
    }, { waitMs: 1200 });
    if (reserved === "disabled") break;
    if (reserved === "ready") {
      const delivery = await sendBitrixLayoutNotice({ ...config, ASSETS: bindings.ASSETS }, recipient, notice, fetcher);
      await outbox.withScope(scope => scope.putOperation("bitrix-notification", {
        id, department: "roll", createdAt: event.createdAt, ...delivery,
      }), { waitMs: 1200 });
      if (delivery.status === "sent") sent++;
    }
    // Unknown delivery is retained in the outbox for operator reconciliation.
    // Resending after the transport has started could duplicate a personal message.
    await ackLayoutEvent(bindings, event.id);
  }
  return sent;
}
