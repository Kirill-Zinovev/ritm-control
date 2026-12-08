import type { ManagedProduct } from "../shared/catalog-editor";

const endpoint = "https://ritm-print-catalog.internal/sync";

export type PrintingCatalogChange = Pick<ManagedProduct,
  "market" | "store" | "size" | "sheetsPerUnit" | "machine" | "printExtension"
> & { article: string; editRevision: number };

export type PrintingCatalogSyncStatus = "applied" | "pending" | "incomplete";
export type PrintingCatalogSyncFetcher = { fetch(request: Request): Promise<Response> };

function sizeInCentimeters(value?: string) {
  const size = /^(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)(?:\s*см)?$/iu.exec(value?.trim() ?? "");
  if (!size) return null;
  const width = Number(size[1].replace(",", "."));
  const height = Number(size[2].replace(",", "."));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return `${width}×${height}`;
}

function sheets(value?: string) {
  const count = Number(value?.trim().replace(",", "."));
  return Number.isFinite(count) && count > 0 ? count : null;
}

export function printingCatalogChange(before: ManagedProduct | null, after: ManagedProduct):
  PrintingCatalogChange | undefined {
  if (!after.editRevision ||
      sizeInCentimeters(before?.size) === sizeInCentimeters(after.size) &&
      sheets(before?.sheetsPerUnit) === sheets(after.sheetsPerUnit)) return;
  const { market, store, size, sheetsPerUnit, machine, printExtension, sku, editRevision } = after;
  return { market, store, article: sku, size, sheetsPerUnit, machine, printExtension, editRevision };
}

export async function syncPrintingCatalog(fetcher: PrintingCatalogSyncFetcher, change: PrintingCatalogChange):
  Promise<PrintingCatalogSyncStatus> {
  const signal = AbortSignal.timeout(3_000);
  const body = JSON.stringify(change);
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      const response = await fetcher.fetch(new Request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "manual",
        signal,
      }));
      if (response.ok) {
        const result = await response.json() as { ok?: boolean; status?: string } | null;
        if (result?.ok !== true) return "pending";
        if (result.status === "incomplete") return "incomplete";
        return result.status === "applied" || result.status === "superseded" ? "applied" : "pending";
      }
      await response.body?.cancel();
      if (![409, 429, 500, 502, 503, 504].includes(response.status)) return "pending";
    } catch {
      if (signal.aborted) return "pending";
    }
  }
  return "pending";
}
