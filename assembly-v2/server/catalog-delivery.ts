import type { SqlStore } from "./database";
import { currentProduct } from "./catalog-route-review";
import { positionRetiredFromPlanSql } from "./position-search";
import type { CatalogEntry } from "../shared/catalog";
import {
  searchReturnCatalog,
  positionWorkCatalogSql,
  positionCatalogJoin,
  catalogForPositionScope,
  catalogCartonCapacity,
} from "./catalog-store";
import { json } from "./api";
import {
  syncPrintingCatalog,
  type PrintingCatalogSyncFetcher,
} from "./printing-catalog-sync";

type Check = { section: string; title: string; reason: string };
export async function catalogDeliveryApi(
  request: Request,
  store: SqlStore,
  fetcher?: PrintingCatalogSyncFetcher,
) {
  if (request.method !== "POST") return json({ error: "Требуется POST." }, 405);
  const input = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (
    !input ||
    typeof input.id !== "string" ||
    input.id.length > 1500 ||
    !Number.isSafeInteger(input.revision) ||
    typeof input.importId !== "string" ||
    typeof input.retry !== "boolean"
  )
    return json({ error: "Проверьте карточку." }, 400);
  const revision = Number(input.revision);
  try {
    const card = await currentProduct(store, input.id, revision);
    if (card.importId !== input.importId) throw Error();
    const change = {
      market: card.market,
      store: card.store,
      article: card.sku,
      editRevision: revision,
      machine: card.machine || "",
      printExtension: card.printExtension || "",
      size: card.size || "",
      sheetsPerUnit: String(card.sheetsPerUnit || ""),
    };
    const checks: Check[] = [];
    const retry =
      input.retry && fetcher && revision > 0
        ? await syncPrintingCatalog(fetcher, change)
        : undefined;
    const remote = async () => {
      if (!fetcher) return;
      const response = await fetcher.fetch(
        new Request("https://ritm-print-catalog.internal/sync", {
          method: "POST",
          body: JSON.stringify({ verifyCard: change }),
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(10000),
          redirect: "manual",
        }),
      );
      if (!response.ok) return;
      const result = (await response.json()) as {
        ok: boolean;
        checks?: Check[];
      };
      if (
        result.ok &&
        Array.isArray(result.checks) &&
        result.checks.every(
          (r) =>
            r &&
            typeof r.title === "string" &&
            typeof r.section === "string" &&
            typeof r.reason === "string",
        )
      )
        return result.checks;
    };
    const [external, returns, links] = await Promise.all([
      remote().catch(() => undefined),
      searchReturnCatalog(store, card.sku).catch(() => undefined),
      store
        .all<{
          title: string;
          data: string | null;
          name: string;
          barcode: string;
          units: number | null;
        }>(
          `select s.title,${positionWorkCatalogSql(false, true)} data,p.name,p.barcode,p.units_per_box units
         from av2_positions p join av2_supplies s on s.id=p.supply_id
         ${positionCatalogJoin("p", "pc", true)} where not ${positionRetiredFromPlanSql} and s.is_demo=0 and s.source_active=1 and p.source_active=1 and s.market=? and s.store=?
         and (p.catalog_entry_id=? or upper(p.sku)=upper(?))`,
          [card.market, card.store, card.id, card.sku],
        )
        .catch(() => undefined),
    ]);
    if (external) checks.push(...external);
    else
      for (const section of [
        "main",
        "assembly",
        "roll",
        "box",
        "stock",
        "cut",
        "layout",
      ])
        checks.push({
          section,
          title: "Сверка",
          reason: "Нет ответа РИТМа. Повторите проверку.",
        });
    const found = returns?.items.find(
      (i) => i.id === card.id && i.importId === card.importId,
    );
    checks.push({
      section: "returns",
      title: "Поиск по артикулу",
      reason: !found
        ? "Карточка не подтверждена поиском"
        : found.name !== card.name ||
            found.barcode !== card.barcode ||
            found.packaging !== card.packaging ||
            found.size !== card.size ||
            found.sheetsPerUnit !== card.sheetsPerUnit
          ? "Данные товара отличаются"
          : "",
    });
    if (
      !links ||
      (!links.length &&
        checks.some((r) => r.section === "assembly" && !r.reason))
    )
      checks.push({
        section: "assembly",
        title: "Карточка",
        reason: links ? "Нет активной привязки в Сборке" : "Нет ответа Сборки",
      });
    for (const row of links || []) {
      const actual: CatalogEntry | null = row.data
        ? JSON.parse(row.data)
        : null;
      const matched = catalogForPositionScope(actual, card, row.barcode);
      const reason =
        actual?.id !== card.id
          ? "Другая привязка товара"
          : (actual.name || row.name) !== card.name
            ? "Отличается название"
            : (row.barcode || matched?.barcode || "") !== (card.barcode || "")
              ? "Отличается штрихкод"
              : (row.units ?? catalogCartonCapacity(matched)) !==
                  card.unitsPerBox
                ? "Отличается вместимость"
                : "";
      if (
        reason ||
        !checks.some((c) => c.section === "assembly" && c.title === row.title)
      )
        checks.push({ section: "assembly", title: row.title, reason });
    }
    const latest = await currentProduct(store, input.id, revision);
    if (latest.importId !== input.importId) throw Error();
    return json({
      checks,
      revision,
      at: Date.now(),
      retry: retry?.status,
      report: retry?.report,
    });
  } catch {
    return json(
      { error: "Не удалось подтвердить версию карточки. Откройте её заново." },
      409,
    );
  }
}
