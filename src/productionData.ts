import type { LiveOrder, LivePrinting } from "./livePrinting";
import { assemblyPackingTotal, rollCut, rollPrinted } from "./liveSupplyProgress";
import { supplyMarketplace } from "./liveSupplyMarketplace";
import { isUrgentSupplyName, urgentSuppliesFirst } from "./supplyPriority";

export type Fact = {
  value: number | null;
  known: number;
  expected: number;
  complete: boolean;
};
export type PackingFact = Fact & { observed: number };
type ArticleRow = {
  key: string;
  department: "roll" | "box";
  article: string;
  store: string;
  plan: number;
  orders: LiveOrder[];
  printed: Fact;
  cut: Fact;
  packed: PackingFact;
};
export type ProductionDepartment = {
  id: "roll" | "box";
  label: string;
  rows: ArticleRow[];
  orders: LiveOrder[];
  plan: number;
  printed: Fact;
  cut: Fact;
  sourceUrl?: string;
};
export type SupplyGroup = {
  key: string;
  sheetId: number;
  sourceId: string;
  spreadsheetId?: string;
  name: string;
  market: "Ozon" | "WB" | null;
  sourceUrl?: string;
  rows: ArticleRow[];
  orders: LiveOrder[];
  plan: number;
  printed: Fact;
  cut: Fact;
  packed: PackingFact;
  stores: string[];
  departments: ProductionDepartment[];
};

export function productionFact(values: (number | null | undefined)[]): Fact {
  const known = values.filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  return {
    value: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
    known: known.length,
    expected: values.length,
    complete: known.length === values.length,
  };
}

export function productionPackingFact(orders: LiveOrder[]): PackingFact {
  const { recorded, observed, known } = assemblyPackingTotal(orders);
  return {
    value: recorded,
    known,
    expected: orders.length,
    complete: known === orders.length,
    observed,
  };
}

function storeName(value: string | null | undefined) {
  const normalized = String(value || "").trim();
  if (!normalized) return "Не указан";
  return /^\d+$/.test(normalized) ? `Магазин ${normalized}` : normalized;
}

type ProductionSheet = LivePrinting["sheets"][number];

export function reconcileProductionSelection(
  live: LivePrinting | null,
  selected: string,
  available: readonly string[],
) {
  // The local report reads the current shipment roster even when Printing or
  // part of the stock source cannot confirm its figures.
  const confirmed = live && (live.productionRevision || !live.stale && !live.refreshFailed && !live.refreshInProgress) &&
    (!live.quality || live.quality.status === "valid");
  return confirmed && selected !== "all" && !available.includes(selected) ? "all" : selected;
}

