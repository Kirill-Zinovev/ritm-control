import { useEffect, useState } from "react";
import { ArrowSquareOut } from "./icons";
import { localPrintingUrl } from "./localRitmLinks";
import { Button } from "./ui";
import "./layoutWorkflow.css";

type LayoutPosition = {
  article: string;
  department: "box" | "roll";
  extension?: string | null;
};

type LayoutNeed = LayoutPosition & { missing: ("layout" | "photo")[] };

export type LayoutCheck = {
  missing: LayoutNeed[];
  disabled?: (LayoutPosition & { reason: string })[];
  readyCount: number;
  status: "available" | "unavailable";
};

type LayoutTask = LayoutPosition & {
  id: string;
  status: "designer" | "review" | "approved";
};

type LayoutSource = { sourceKind: "supply" | "stock"; sourceId: string };
type LayoutResponse = { ok: true; layoutCheck: LayoutCheck; tasks: LayoutTask[]; url?: string };

const endpoint = "/api/layout-workflow";
const departments = { box: "Бокс", roll: "Рулонная печать" };
const taskStatus = { designer: "У дизайнера", review: "На проверке", approved: "Готово" };

function positionKey({ article, department, extension }: LayoutPosition) {
  return JSON.stringify([article.trim().toUpperCase(), department, extension?.trim().toUpperCase() || ""]);
}

function layoutTasksLink(url: string | undefined) {
  if (!url) return "";
  try {
    const target = new URL(url, localPrintingUrl);
    return target.origin === new URL(localPrintingUrl).origin && target.pathname === "/layouts" ? target.href : "";
  } catch {
    return "";
  }
}

async function readLayoutResponse(response: Response): Promise<LayoutResponse> {
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true || !Array.isArray(data.tasks) ||
      !Array.isArray(data.layoutCheck?.missing)) {
    throw new Error(typeof data?.message === "string" ? data.message : "Не удалось получить состояние макетов.");
  }
  return data;
}

function PositionName({ position }: { position: LayoutPosition }) {
  return (
    <span className="layout-workflow-position">
      <strong>{position.article}</strong>
      <small>{departments[position.department]}{position.extension && ` · ${position.extension}`}</small>
    </span>
  );
}

function MissingLayouts({ missing }: { missing: LayoutNeed[] }) {
  if (!missing.length) return null;
  return (
    <details className="layout-workflow-list" open={missing.length <= 4}>
      <summary>Требуют проверки · {missing.length}</summary>
      <ul>
        {missing.map(position => (
          <li key={positionKey(position)}>
            <PositionName position={position} />
            <span className="layout-workflow-mark is-missing">
              {position.missing.includes("layout")
                ? position.missing.includes("photo") ? "Нет макета и фото" : "Нет макета"
                : "Нет фото"}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function DisabledLayouts({ positions = [] }: { positions?: LayoutCheck["disabled"] }) {
  if (!positions.length) return null;
  return (
    <details className="layout-workflow-list" open={positions.length <= 4}>
      <summary>Макеты отключены · {positions.length}</summary>
      <ul>
        {positions.map(position => (
          <li key={positionKey(position)}>
            <PositionName position={position} />
            <span className="layout-workflow-mark is-missing">{position.reason}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function LayoutPreview({ check }: { check?: LayoutCheck }) {
  if (!check) return null;
  return (
    <section className="layout-workflow layout-workflow--preview" aria-label="Проверка макетов">
      <h4>Макеты</h4>
      {check.status === "unavailable" ? <p role="status">Проверка макетов пока недоступна.</p> : (
        <>
          <p>Подтверждённые макеты · {check.readyCount}</p>
          <MissingLayouts missing={check.missing} />
          <DisabledLayouts positions={check.disabled} />
        </>
      )}
    </section>
  );
}

export function LayoutWorkflowCard({ sourceKind, sourceId }: LayoutSource) {
  const [record, setRecord] = useState<LayoutResponse | null>(null);
  const [readError, setReadError] = useState("");
  const [sendError, setSendError] = useState("");
  const [sending, setSending] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (sending) return;
    let active: AbortController | undefined;
    const load = () => {
      active?.abort();
      const request = new AbortController();
      active = request;
      const params = new URLSearchParams({ sourceKind, sourceId });
      void fetch(`${endpoint}?${params}`, { cache: "no-store", signal: request.signal })
        .then(readLayoutResponse)
        .then((data) => {
          if (request.signal.aborted) return;
          setRecord(data);
          setReadError("");
        }).catch((error: unknown) => {
          if (!request.signal.aborted) setReadError(error instanceof Error ? error.message : "Не удалось проверить макеты.");
        });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      active?.abort();
      window.removeEventListener("focus", load);
    };
  }, [sourceKind, sourceId, sending, reload]);

  const taskPositions = new Set(record?.tasks.map(positionKey));
  const unrequested = record?.layoutCheck.missing.filter(position => !taskPositions.has(positionKey(position))) || [];
  const available = !readError && record?.layoutCheck.status === "available";
  const tasksLink = layoutTasksLink(record?.url);

  async function send() {
    if (sending || !available || !unrequested.length) return;
    setSending(true);
    setSendError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "request", sourceKind, sourceId }),
      });
      setRecord(await readLayoutResponse(response));
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "Не удалось передать макеты.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="layout-workflow layout-workflow--card" aria-label="Макеты">
      <div className="layout-workflow-heading">
        <div>
          <h3>Макеты</h3>
          {readError ? <p role="status">{readError}</p> : !record ? <p role="status">Проверяем макеты…</p> :
            record.layoutCheck.status === "available" ? <p>Подтверждённые макеты · {record.layoutCheck.readyCount}</p> :
              <p role="status">Проверка макетов пока недоступна.</p>}
        </div>
        <div className="layout-workflow-actions">
          {(readError || record?.layoutCheck.status === "unavailable") && (
            <Button type="button" disabled={sending} onClick={() => setReload(value => value + 1)}>Обновить</Button>
          )}
          {Boolean(record?.tasks.length && tasksLink) && (
            <a className="button secondary" href={tasksLink} target="_blank" rel="noreferrer">
              Открыть задачи <ArrowSquareOut size={15} aria-hidden="true" />
            </a>
          )}
          {available && unrequested.length > 0 && (
            <Button type="button" kind="primary" disabled={sending} onClick={() => void send()}>
              {sending ? "Передаём…" : "Передать в отдел дизайна"}
            </Button>
          )}
        </div>
      </div>
      {sendError && <p role="alert">{sendError}</p>}
      {available && <MissingLayouts missing={unrequested} />}
      {available && <DisabledLayouts positions={record?.layoutCheck.disabled} />}
      {record && record.tasks.length > 0 && (
        <details className="layout-workflow-list" open={record.tasks.length <= 4}>
          <summary>Задачи по макетам · {record.tasks.length}</summary>
          <ul>
            {record.tasks.map(task => (
              <li key={task.id}>
                <PositionName position={task} />
                <span className={`layout-workflow-mark is-${task.status}`}>{taskStatus[task.status]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
