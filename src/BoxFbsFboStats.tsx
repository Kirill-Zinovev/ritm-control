import { useEffect, useId, useRef, useState } from "react";
import { CaretDown, CaretRight } from "./icons";
import { countWord } from "./machineWorkloadData";
import { num, periodStart, type Period } from "./model";
import { areaForSheets } from "./boxSheetArea";
import { BoxSheetExcelDownload } from "./BoxSheetExcelDownload";
import type { BoxSheetDateRange } from "./boxSheetExportData";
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

const reportRefreshMs = 15_000;

export function useBoxFbsFboReport(enabled: boolean, active: boolean, date: string, period: Period, refreshVersion: number) {
  const from = periodStart(date, period);
  const to = date;
  const key = `${from}:${to}`;
  const cache = useRef(new Map<string, { report: ReportState; receivedAt: number; refreshVersion: number }>());
  const [, setRevision] = useState(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const refresh = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ view: "fbs-fbo", from, to });
    let timer: number | undefined;
    let pending = false;
    function remember(report: ReportState) {
      cache.current.delete(key);
      cache.current.set(key, { report, receivedAt: Date.now(), refreshVersion });
      if (cache.current.size > 12) cache.current.delete(cache.current.keys().next().value!);
      setRevision(value => value + 1);
    }
    async function read() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      window.clearTimeout(timer);
      try {
        const response = await fetch(`/api/printing?${params}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error("FBS/FBO report unavailable");
        const value = await response.json();
        if (!Array.isArray(value?.entries))
          throw new Error("FBS/FBO report invalid");
        if (!controller.signal.aborted)
          remember({ key, entries: value.entries, supplyReport: value.supplyReport ?? null, failed: false });
      } catch {
        if (!controller.signal.aborted) {
          const previous = cache.current.get(key)?.report;
          remember({ key, entries: previous?.entries ?? null, supplyReport: previous?.supplyReport ?? null, failed: true });
        }
      } finally {
        pending = false;
        if (!controller.signal.aborted && activeRef.current)
          timer = window.setTimeout(whenVisible, reportRefreshMs);
      }
    }
    function whenVisible() {
      if (pending || controller.signal.aborted || document.visibilityState !== "visible") return;
      const saved = cache.current.get(key);
      const remaining = saved && !saved.report.failed && saved.refreshVersion === refreshVersion
        ? reportRefreshMs - (Date.now() - saved.receivedAt) : 0;
      window.clearTimeout(timer);
      if (!activeRef.current && saved) return;
      if (remaining > 0) timer = window.setTimeout(whenVisible, remaining);
      else void read();
    }
    refresh.current = whenVisible;
    whenVisible();
    document.addEventListener("visibilitychange", whenVisible);
    window.addEventListener("focus", whenVisible);
    return () => {
      controller.abort();
      refresh.current = null;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", whenVisible);
      window.removeEventListener("focus", whenVisible);
    };
  }, [enabled, from, to, key, refreshVersion]);
  useEffect(() => refresh.current?.(), [active]);
  return active ? cache.current.get(key)?.report ?? null : null;
}
const sheetCount = (value: number) =>
  `${num(value)} ${countWord(value, "лист", "листа", "листов")}`;
const printPieces = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 3 });

const materialLabels = { acrylic: "Акрил", pet: "ПЭТ" } as const;
const materials = ["acrylic", "pet"] as const;
const sheetArea = (sheets: number, material: keyof Materials) =>
  `${num(areaForSheets(sheets, material), 2)} м²`;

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
  exportRange,
}: {
  entries: SheetCounts[] | null;
  failed?: boolean;
  exportRange?: BoxSheetDateRange;
}) {
  const title = useId();
  const totals = sumSheets(entries ?? []);
  const fbs = totals.acrylicFbs + totals.petFbs;
  const fbo = totals.acrylicFbo + totals.petFbo;
  const totalArea = areaForSheets(totals.acrylicFbs + totals.acrylicFbo, "acrylic") +
    areaForSheets(totals.petFbs + totals.petFbo, "pet");

  return (
    <section className="box-fbs-sheets box-fbs-fbo" aria-labelledby={title}>
      <div className="box-fbs-heading">
        <h3 id={title}>Листы FBS/FBO</h3>
        {exportRange && <BoxSheetExcelDownload key={`${exportRange.from}:${exportRange.to}`} initialRange={exportRange} />}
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
            <div className="box-fbs-total-area">
              <dt>Общая площадь</dt>
              <dd>{num(totalArea, 2)} м²</dd>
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
                  <td>{num(totals.acrylicFbs)}<small className="box-material-area">{sheetArea(totals.acrylicFbs, "acrylic")}</small></td>
                  <td>{num(totals.acrylicFbo)}<small className="box-material-area">{sheetArea(totals.acrylicFbo, "acrylic")}</small></td>
                </tr>
                <tr>
                  <th scope="row">ПЭТ</th>
                  <td>{num(totals.petFbs)}<small className="box-material-area">{sheetArea(totals.petFbs, "pet")}</small></td>
                  <td>{num(totals.petFbo)}<small className="box-material-area">{sheetArea(totals.petFbo, "pet")}</small></td>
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
        <span>{plan === null ? sheetCount(actual) : `${num(actual)} / ${num(plan)} лист.`} · {sheetArea(actual, material)}</span>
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
    <div className="fbo-supply-article-detail">
      <h4>Артикулы</h4>
      <p>Факт FBO за период — акрил {sheetCount(supply.periodActual.acrylic)} ({sheetArea(supply.periodActual.acrylic, "acrylic")}),
        ПЭТ {sheetCount(supply.periodActual.pet)} ({sheetArea(supply.periodActual.pet, "pet")}).</p>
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
  );
}

function SupplyRow({ supply }: { supply: SupplySheets }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const datedName = /^(.*?)\s+\((\d{2}\.\d{2}\.(?:\d{4}|\d{2}))\)$/u.exec(supply.name);
  const completed = supply.articles.filter(article => article.completed).length;

  return (
    <>
      <tr className="fbo-supply-row">
        <th scope="row">
          <button type="button" className="fbo-supply-toggle" onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded} aria-controls={detailsId}>
            <CaretRight size={17} aria-hidden />
            <span><strong>{datedName?.[1] ?? supply.name}</strong>{datedName && <small>{datedName[2]}</small>}</span>
          </button>
        </th>
        {materials.map(material => {
          const plan = supply.plan?.[material];
          return <td key={material} className="fbo-supply-number">
            <span>{num(supply.actual[material])}</span> / {plan == null
              ? <><span aria-hidden="true">—</span><span className="sr-only">план не внесён</span></> : num(plan)}
            <small className="box-material-area">{sheetArea(supply.actual[material], material)}</small>
          </td>;
        })}
        <td className="fbo-supply-number fbo-supply-completed"><strong>{num(completed)}</strong> арт.</td>
      </tr>
      <tr id={detailsId} className="fbo-supply-detail-row" hidden={!expanded}>
        <td colSpan={4}>
          <div className="fbo-supply-detail-materials">
            {materials.map(material => (
              <SupplyMaterialProgress key={material} name={supply.name} material={material}
                plan={supply.plan?.[material] ?? null} actual={supply.actual[material]} />
            ))}
          </div>
          <SupplyArticleDetails supply={supply} />
        </td>
      </tr>
    </>
  );
}

export function BoxFboSupplyOverview({ entries, supplyReport, period, failed = false, exportRange }: {
  entries: SheetCounts[];
  supplyReport: SupplyReport;
  period: Period;
  failed?: boolean;
  exportRange?: BoxSheetDateRange;
}) {
  const title = useId();
  const summaryId = useId();
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const totals = sumSheets(entries);
  const { supplies, unallocated } = supplyReport;
  return (
    <section className="fbo-supply-overview" aria-labelledby={title}>
      {failed && <p className="fbo-supply-stale" role="status">Показаны последние полученные данные из РИТМ Печати.</p>}
      <div className="fbo-supply-strip">
        <strong>FBO {period === "day" ? "за день" : "за период"}</strong>
        <dl>
          <div><dt>Акрил</dt><dd>{sheetCount(totals.acrylicFbo)}<small className="box-material-area">{sheetArea(totals.acrylicFbo, "acrylic")}</small></dd></div>
          <div><dt>ПЭТ</dt><dd>{sheetCount(totals.petFbo)}<small className="box-material-area">{sheetArea(totals.petFbo, "pet")}</small></dd></div>
          <div><dt>Без распределения</dt><dd>{sheetCount(unallocated.acrylic + unallocated.pet)}</dd></div>
        </dl>
        <button type="button" className="fbo-supply-summary" aria-expanded={summaryExpanded} aria-controls={summaryId}
          onClick={() => setSummaryExpanded(!summaryExpanded)}>
          <CaretDown size={17} aria-hidden /> Сводка FBS/FBO
        </button>
        <div id={summaryId} className="fbo-supply-summary-content" hidden={!summaryExpanded}>
          <BoxFbsFboSummary entries={entries} exportRange={exportRange} />
          <p>Без распределения — акрил {sheetCount(unallocated.acrylic)}, ПЭТ {sheetCount(unallocated.pet)}.</p>
        </div>
      </div>
      <div className="fbo-supply-board">
        <header className="fbo-supply-board-heading">
          <h3 id={title}>План и расход по поставкам</h3>
          <p>Факт / план в листах · Факт в м²</p>
        </header>
        {supplies.length ? (
          <table className="fbo-supply-table" aria-labelledby={title}>
            <caption className="sr-only">Накопительный расход по поставкам на конец выбранного периода</caption>
            <thead>
              <tr>
                <th scope="col">Поставка</th>
                <th scope="col">Акрил</th>
                <th scope="col">ПЭТ</th>
                <th scope="col">Завершено {period === "day" ? "за день" : "за период"}</th>
              </tr>
            </thead>
            <tbody>{supplies.map(supply => <SupplyRow key={supply.id} supply={supply} />)}</tbody>
          </table>
        ) : <p>За выбранный период нет планов или записей по поставкам.</p>}
      </div>
    </section>
  );
}

export function BoxFbsFboStats({
  date,
  period,
  report,
}: {
  date: string;
  period: Period;
  report: ReportState | null;
}) {
  const from = periodStart(date, period);
  const exportRange = { from, to: date };
  if (report?.entries && report.supplyReport) {
    return <BoxFboSupplyOverview entries={report.entries} supplyReport={report.supplyReport} period={period}
      failed={report.failed} exportRange={exportRange} />;
  }
  return (
    <BoxFbsFboSummary
      entries={report?.entries ?? null}
      failed={report?.failed}
      exportRange={exportRange}
    />
  );
}