export function buildProductionGroups(
  live: LivePrinting | null,
): SupplyGroup[] {
  if (!live) return [];
  const sheetsByNumber = new Map<number, ProductionSheet[]>();
  const sheetOrders = new Map<ProductionSheet, LiveOrder[]>();
  for (const sheet of live.sheets) {
    if (!["roll-printing", "box-printing"].includes(sheet.sourceId || ""))
      continue;
    const sameNumber = sheetsByNumber.get(sheet.sheetId) || [];
    if (sameNumber.some((candidate) =>
      candidate.sourceId === sheet.sourceId &&
      candidate.spreadsheetId === sheet.spreadsheetId)) continue;
    sameNumber.push(sheet);
    sheetsByNumber.set(sheet.sheetId, sameNumber);
    sheetOrders.set(sheet, []);
  }
  for (const order of live.supplies) {
    if (order.archived) continue;
    const matches = (sheetsByNumber.get(order.sheetId) || []).filter((sheet) =>
      (!order.sourceId || order.sourceId === sheet.sourceId) &&
      (!order.spreadsheetId || !sheet.spreadsheetId || order.spreadsheetId === sheet.spreadsheetId),
    );
    const exact = order.spreadsheetId ? matches.filter((sheet) => sheet.spreadsheetId === order.spreadsheetId) : [];
    const sheet = matches.length === 1 ? matches[0] : exact.length === 1 ? exact[0] : null;
    if (sheet) sheetOrders.get(sheet)!.push(order);
  }

  const shipmentSheets = new Map<string, ProductionSheet[]>();
  for (const [sheet, orders] of sheetOrders) {
    const numberIsShared = sheetsByNumber.get(sheet.sheetId)!
      .filter((candidate) => candidate.sourceId === sheet.sourceId).length > 1;
    const identities = new Set(
      [sheet.assemblyShipmentId, ...orders.map((order) => order.assemblyShipmentId)]
        .filter((id): id is string => !!id),
    );
    const shipmentId = identities.size === 1 ? [...identities][0]
      : identities.size === 0 && sheet.sourceId === "roll-printing" && !numberIsShared
        ? `RITM-ROLL-${sheet.sheetId}` : null;
    const sheetKey = `sheet:${sheet.sourceId}:${sheet.sheetId}`;
    const key = shipmentId ? `shipment:${shipmentId}`
      : numberIsShared ? `${sheetKey}:${sheet.spreadsheetId || "unknown"}` : sheetKey;
    shipmentSheets.set(key, [...(shipmentSheets.get(key) || []), sheet]);
  }

  const groups = [...shipmentSheets.entries()].map(([key, sheets]) => {
    const primarySheet =
      sheets.find((sheet) => sheet.sourceId === "roll-printing") || sheets[0];
    const orders = sheets.flatMap((sheet) => sheetOrders.get(sheet)!);
    const grouped = new Map<string, { department: ArticleRow["department"]; orders: LiveOrder[] }>();
    for (const sheet of sheets) {
      const department = sheet.sourceId === "box-printing" ? "box" : "roll";
      for (const order of sheetOrders.get(sheet)!) {
        const store = productionStoreName(order);
        const articleKey = `${department}\u0000${order.article.trim().toLocaleUpperCase("ru-RU")}\u0000${store}`;
        const group = grouped.get(articleKey) || { department, orders: [] };
        group.orders.push(order);
        grouped.set(articleKey, group);
      }
    }
    const rows: ArticleRow[] = [...grouped.entries()].map(
      ([articleKey, { department, orders: items }]) => {
        const first = items[0];
        return {
          key: `${key}:${articleKey}`,
          department,
          article: first.article,
          store: productionStoreName(first),
          plan: items.reduce((sum, item) => sum + item.quantity, 0),
          orders: items,
          printed: productionFact(items.map(rollPrinted)),
          cut: productionFact(items.map(rollCut)),
          packed: productionPackingFact(items),
        };
      },
    );
    const departments: ProductionDepartment[] = [];
    for (const { id, label, sourceId } of [
      { id: "roll", label: "Рулонная печать", sourceId: "roll-printing" },
      { id: "box", label: "Бокс", sourceId: "box-printing" },
    ] as const) {
      const departmentRows = rows.filter((row) => row.department === id);
      if (!departmentRows.length) continue;
      const departmentSheets = sheets.filter(
        (sheet) => sheet.sourceId === sourceId,
      );
      const departmentOrders = departmentSheets.flatMap((sheet) => sheetOrders.get(sheet)!);
      departments.push({
        id,
        label,
        rows: departmentRows,
        orders: departmentOrders,
        plan: departmentOrders.reduce((sum, item) => sum + item.quantity, 0),
        printed: productionFact(departmentOrders.map(rollPrinted)),
        cut: productionFact(departmentOrders.map(rollCut)),
        sourceUrl: departmentSheets.find((sheet) => sheet.spreadsheetUrl)
          ?.spreadsheetUrl,
      });
    }
    const stores = [...new Set(rows.map((row) => row.store))].sort((a, b) =>
      a.localeCompare(b, "ru-RU", { numeric: true }),
    );
    return {
      key,
      sheetId: primarySheet.sheetId,
      sourceId: primarySheet.sourceId || "",
      spreadsheetId: primarySheet.spreadsheetId,
      name: primarySheet.name,
      market: supplyMarketplace(primarySheet.name),
      sourceUrl: primarySheet.spreadsheetUrl,
      rows,
      orders,
      plan: orders.reduce((sum, item) => sum + item.quantity, 0),
      printed: productionFact(orders.map(rollPrinted)),
      cut: productionFact(orders.map(rollCut)),
      packed: productionPackingFact(orders),
      stores,
      departments,
    };
  });
  return urgentSuppliesFirst(groups, group => isUrgentSupplyName(group.name));
}

export function productionStoreName(order: LiveOrder) {
  if (order.shopCatalogStatus && order.shopCatalogStatus !== "matched")
    return "Не указан";
  return storeName(order.shop);
}

export function productionStoreCoverage(orders: LiveOrder[]) {
  const result = {
    matched: 0,
    missing: 0,
    ambiguous: 0,
    unavailable: 0,
    unknown_marketplace: 0,
  };
  for (const order of orders) {
    const state =
      order.shopCatalogStatus || (order.shop ? "matched" : "missing");
    result[state]++;
  }
  return result;
}

export function productionStoreIssue(order: LiveOrder) {
  const labels: Record<string, string> = {
    article_missing: "Артикул не найден во вкладке его маркетплейса",
    store_error: "В ячейке магазина ошибка формулы",
    store_empty: "Номер магазина в каталоге не заполнен",
    store_invalid: "В каталоге указан некорректный номер магазина",
    conflicting_stores: "В каталоге у артикула разные номера магазина",
    marketplace_unknown: "Маркетплейс поставки не определён",
    catalog_unavailable: "Каталог магазина временно недоступен",
    catalog_schema: "Не найдены заголовки артикула и магазина в каталоге",
  };
  return order.shopCatalogReason
    ? labels[order.shopCatalogReason] || "Магазин не подтверждён"
    : "";
}
