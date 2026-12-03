import { useEffect, useId, useState } from "react";
import { countWord } from "./machineWorkloadData";
import { num, periodStart, type Period } from "./model";
import "./box-fbo-supply-overview.css";

type SheetCounts = {
  acrylicFbs: number;
  acrylicFbo: number;
  petFbs: number;
  petFbo: number;
};
type Materials = { acrylic: number; pet: number };
type SupplyArticle = {
  rowId: string;
  article: string;
  material: keyof Materials | null;
  quantity: number;
  completed: boolean;
};
type SupplySheets = {
  id: string;
  name: string;
  market: string;
  plan: Materials | null;
  actual: Materials;
  periodActual: Materials;
  articles: SupplyArticle[];
};
type SupplyReport = { unallocated: Materials; supplies: SupplySheets[] };
type ReportState = {
  key: string;
  entries: SheetCounts[] | null;
  supplyReport: SupplyReport | null;
  failed: boolean;
};

function useReport(from: string, to: string, refreshVersion: number) {
  const key = `${from}:${to}`;
  const [report, setReport] = useState<ReportState | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ view: "fbs-fbo", from, to });
    let timer: number | undefined;
    let pending = false;
    async function read() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      window.clearTimeout(timer);
      try {
        const response = await fetch(`/api/printing?${params}`, {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        });
        if (!response.ok) throw new Error("FBS/FBO report unavailable");
        const value = await response.json();
        if (!Array.isArray(value?.entries))
          throw new Error("FBS/FBO report invalid");
        if (!controller.signal.aborted)
          setReport({ key, entries: value.entries, supplyReport: value.supplyReport ?? null, failed: false });
      } catch {
        if (!controller.signal.aborted)
          setReport((previous) => ({
            key,
            entries: previous?.key === key ? previous.entries : null,
            supplyReport: previous?.key === key ? previous.supplyReport : null,
            failed: true,
          }));
      } finally {
        pending = false;
        if (!controller.signal.aborted)
          timer = window.setTimeout(whenVisible, 15000);
      }
    }
    function whenVisible() {
      if (document.visibilityState === "visible") void read();
    }
    void read();
    document.addEventListener("visibilitychange", whenVisible);
    window.addEventListener("focus", whenVisible);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", whenVisible);
      window.removeEventListener("focus", whenVisible);
    };
  }, [from, to, key, refreshVersion]);
  return report?.key === key ? report : null;
}

const sheetCount = (value: number) =>
  `${num(value)} ${countWord(value, "лист", "листа", "листов")}`;
const printPieces = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 3 });

const materialLabels = { acrylic: "Акрил", pet: "ПЭТ" } as const;
const materials = ["acrylic", "pet"] as const;

function sumSheets(entries: SheetCounts[]) {
  return entries.reduce(
    (total, entry) => {
      total.acrylicFbs += entry.acrylicFbs;
      total.acrylicFbo += entry.acrylicFbo;
      total.petFbs += entry.petFbs;
      total.petFbo += entry.petFbo;
      return total;
    },
    { acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 },
  );
}

