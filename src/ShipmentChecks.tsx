import { useEffect, useRef, useState } from "react";
import type { LiveOrder } from "./livePrinting";

type Fact = {
  supplyId: string;
  rowId: string;
  article: string;
  plan: number;
  department: "roll" | "box";
  printOk: boolean;
  assemblyOk: boolean;
};
type Report = { rows: Fact[]; at: number; assemblySync: string };
const key = (supply: string, row: string) => JSON.stringify([supply, row]);

export function ShipmentChecks({
  orders,
  missing,
}: {
  orders: LiveOrder[];
  missing: number;
}) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function check() {
    const ctrl = new AbortController();
    controller.current = ctrl;
    setBusy(true);
    setError("");
    setReport(undefined);
    try {
      const response = await fetch("/api/production/control", {
        cache: "no-store",
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(60000)]),
      });
      if (!response.ok) throw Error();
      const result: Report = await response.json();
      if (!Array.isArray(result.rows) || !Number.isFinite(result.at))
        throw Error();
      if (!ctrl.signal.aborted) setReport(result);
    } catch {
      if (!ctrl.signal.aborted)
        setError(
          "Не удалось получить подтверждения участков. Повторите проверку.",
        );
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  }
  const facts = new Map<string, Fact | null>();
  for (const row of report?.rows || []) {
    const id = key(row.supplyId, row.rowId);
    facts.set(id, facts.has(id) ? null : row);
  }
  const rows = report
    ? orders.map((o) => {
        const dept = o.sourceId === "box-printing" ? "box" : "roll";
        const fact = facts.get(
          key(
            o.printingSupplyId || o.spreadsheetId + ":" + o.sheetId,
            o.printingPositionId || o.uid + ":" + o.row,
          ),
        );
        const valid =
          fact &&
          fact.article === o.article &&
          fact.plan === o.quantity &&
          fact.department === dept;
        return {
          dept,
          article: o.article,
          printing: valid && fact.printOk,
          assembly: valid && fact.assemblyOk,
        };
      })
    : [];
  const issues = rows.filter((r) => !r.printing || !r.assembly);
  return (
    <>
      <button disabled={busy} onClick={check}>
        {busy ? "Сверяем…" : "Проверить синхронизацию"}
      </button>
      {error && <span role="alert">{error}</span>}
      {report && (
        <div className="sb-check-result" role="status">
          <b>
            Подтверждено позиций ·{" "}
            {new Date(report.at).toLocaleTimeString("ru-RU", {
              timeZone: "Europe/Moscow",
            })}{" "}
            МСК
          </b>
          {(["roll", "box", "assembly"] as const).map((dept) => {
            const group = rows.filter(
              (r) => dept === "assembly" || r.dept === dept,
            );
            const total = group.length + (dept === "roll" ? 0 : missing);
            const ok = group.filter((r) =>
              dept === "assembly" ? r.assembly : r.printing,
            ).length;
            return total > 0 ? (
              <span key={dept} data-warning={ok !== total}>
                {{ roll: "Рулон", box: "Бокс", assembly: "Сборка" }[dept]} ·{" "}
                {ok} из {total}
              </span>
            ) : null;
          })}
          {missing > 0 && <span>Нет строк Бокса в составе · {missing}</span>}
          {report.assemblySync !== "synced" && (
            <span>Общая синхронизация Сборки пока не подтверждена</span>
          )}
          {!!issues.length && (
            <details>
              <summary>Без подтверждения · {issues.length}</summary>
              {issues.map((row, i) => (
                <div key={i}>
                  {row.article} ·{" "}
                  {[
                    !row.printing && (row.dept === "roll" ? "Рулон" : "Бокс"),
                    !row.assembly && "Сборка",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </div>
              ))}
            </details>
          )}
        </div>
      )}
    </>
  );
}
