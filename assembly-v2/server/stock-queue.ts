import { catalogKey, type CatalogEntry } from "../shared/catalog";
import {
  allowance,
  type StockEvent,
  type StockPage,
  type StockSource,
} from "../shared/stock-queue";
import {
  selectableCatalog,
  effectiveCatalogData,
  requireCatalog as check,
} from "./catalog-store";
import type { SqlStore } from "./database";
import { warehousePlan } from "./warehouse";

export type StockReader = () => Promise<StockSource[]>;
function keys(row: StockSource) {
  const sku = catalogKey(row.sku);
  const variants =
    row.market === "OZON"
      ? [sku.replace(/\(OZ\)$/, "") + "(OZ)", sku.replace(/\(OZ\)$/, "")]
      : [sku];
  return variants.map((code) => JSON.stringify([row.market, row.store, code]));
}

// Only server-generated command results link work to a request. Manual receipts never count.
export async function activeStockCount(store: SqlStore, source: StockSource[]) {
  const active = source.filter(row => !row.legacy);
  if (!active.length) return 0;
  const totals = await store.all<{ requestId: string; qty: number }>(`
    select json_extract(c.result,'$.stockRequestId') request_id, sum(json_extract(c.result,'$.qty')) qty
    from av2_commands c left join av2_warehouse_work w on w.id=json_extract(c.result,'$.workId')
    left join av2_stock_cut_work k on k.id=json_extract(c.result,'$.workId')
    where c.action='warehouse.receive' and json_extract(c.result,'$.operation')='packing'
    and w.canceled_at is null and k.canceled_at is null group by 1`);
  const packed = new Map(totals.map(row => [row.requestId, row.qty]));
  return new Set(active.filter(row => (packed.get(row.id) ?? 0) < row.plan).map(row => row.batch)).size;
}

export async function stockPage(
  store: SqlStore,
  source: StockSource[],
): Promise<StockPage> {
  const cards = new Map<string, CatalogEntry & { importId: string }>();
  const ids = [...new Set(source.flatMap(keys))];
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await store.all<{ importId: string; data: string }>(
      `select e.import_id,${effectiveCatalogData()} data
      from ${selectableCatalog} e where e.import_id=(select active_catalog_id from av2_meta where id=1)
      and e.entry_id in (select value from json_each(?))`,
      [JSON.stringify(ids.slice(i, i + 200))],
    );
    for (const row of rows) {
      const entry: CatalogEntry = JSON.parse(row.data);
      cards.set(entry.id, { ...entry, importId: row.importId });
    }
  }
  const logs = await store.all<{
    result: string;
    employee: string;
    at: string;
    canceled: number;
  }>(`
    select c.result,coalesce(k.employee,r.employee,'') employee,c.created_at at,
      (k.canceled_at is not null or w.canceled_at is not null) canceled
    from av2_commands c
    left join av2_stock_cut_work k on k.id=json_extract(c.result,'$.workId')
    left join av2_warehouse_work w on w.id=json_extract(c.result,'$.workId')
    left join av2_warehouse_receipts r on r.id=w.receipt_id
    where c.action='warehouse.receive' and json_extract(c.result,'$.stockRequestId') is not null
    order by c.created_at desc`);
  const ledger = new Map<string, StockEvent[]>();
  for (const log of logs) {
    const { workId, operation, qty, label, stockRequestId } = JSON.parse(
      log.result,
    );
    const events = ledger.get(stockRequestId) ?? [];
    events.push({
      id: workId,
      operation,
      qty,
      label,
      employee: log.employee,
      at: log.at,
      canceled: !!log.canceled,
    });
    ledger.set(stockRequestId, events);
  }
  const boxes = await store.all<StockPage["boxes"][number]>(
    "select id,label,market,store from av2_warehouse_cartons where state='open' order by created_at desc",
  );
  return {
    boxes,
    rows: source.map((row) => {
      const candidates = keys(row)
        .map((id) => cards.get(id))
        .filter((e) => e && e.market === row.market && e.store === row.store);
      const card = candidates.length === 1 ? candidates[0] : undefined;
      const history = ledger.get(row.id) ?? [];
      const total = (op: string) =>
        history.reduce(
          (s, e) => s + (!e.canceled && e.operation === op ? e.qty : 0),
          0,
        );
      const manual = total("assembly"),
        local = total("cut"),
        packing = total("packing");
      const warning = row.legacy
        ? "Старая заявка · только просмотр"
        : !card
          ? "Проверьте карточку и магазин в справочнике"
          : row.printed === null ||
              (row.department === "roll" && row.cut === null)
            ? "Ожидаем данные Печати"
            : row.department === "roll" &&
                (row.cut || 0) > 0 &&
                local + manual > 0
              ? "Сверьте резку в Печати и Сборке"
              : packing > row.plan || manual + local > row.plan
                ? "Сверьте план с выполненной работой"
                : "";
      return {
        ...row,
        history,
        manual,
        machine: local + (row.cut || 0),
        packing,
        warning,
        entryId: card?.id ?? "",
        catalogImportId: card?.importId ?? "",
        photoId: card?.photoId ?? null,
        kind: card?.kind ?? "",
        packaging: card?.packaging ?? "",
        name: card?.name || row.name,
      };
    }),
  };
}

export async function stockPlan(
  store: SqlStore,
  read: StockReader | undefined,
  p: Record<string, unknown>,
  actor: string,
  now: string,
) {
  check(
    read && typeof p.stockRequestId === "string",
    "Обновите список заявок.",
  );
  const source = (await read()).filter((r) => r.id === p.stockRequestId);
  check(source.length === 1, "Строка заявки изменилась.");
  const {
    rows: [row],
    boxes,
  } = await stockPage(store, source);
  const { operation, qty, employeeId, warehouseCartonId, comment } = p;
  check(
    row.entryId &&
      row.entryId === p.entryId &&
      row.catalogImportId === p.catalogImportId &&
      !row.warning,
    row.warning || "Карточка изменилась.",
  );
  check(
    operation === "cut" || operation === "assembly" || operation === "packing",
    "Выберите операцию.",
  );
  const free = allowance(row, operation);
  check(
    typeof qty === "number" && qty > 0 && qty <= free && free === p.available,
    "Остаток изменился или превышен. Обновите заявку.",
  );
  const newWarehouseCarton = p.newWarehouseCarton === true;
  if (operation === "packing")
    check(
      newWarehouseCarton ||
        boxes.some(
          (b) =>
            b.id === warehouseCartonId &&
            b.market === row.market &&
            b.store === row.store,
        ),
      "Выберите открытый короб этого магазина.",
    );
  const prepared = await warehousePlan(
    store,
    "warehouse.receive",
    {
      receiptMode: "packing",
      operation,
      qty,
      employeeId,
      stockRequestId: row.id,
      entryId: row.entryId,
      catalogImportId: row.catalogImportId,
      market: row.market,
      store: row.store,
      warehouseCartonId: newWarehouseCarton ? "" : warehouseCartonId,
      newWarehouseCarton,
      comment,
    },
    actor,
    now,
  );
  return {
    ...prepared,
    result: { ...prepared.result, stockRequestId: row.id, operation, qty },
  };
}