export function BoxFbsFboSummary({
  entries,
  failed = false,
}: {
  entries: SheetCounts[] | null;
  failed?: boolean;
}) {
  const title = useId();
  const totals = sumSheets(entries ?? []);
  const fbs = totals.acrylicFbs + totals.petFbs;
  const fbo = totals.acrylicFbo + totals.petFbo;

  return (
    <section className="box-fbs-sheets box-fbs-fbo" aria-labelledby={title}>
      <div className="box-fbs-heading">
        <h3 id={title}>Листы FBS/FBO</h3>
      </div>
      {failed && (
        <p role="status">
          {entries === null
            ? "Не удалось загрузить листы из РИТМ Печати."
            : "Связь с РИТМ Печатью прервалась. Показаны последние полученные данные."}
        </p>
      )}
      {entries === null && !failed && (
        <p role="status">Загружаем листы FBS/FBO…</p>
      )}
      {entries?.length === 0 && <p>За выбранный период записей нет.</p>}
      {!!entries?.length && (
        <>
          <dl className="box-fbs-totals">
            <div>
              <dt>FBS</dt>
              <dd>{sheetCount(fbs)}</dd>
            </div>
            <div>
              <dt>FBO</dt>
              <dd>{sheetCount(fbo)}</dd>
            </div>
          </dl>
          <div className="table-wrap printing-employee-table box-fbs-materials">
            <table aria-label="Листы FBS/FBO по материалам">
              <thead>
                <tr>
                  <th scope="col">Материал</th>
                  <th scope="col">FBS, листы</th>
                  <th scope="col">FBO, листы</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Акрил</th>
                  <td>{num(totals.acrylicFbs)}</td>
                  <td>{num(totals.acrylicFbo)}</td>
                </tr>
                <tr>
                  <th scope="row">ПЭТ</th>
                  <td>{num(totals.petFbs)}</td>
                  <td>{num(totals.petFbo)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="box-fbs-grand-total">Всего {sheetCount(fbs + fbo)}</p>
        </>
      )}
    </section>
  );
}

function SupplyMaterialProgress({ name, material, plan, actual }: {
  name: string;
  material: keyof Materials;
  plan: number | null;
  actual: number;
}) {
  const remaining = plan === null ? null : plan - actual;
  return (
    <div className={`fbo-supply-material fbo-supply-material--${material}`}>
      <div className="fbo-supply-material-heading">
        <strong>{materialLabels[material]}</strong>
        <span>{plan === null ? sheetCount(actual) : `${num(actual)} / ${num(plan)} лист.`}</span>
      </div>
      {plan !== null && plan > 0 && (
        <progress value={Math.min(actual, plan)} max={plan} aria-label={`${name}. ${materialLabels[material]} — израсходовано ${sheetCount(actual)} из ${num(plan)}`} />
      )}
      <span className={remaining !== null && remaining < 0 ? "fbo-supply-overage" : "fbo-supply-remaining"}>
        {remaining === null ? "План не внесён" : remaining < 0 ? `Перерасход ${sheetCount(-remaining)}` : `Осталось ${sheetCount(remaining)}`}
      </span>
    </div>
  );
}

function SupplyArticleDetails({ supply }: { supply: SupplySheets }) {
  const [completedOnly, setCompletedOnly] = useState(false);
  const visible = completedOnly ? supply.articles.filter(article => article.completed) : supply.articles;
  return (
    <details className="fbo-supply-articles">
      <summary>Артикулы</summary>
      <div className="fbo-supply-article-detail">
        <p>Факт FBO за период — акрил {sheetCount(supply.periodActual.acrylic)}, ПЭТ {sheetCount(supply.periodActual.pet)}.</p>
        {supply.articles.length > 0 && (
          <div className="box-view-tabs" role="group" aria-label="Выпуск по артикулам">
            <button type="button" className={!completedOnly ? "is-active" : ""} aria-pressed={!completedOnly}
              onClick={() => setCompletedOnly(false)}>Печатали за период</button>
            <button type="button" className={completedOnly ? "is-active" : ""} aria-pressed={completedOnly}
              onClick={() => setCompletedOnly(true)}>Завершили печать</button>
          </div>
        )}
        {visible.length ? (
          <div className="table-wrap printing-employee-table fbo-supply-article-table">
            <table>
              <thead><tr><th scope="col">Артикул</th><th scope="col">Материал</th><th scope="col">Выпуск, шт.</th><th scope="col">Печать</th></tr></thead>
              <tbody>{visible.map(article => (
                <tr key={article.rowId}>
                  <th scope="row">{article.article}</th>
                  <td>{article.material ? materialLabels[article.material] : "Материал не указан"}</td>
                  <td>{printPieces.format(article.quantity)}</td>
                  <td>{article.completed ? "Завершили" : "Записан выпуск"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p>{completedOnly ? "За период нет подтверждённых завершений печати." : "За период нет записей печати по артикулам."}</p>}
      </div>
    </details>
  );
}

export function BoxFboSupplyOverview({ entries, supplyReport, period, failed = false }: {
  entries: SheetCounts[];
  supplyReport: SupplyReport;
  period: Period;
  failed?: boolean;
}) {
  const title = useId();
  const totals = sumSheets(entries);
  const { supplies, unallocated } = supplyReport;
  return (
    <section className="fbo-supply-overview" aria-labelledby={title}>
      {failed && <p className="fbo-supply-stale" role="status">Показаны последние полученные данные из РИТМ Печати.</p>}
      <div className="fbo-supply-strip">
        <strong>FBO {period === "day" ? "за день" : "за период"}</strong>
        <dl>
          <div><dt>Акрил</dt><dd>{sheetCount(totals.acrylicFbo)}</dd></div>
          <div><dt>ПЭТ</dt><dd>{sheetCount(totals.petFbo)}</dd></div>
          <div><dt>Без распределения</dt><dd>{sheetCount(unallocated.acrylic + unallocated.pet)}</dd></div>
        </dl>
        <details className="fbo-supply-summary">
          <summary>Сводка FBS/FBO</summary>
          <BoxFbsFboSummary entries={entries} />
          <p>Без распределения — акрил {sheetCount(unallocated.acrylic)}, ПЭТ {sheetCount(unallocated.pet)}.</p>
        </details>
      </div>
      <div className="fbo-supply-board">
        <h3 id={title}>План и расход по поставкам</h3>
        <p>Накопительный факт по поставке на конец выбранного периода</p>
        {supplies.length ? (
          <div className="fbo-supply-grid">
            {supplies.map(supply => (
              <article className="fbo-supply-card" key={supply.id}>
                <div className="fbo-supply-card-heading"><h4>{supply.name}</h4><small>Факт / план</small></div>
                {materials.map(material => (
                  <SupplyMaterialProgress key={material} name={supply.name} material={material}
                    plan={supply.plan?.[material] ?? null} actual={supply.actual[material]} />
                ))}
                <div className="fbo-supply-card-footer">
                  <SupplyArticleDetails supply={supply} />
                  <span>Завершили {period === "day" ? "за день" : "за период"} <strong>{num(supply.articles.filter(article => article.completed).length)} арт.</strong></span>
                </div>
              </article>
            ))}
          </div>
        ) : <p>За выбранный период нет планов или записей по поставкам.</p>}
      </div>
    </section>
  );
}

export function BoxFbsFboStats({
  date,
  period,
  refreshVersion,
}: {
  date: string;
  period: Period;
  refreshVersion: number;
}) {
  const report = useReport(periodStart(date, period), date, refreshVersion);
  if (report?.entries && report.supplyReport) {
    return <BoxFboSupplyOverview entries={report.entries} supplyReport={report.supplyReport} period={period} failed={report.failed} />;
  }
  return (
    <BoxFbsFboSummary
      entries={report?.entries ?? null}
      failed={report?.failed}
    />
  );
}
