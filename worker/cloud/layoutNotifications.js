import { bitrixConfigured, sendBitrixLayoutNotice } from "./bitrixNotifications.js";
import { listBitrixRecipients } from "./bitrixRecipients.js";
import { ackLayoutEvent, readLayoutEvents } from "./layout-workflow.js";
import { designPeople, isDesignPerson, layoutWorkflowEnabled, reconcileLayoutIntake } from "./localLayoutWorkflow.js";

const text = (value, limit = 160) => String(value ?? "").replace(/[\[\]\u0000-\u0008\u000b-\u001f]/gu, "").slice(0, limit);

function messageFor(event, role) {
  const firstName = designPeople[role].split(" ")[0];
  const link = new URL("https://zzz:8673/layouts");
  if (event.articles.length === 1) link.searchParams.set("article", event.articles[0].article);
  const articles = event.articles.map(({ article, extension }) => `${text(article)}(${text(extension, 48)})`);
  const linkLabel = event.kind === "review" ? "Открыть проверку" : event.kind === "return" ? "Открыть замечание" : "Открыть задачи";
  const action = `[URL=${link.href}]${linkLabel}[/URL]`;
  if (event.kind === "review") {
    return `[B]Макет на проверке[/B]\n${firstName}, Кирилл передал ${articles[0]}. Файл .cdr найден. Путь указан в карточке.\n\n${action}`;
  }
  if (event.kind === "return") {
    return `[B]Макет возвращён на доработку[/B]\n${firstName}, Константин Быков вернул ${articles[0]}.\n${text(event.comment, 2000)}\n\n${action}`;
  }
  const list = articles.slice(0, 60).map(article => `• ${article}`).join("\n");
  const extra = articles.length > 60 ? `\nИ ещё ${articles.length - 60} в списке задач.` : "";
  return `[B]Нужны макеты[/B]\n${firstName}, ${text(event.source?.name)} · ${articles.length} поз.\n${list}${extra}\n\n${action}`;
}

export async function runLayoutIntake(bindings, store) {
  if (layoutWorkflowEnabled(bindings)) await reconcileLayoutIntake(bindings, store);
}

export async function sendLayoutNotifications(bindings, outbox, config, fetcher) {
  if (!layoutWorkflowEnabled(bindings) || !bitrixConfigured(config)) return 0;
  const events = await readLayoutEvents(bindings, { limit: 12 });
  if (!events.length) return 0;
  const directory = await listBitrixRecipients(config, fetcher);
  const recipients = new Map(Object.keys(designPeople).flatMap(role => {
    const matches = directory.filter(person => isDesignPerson(person.name, role));
    return matches.length === 1 ? [[role, matches[0].id]] : [];
  }));
  let sent = 0;
  for (const event of events) {
    const role = event.kind === "review" ? "reviewer" : "designer";
    const recipient = recipients.get(role);
    if (!recipient) continue;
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
      const delivery = await sendBitrixLayoutNotice(config, recipient, messageFor(event, role), fetcher);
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
