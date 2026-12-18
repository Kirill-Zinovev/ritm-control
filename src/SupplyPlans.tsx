import { useEffect, useState } from "react";
import { Pencil } from "lucide-react";
import { supplyLineArea, type SupplyAreaLine, type SupplyPlanArea } from "../shared/supplyPlanArea.js";
import type { Deadlines } from "../shared/productionPlanning.js";
import type { CatalogRoute } from "./MissingCatalogRoute";
import type { RoundingDirection, RoutingLine } from "./SupplyRoutingReview";
import type { SupplyImportLine } from "./supplySpreadsheet";
import { num } from "./model";
import { supplyMarketplace } from "./liveSupplyMarketplace";
import { Button, Empty } from "./ui";
import "./supplyPlans.css";

export type SupplyPlan = {
  id: string;
  name: string;
  priority: "normal" | "urgent";
  revision: number;
  rows: number;
  quantity: number;
  skipped: number;
  area: SupplyPlanArea;
};
export type SupplyPlanDetail = SupplyPlan & {
  lines: (SupplyAreaLine & Pick<RoutingLine, "article" | "machine" | "store" | "issue" | "rounding"> &
    { name?: string; areaIssue?: string | null })[];
  input: {
    lines: SupplyImportLine[];
    planning?: Deadlines;
    manualRoutes?: CatalogRoute[];
    rounding: Record<"roll" | "xerox", [string, RoundingDirection][]>;
  };
};

const areaNames = { total: "Всего по поставке", roll: "Рулонная печать", box: "Бокс" } as const;
const squareMeters = (area: number) => num(area, 2) + " м²";

export function SupplyAreaCards({ area }: { area: SupplyPlanArea }) {
  return (
    <dl className="supply-plan-areas" aria-label="Плановая площадь">
      {(["total", "roll", "box"] as const).map(key => {
        const { area: value, missing } = area[key];
        return (
          <div key={key} className={key === "total" ? "supply-plan-area-total" : undefined}>
            <dt>{areaNames[key]}</dt>
            <dd>{value !== null ? squareMeters(value) : key !== "total" && !missing ? squareMeters(0) : "—"}</dd>
            {missing > 0 && <small>Без расчёта · {num(missing)} поз.</small>}
          </div>
        );
      })}
    </dl>
  );
}

export function SupplyPlans({ plans, ready, unavailableReason, selectedId, busy, onSelect, onEdit, onLaunch, loadPlan }: {
  plans: SupplyPlan[];
  ready: boolean;
  unavailableReason?: string | null;
  selectedId: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onEdit: (plan: SupplyPlanDetail) => void;
  onLaunch: (plan: SupplyPlanDetail) => Promise<void>;
  loadPlan: (id: string, signal: AbortSignal) => Promise<SupplyPlanDetail>;
}) {
  const [detail, setDetail] = useState<SupplyPlanDetail>();
  const [readError, setReadError] = useState("");
  const [launchError, setLaunchError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const plan = plans.find(item => item.id === selectedId) ?? plans[0];
  const planId = plan?.id;
  const revision = plan?.revision;
  useEffect(() => {
    setReadError("");
    setLaunchError("");
    if (!planId) return;
    const request = new AbortController();
    loadPlan(planId, request.signal).then(value => {
      if (!request.signal.aborted) setDetail(value);
    }).catch(error => {
      if (!request.signal.aborted) setReadError(error instanceof Error ? error.message : "Не удалось открыть состав поставки.");
    });
    return () => request.abort();
  }, [planId, revision, attempt, loadPlan]);
  const current = detail?.id === planId && detail?.revision === revision ? detail : undefined;
  if (!plan) return (
    <section className="panel">
      <Empty title={ready ? "В плане пока нет поставок" : unavailableReason ? "План недоступен" : "Загружаем план"}>
        {ready ? "Новые поставки появятся здесь после сохранения." : unavailableReason}
      </Empty>
    </section>
  );
  return (
    <div className="live-supplies-layout supply-plan-layout">
      <nav className="panel live-supply-list" aria-label="Поставки в плане">
        <div className="live-supply-list-heading"><strong>В плане</strong><span>{num(plans.length)}</span></div>
        <div className="live-supply-list-items">
          {plans.map(item => {
            const market = supplyMarketplace(item.name);
            return (
              <button type="button" key={item.id} aria-current={item.id === plan.id ? "true" : undefined}
                className={`live-supply-list-item supply-plan-select${item.id === plan.id ? " selected" : ""}`}
                onClick={() => onSelect(item.id)}>
                <span className={`live-supply-market ${market === "WB" ? "wb" : market === "Ozon" ? "ozon" : "unknown"}`}>
                  {market || "—"}
                </span>
                <span>
                  <strong>{item.name}</strong>
                  <small>{num(item.rows)} поз. · {num(item.quantity)} шт.</small>
                  <small>
                    {item.area.total.area !== null ? squareMeters(item.area.total.area) : "Площадь не рассчитана"}
                    {item.area.total.missing > 0 && ` · ${num(item.area.total.missing)} поз. без площади`}
                  </small>
                </span>
              </button>
            );
          })}
        </div>
      </nav>
      <section className="panel supply-plan-body" aria-label="План поставки">
        <header className="supply-plan-header">
          <div>
            <h3>{plan.name}</h3>
            <p>{num(plan.rows)} поз. · {num(plan.quantity)} шт.</p>
          </div>
          <div className="supply-plan-actions">
            <Button disabled={busy || !current} onClick={() => current && onEdit(current)}>
              <Pencil size={16} aria-hidden="true" /> Изменить состав
            </Button>
            <Button kind="primary" disabled={busy || !current} onClick={() => {
              if (!current) return;
              setLaunchError("");
              void onLaunch(current).catch(error =>
                setLaunchError(error instanceof Error ? error.message : "Не удалось запустить поставку."));
            }}>
              Запустить в производство
            </Button>
          </div>
        </header>
        <SupplyAreaCards area={plan.area} />
        {plan.skipped > 0 && <p className="supply-review-guide">Без задания · {num(plan.skipped)} поз. Проверьте строки состава перед запуском.</p>}
        {launchError && <p role="alert" className="supply-operation-error">{launchError}</p>}
        <div className="supply-plan-composition">
          <h4>Состав поставки</h4>
          {plan.area.total.missing > 0 && <span>Без расчёта площади · {num(plan.area.total.missing)} поз.</span>}
        </div>
        {readError ? <div role="alert" className="supply-operation-error">
          {readError} <Button onClick={() => setAttempt(value => value + 1)}>Повторить</Button>
        </div> : !current ? <p role="status">Загружаем состав…</p> : (
          <div className="supply-plan-table">
            <table>
              <thead><tr><th>Артикул</th><th>Участок / станок</th><th>План, шт.</th><th>Площадь, м²</th></tr></thead>
              <tbody>
                {current.lines.map((line, index) => {
                  const area = supplyLineArea(line);
                  return (
                    <tr key={line.article + ":" + index}>
                      <td><strong>{line.article}</strong>{line.name && <small>{line.name}</small>}</td>
                      <td>{line.department ? areaNames[line.department] : "Без задания"}
                        {(line.department ? line.machine : line.issue) && <small>{line.department ? line.machine : line.issue}</small>}</td>
                      <td>{num(line.quantity)}</td>
                      <td>{area === null ? line.areaIssue ?? "—" : num(area, 2)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
