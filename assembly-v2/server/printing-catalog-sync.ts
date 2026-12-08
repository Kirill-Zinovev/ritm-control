import type { ManagedProduct } from "../shared/catalog-editor";
import { printingCatalogDifferences, readPrintingCatalogReport, type PrintingCatalogSyncResult } from "../shared/printing-catalog-report";

const endpoint = "https://ritm-print-catalog.internal/sync";

export type PrintingCatalogChange = Pick<ManagedProduct,
  "market" | "store" | "size" | "sheetsPerUnit" | "machine" | "printExtension"
> & { article: string; editRevision: number };

export type PrintingCatalogSyncFetcher = { fetch(request: Request): Promise<Response> };

export function printingCatalogChange(before: ManagedProduct | null, after: ManagedProduct):
  PrintingCatalogChange | undefined {
  if (!after.editRevision || !printingCatalogDifferences(before, after).length) return;
  const { market, store, size, sheetsPerUnit, machine, printExtension, sku, editRevision } = after;
  return { market, store, article: sku, size, sheetsPerUnit, machine, printExtension, editRevision };
}

export async function syncPrintingCatalog(fetcher: PrintingCatalogSyncFetcher, change: PrintingCatalogChange):
  Promise<PrintingCatalogSyncResult> {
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
        const result = await response.json() as { ok?: boolean; status?: string; report?: unknown } | null;
        if (result?.ok !== true) return { status: "pending" };
        if (result.status === "incomplete") return { status: "incomplete" };
        if (result.status === "superseded") return { status: "applied" };
        const report = result.status === "applied" ? readPrintingCatalogReport(result.report) : undefined;
        return { status: result.status === "applied" ? "applied" : "pending", ...(report && { report }) };
      }
      await response.body?.cancel();
      if (![409, 429, 500, 502, 503, 504].includes(response.status)) return { status: "pending" };
    } catch {
      if (signal.aborted) return { status: "pending" };
    }
  }
  return { status: "pending" };
}
