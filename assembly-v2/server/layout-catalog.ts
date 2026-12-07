import { catalogKey, type CatalogEntry, type CatalogMultiplicities } from "../shared/catalog";

export interface LayoutCatalogFetcher {
  fetch(request: Request): Promise<Response>;
}

type Card = Pick<CatalogEntry, "sku" | "printExtension"> & CatalogMultiplicities;
type LayoutKey = { article: string; extension: string };
type LayoutRow = LayoutKey & { rollMultiple?: unknown; xeroxMultiple?: unknown };

const endpoint = "https://ritm-layout.internal/catalog";
const batchSize = 500;
const pairKey = ({ article, extension }: LayoutKey) => JSON.stringify([article, extension]);

function identity(article: string, extension: string): LayoutKey {
  return { article: catalogKey(article), extension: catalogKey(extension) };
}

function confirmed(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 10_000_000
    ? String(value)
    : undefined;
}

async function lookup(fetcher: LayoutCatalogFetcher, rows: LayoutKey[]) {
  const result = new Map<string, Partial<CatalogMultiplicities>>();
  try {
    const response = await fetcher.fetch(new Request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rows }),
      redirect: "manual",
      signal: AbortSignal.timeout(2500),
    }));
    if (!response.ok) return result;
    const data = await response.json() as { ok?: boolean; rows?: LayoutRow[] } | null;
    if (data?.ok !== true || !Array.isArray(data.rows)) return result;
    const requested = new Set(rows.map(pairKey));
    const seen = new Set<string>();
    for (const row of data.rows) {
      if (typeof row?.article !== "string" || typeof row.extension !== "string") continue;
      const key = pairKey(identity(row.article, row.extension));
      if (!requested.has(key)) continue;
      if (seen.has(key)) {
        result.delete(key);
        continue;
      }
      seen.add(key);
      const rollMultiplicity = confirmed(row.rollMultiple);
      const xeroxMultiplicity = confirmed(row.xeroxMultiple);
      if (rollMultiplicity || xeroxMultiplicity) result.set(key, {
        ...(rollMultiplicity && { rollMultiplicity }),
        ...(xeroxMultiplicity && { xeroxMultiplicity }),
      });
    }
  } catch {
    // A disconnected layout service must leave the existing catalog readable.
  }
  return result;
}

export async function withLayoutMultiplicities<T extends Card>(
  entries: T[], fetcher: LayoutCatalogFetcher | undefined, keepStoredValues = false,
): Promise<(T & { storedLayoutMultiplicities?: Partial<CatalogMultiplicities> })[]> {
  if (!fetcher || !entries.length) return entries;
  const keys = entries.map(({ sku, printExtension }) => identity(sku, printExtension ?? ""));
  const distinct = [...new Map(keys.filter(key => key.article).map(key => [pairKey(key), key])).values()];
  const requests = [];
  for (let offset = 0; offset < distinct.length; offset += batchSize) {
    requests.push(lookup(fetcher, distinct.slice(offset, offset + batchSize)));
  }
  const values = new Map((await Promise.all(requests)).flatMap(batch => [...batch]));
  return entries.map((entry, index) => {
    const confirmedValues = values.get(pairKey(keys[index]));
    if (!confirmedValues) return entry;
    const storedLayoutMultiplicities: Partial<CatalogMultiplicities> = {};
    for (const field of ["rollMultiplicity", "xeroxMultiplicity"] as const) {
      if (confirmedValues[field] && confirmedValues[field] !== entry[field]) {
        storedLayoutMultiplicities[field] = entry[field];
      }
    }
    return {
      ...entry,
      ...confirmedValues,
      ...(keepStoredValues && Object.keys(storedLayoutMultiplicities).length > 0 && { storedLayoutMultiplicities }),
    };
  });
}
