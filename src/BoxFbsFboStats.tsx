import { useEffect, useId, useState } from "react";
import { countWord } from "./machineWorkloadData";
import { num, periodStart, type Period } from "./model";

type SheetCounts = {
  acrylicFbs: number;
  acrylicFbo: number;
  petFbs: number;
  petFbo: number;
};
type ReportState = {
  key: string;
  entries: SheetCounts[] | null;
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
          setReport({ key, entries: value.entries, failed: false });
      } catch {
        if (!controller.signal.aborted)
          setReport((previous) => ({
            key,
            entries: previous?.key === key ? previous.entries : null,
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

export function BoxFbsFboSummary({
  entries,
  failed = false,
}: {
  entries: SheetCounts[] | null;
  failed?: boolean;
}) {
  const title = useId();
  const totals = (entries ?? []).reduce(
    (total, entry) => {
      total.acrylicFbs += entry.acrylicFbs;
      total.acrylicFbo += entry.acrylicFbo;
      total.petFbs += entry.petFbs;
      total.petFbo += entry.petFbo;
      return total;
    },
    { acrylicFbs: 0, acrylicFbo: 0, petFbs: 0, petFbo: 0 },
  );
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
  return (
    <BoxFbsFboSummary
      entries={report?.entries ?? null}
      failed={report?.failed}
    />
  );
}
