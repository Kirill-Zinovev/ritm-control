import type { BoxSheetExcelEntry } from "./boxSheetExcel";

export type BoxSheetDateRange = { from: string; to: string };

const dayMs = 86_400_000;
const reportDays = 31;
const unavailable = "Не удалось получить листы FBS/FBO. Повторите выгрузку.";

function dateTime(day: string) {
  const date = new Date(`${day}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(+date) &&
    date.toISOString().slice(0, 10) === day ? +date : NaN;
}

export async function readBoxSheetExport(
  { from, to }: BoxSheetDateRange,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<BoxSheetExcelEntry[]> {
  const start = dateTime(from);
  const end = dateTime(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
    throw new Error("Выберите корректный период для выгрузки.");

  const entries: BoxSheetExcelEntry[] = [];
  for (let cursor = start; cursor <= end; cursor += reportDays * dayMs) {
    signal.throwIfAborted();
    const params = new URLSearchParams({
      view: "fbs-fbo",
      export: "1",
      from: new Date(cursor).toISOString().slice(0, 10),
      to: new Date(Math.min(end, cursor + (reportDays - 1) * dayMs)).toISOString().slice(0, 10),
    });
    const response = await fetcher(`/api/printing?${params}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (response.status === 401 || response.status === 403)
      throw new Error("Войдите в РИТМ, чтобы скачать отчёт.");
    if (!response.ok) throw new Error(unavailable);
    const data = await response.json();
    if (!Array.isArray(data?.entries)) throw new Error(unavailable);
    for (const entry of data.entries) entries.push(entry);
  }
  return entries;
}
