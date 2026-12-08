export type PrintingCatalogSyncStatus = "applied" | "pending" | "incomplete";

export type PrintingCatalogJob = {
  kind: "supply" | "stock";
  supplyId: string;
  rowId: string;
  title: string;
  article?: string;
  department: "box" | "roll";
  outcome: "updated" | "started" | "blocked";
  reason?: string;
};

export type PrintingCatalogReport = {
  jobs: PrintingCatalogJob[];
  updated: number;
  started: number;
  blocked: number;
  complete?: boolean;
};

export type PrintingCatalogSyncResult = {
  status: PrintingCatalogSyncStatus;
  report?: PrintingCatalogReport;
};

type Geometry = { size?: string; sheetsPerUnit?: string };

export function catalogSizeInCentimeters(value?: string) {
  const size = /^(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)(?:\s*см)?$/iu.exec(value?.trim() ?? "");
  if (!size) return null;
  const width = Number(size[1].replace(",", "."));
  const height = Number(size[2].replace(",", "."));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return `${width} × ${height}`;
}

export function catalogSheetCount(value?: string) {
  const count = Number(value?.trim().replace(",", "."));
  return Number.isFinite(count) && count > 0 ? count : null;
}

export type PrintingCatalogDifference = { field: "size" | "sheetsPerUnit"; before: string | null; after: string | null };

export function printingCatalogDifferences(before: Geometry | null, after: Geometry): PrintingCatalogDifference[] {
  const result: PrintingCatalogDifference[] = [];
  const previousSize = catalogSizeInCentimeters(before?.size), nextSize = catalogSizeInCentimeters(after.size);
  if (previousSize !== nextSize) result.push({ field: "size", before: previousSize, after: nextSize });
  const previousSheets = catalogSheetCount(before?.sheetsPerUnit), nextSheets = catalogSheetCount(after.sheetsPerUnit);
  if (previousSheets !== nextSheets) result.push({
    field: "sheetsPerUnit", before: previousSheets?.toString() ?? null, after: nextSheets?.toString() ?? null,
  });
  return result;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= length && !/[\u0000-\u001f\u007f]/u.test(value);

function isJob(value: unknown): value is PrintingCatalogJob {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<PrintingCatalogJob>;
  return (row.kind === "supply" || row.kind === "stock") && (row.department === "box" || row.department === "roll") &&
    (row.outcome === "updated" || row.outcome === "started" || row.outcome === "blocked") &&
    isText(row.supplyId, 240) && isText(row.rowId, 240) && isText(row.title, 300) &&
    (row.article === undefined || isText(row.article, 120)) &&
    (row.reason === undefined || isText(row.reason, 300));
}

export function readPrintingCatalogReport(value: unknown): PrintingCatalogReport | undefined {
  if (!value || typeof value !== "object") return;
  const {jobs, updated, started, blocked, complete} = value as Partial<PrintingCatalogReport>;
  if (!Array.isArray(jobs) || jobs.length > 100 || !jobs.every(isJob) ||
      !isCount(updated) || !isCount(started) || !isCount(blocked) ||
      complete !== undefined && typeof complete !== "boolean") return;
  const counts = {updated: 0, started: 0, blocked: 0};
  for (const job of jobs) counts[job.outcome]++;
  if (counts.updated > updated || counts.started > started || counts.blocked > blocked) return;
  return {
    jobs: jobs.map(({kind, supplyId, rowId, title, department, outcome, article, reason}) => ({
      kind, supplyId, rowId, title, department, outcome, ...(article && {article}), ...(reason && {reason}),
    })),
    updated, started, blocked, ...(complete === false && {complete: false}),
  };
}
