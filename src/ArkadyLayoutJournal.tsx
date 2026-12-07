import { useState } from "react";
import { Button, Notice } from "./ui";

type IntakeRow = {
  sourceKind: "supply" | "stock";
  source: string;
  status: "pending" | "retry" | "complete" | "removed";
  reason: "registry" | "temporary" | null;
  at: string;
  attempts: number;
  nextAttemptAt: string | null;
};
type DeliveryRow = {
  action: "request" | "review" | "approved" | "return" | null;
  status: "pending" | "sending" | "sent" | "uncertain" | "failed";
  source: string;
  articles: string[];
  articleCount: number;
  audience: ("box" | "roll" | "designer" | "reviewer")[];
  at: string;
  messageId: number | null;
};
type Journal = { intake: IntakeRow[]; deliveries: DeliveryRow[] };

const clock = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});
const time = (value: string) => Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : "—";
const intakeLabels = { pending: "Ожидает обработки", retry: "Запланирован повтор", complete: "Заявка обработана", removed: "Источник снят" };
const deliveryLabels = { pending: "Ожидает отправки", sending: "Отправляется", sent: "Битрикс подтвердил", uncertain: "Доставка не подтверждена", failed: "Ошибка отправки" };
const actions = { request: "Задание дизайнеру", review: "На проверку", approved: "Макет готов", return: "На доработку" };
const audiences = { box: "Бокс", roll: "Рулонная печать", designer: "Дизайнер", reviewer: "Проверяющий" };

export default function ArkadyLayoutJournal() {
  const [data, setData] = useState<Journal | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/bitrix-settings?view=layout-journal", {
        cache: "no-store", signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json();
      if (!response.ok || !Array.isArray(result?.intake) || !Array.isArray(result?.deliveries))
        throw new Error("Не удалось загрузить журнал макетов.");
      setData(result);
    } catch { setError("Не удалось загрузить журнал макетов."); }
    finally { setLoading(false); }
  }

  return <details className="arkady-journal" onToggle={event => {
    if (event.currentTarget.open && !data && !loading) void load();
  }}>
    <summary>Журнал макетов и доставки</summary>
    <div className="arkady-journal-body">
      <Button onClick={() => void load()} disabled={loading}>Обновить журнал</Button>
      {error && <Notice tone="warning">{error}</Notice>}
      {loading && <p role="status">Загружаем журнал…</p>}
      {data && <>
        <h3>Заявки из поставок и запасов</h3>
        {data.intake.length
          ? <ul>{data.intake.map((row, index) => <li key={index}>
            <div>
              <strong>{row.source || (row.sourceKind === "stock" ? "Запасы" : "Поставка")}</strong>
              <small>{row.reason === "registry" ? "Реестр макетов недоступен. " : row.reason ? "Временная ошибка обработки. " : ""}
                {row.nextAttemptAt ? `Следующая попытка с ${time(row.nextAttemptAt)} МСК. ` : ""}
                {row.attempts ? `Попыток: ${row.attempts}` : ""}</small>
            </div>
            <div><span className={row.status === "complete" ? "arkady-badge ok" : "arkady-badge"}>{intakeLabels[row.status]}</span><small>{time(row.at)} МСК</small></div>
          </li>)}</ul> : <p>Заявок пока нет.</p>}
        <h3>Уведомления в Битрикс24</h3>
        {data.deliveries.length
          ? <ul>{data.deliveries.map((row, index) => <li key={index}>
            <div>
              <strong>{row.action ? actions[row.action] : "Уведомление о макете"}</strong>
              <small>{[row.source, row.audience.map(value => audiences[value]).join(", "),
                row.articles.join(", ") + (row.articleCount > row.articles.length ? ` и ещё ${row.articleCount - row.articles.length}` : ""),
              ].filter(Boolean).join(" · ")}</small>
              {row.status === "uncertain" && <small>Проверьте сообщение в Битрикс24.</small>}
            </div>
            <div><span className={row.status === "sent" ? "arkady-badge ok" : "arkady-badge"}>{deliveryLabels[row.status]}</span>
              <small>{time(row.at)} МСК{row.messageId ? ` · № ${row.messageId}` : ""}</small></div>
          </li>)}</ul> : <p>Уведомлений пока нет.</p>}
      </>}
    </div>
  </details>;
}
