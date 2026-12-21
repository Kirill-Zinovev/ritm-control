import { useId, useState } from "react";
import { CircleCheck, Info } from "lucide-react";
import type {
  PrintingCatalogDifference, PrintingCatalogJob, PrintingCatalogReport, PrintingCatalogSyncStatus,
} from "../shared/printing-catalog-report";
import { Button } from "./ui";

export type CatalogPrintingFeedback = {
  status: PrintingCatalogSyncStatus;
  report?: PrintingCatalogReport;
  changes: PrintingCatalogDifference[];
  article: string;
  routeWarning?: string;
};

const plural = new Intl.PluralRules("ru-RU");
const jobNoun = { one: "задание", few: "задания", many: "заданий", other: "заданий", zero: "заданий", two: "задания" };
const outcomeLabels = { updated: "Обновлено", started: "Работа начата", blocked: "Требует проверки" };

const outcomeReasons: Record<string, string> = {
  "route-changed": "Станок или расширение нужно сверить через перенос заданий.",
  "position-unconfirmed": "Печать пока не подтвердила состояние строки.",
  "plan-incompatible": "Число листов не подходит к текущему плану.",
  "source-changed": "Задание изменилось во время обновления.",
  "counterpart-unavailable": "Участок пока не подтвердил обновление.",
};

function printingJobHref(job: PrintingCatalogJob, article: string) {
  const url = new URL(job.department === "roll" ? "/roll" : "/box", "https://zzz:8673");
  url.searchParams.set("supply", job.supplyId);
  url.searchParams.set("position", job.rowId);
  url.searchParams.set("article", job.article ?? article);
  if (job.kind === "stock") url.searchParams.set("stock", "1");
  return url.href;
}

function differenceText(change: PrintingCatalogDifference) {
  const label = change.field === "size" ? "Размер" : "Листов на изделие";
  const values = `${change.before ?? "—"} → ${change.after ?? "—"}`;
  return `${label} ${values}${change.field === "size" && change.after ? " см" : ""}`;
}

export function CatalogPrintingReport({ feedback }: { feedback: CatalogPrintingFeedback }) {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const { status, report, changes, article } = feedback;
  const jobs = report?.jobs ?? [];
  const count = report ? report.updated + report.started + report.blocked : 0;
  const success = status === "applied" && Boolean(report);
  const displayed = expanded ? jobs : jobs.slice(0, 3);
  const Icon = success ? CircleCheck : Info;

  return <section className={`catalog-print-report${success ? "" : " is-pending"}`} aria-label="Изменения в Печати">
    <h3><Icon size={20} aria-hidden="true"/> Изменения в Печати</h3>
    <div className="catalog-print-result" role="status">
      {changes.map(change => <strong key={change.field}>{differenceText(change)}</strong>)}
      {status === "pending" && <p>Печать ещё ждёт обновления.</p>}
      {status === "incomplete" && <p>Заполните размер и число листов на изделие.</p>}
      {status === "applied" && !report && <p>Итог по заданиям пока недоступен.</p>}
      {report && <>
        {count > 0 && <p>Обновлено <b>{report.updated.toLocaleString("ru-RU")}</b> {jobNoun[plural.select(report.updated)]}</p>}
        {report.started > 0 && <p className="catalog-print-warning">
          Уже начата работа · {report.started.toLocaleString("ru-RU")} {jobNoun[plural.select(report.started)]}
        </p>}
        {report.blocked > 0 && <p className="catalog-print-warning">
          Требуют проверки · {report.blocked.toLocaleString("ru-RU")} {jobNoun[plural.select(report.blocked)]}
        </p>}
        {!count && report.complete !== false && <p>Нет заданий для обновления.</p>}
        {report.complete === false && <p className="catalog-print-warning">Часть заданий пока не удалось проверить.</p>}
      </>}
    </div>
    {jobs.length > 0 && <>
      <ul className="catalog-print-jobs" id={listId}>
        {displayed.map(job => <li key={JSON.stringify([job.kind, job.supplyId, job.rowId])}>
          <div className="catalog-print-job-title">
            {expanded ? <a href={printingJobHref(job, article)} target="_blank" rel="noopener noreferrer">{job.title}</a> : <span>{job.title}</span>}
            {expanded && <small>{job.department === "box" ? "Бокс" : "Рулонная печать"}{job.reason && outcomeReasons[job.reason] ? ` · ${outcomeReasons[job.reason]}` : ""}</small>}
          </div>
          <span className={`catalog-print-job-status is-${job.outcome}`}>{outcomeLabels[job.outcome]}</span>
        </li>)}
      </ul>
      {expanded && count > jobs.length && <p className="catalog-print-more">
        В отчёте показано {jobs.length.toLocaleString("ru-RU")} из {count.toLocaleString("ru-RU")} заданий.
      </p>}
      {jobs.length === 1 ?
        <a className="button primary catalog-print-open" href={printingJobHref(jobs[0], article)}
          target="_blank" rel="noopener noreferrer">Открыть задания</a> :
        <Button className="catalog-print-open" primary aria-expanded={expanded} aria-controls={listId}
          onClick={() => setExpanded(value => !value)}>{expanded ? "Свернуть задания" : "Открыть задания"}</Button>}
    </>}
  </section>;
}
