import { controlCenter } from "./controlCenter.mjs";
import { readLocalStockLists } from "./localStocks.js";
import {
  parsePrintingCatalogSize,
  parsePrintingCatalogSheets,
} from "./localPrintingArea.js";
import { machineDepartment } from "../../agent/productionSupplies.js";
import { layoutPrintingStatuses } from "./localLayoutWorkflow.js";

const key = (value) =>
  String(value ?? "")
    .trim()
    .normalize("NFC")
    .toUpperCase();
const sku = (market, article) =>
  market === "OZON" ? key(article).replace(/\s*\(OZ\)$/, "") : key(article);
const equal = (a, b) => Math.abs(a - b) < 1e-8;

export function compareJob(card, job, plan) {
  if (
    !job ||
    job.plan !== plan ||
    sku(card.market, job.article) !== sku(card.market, card.article)
  )
    return "Не подтверждены артикул и тираж";
  if (
    job.catalogStore !== card.store ||
    (job.market && job.market !== card.market)
  )
    return "Не совпадает магазин или маркетплейс";
  if (!card.machine || !card.printExtension)
    return "В справочнике нет станка или расширения";
  if (
    job.department !== machineDepartment(card.machine) ||
    key(job.machine) !== key(card.machine) ||
    key(job.extension) !== key(card.printExtension)
  )
    return "Отличается участок, станок или расширение";
  const size = parsePrintingCatalogSize(card.size),
    sheets = parsePrintingCatalogSheets(card.sheetsPerUnit);
  if (!size || !sheets) return "В карточке нет размера или числа листов";
  const actual = parsePrintingCatalogSize(job.size);
  if (
    !actual ||
    !equal(actual.widthM, size.widthM) ||
    !equal(actual.heightM, size.heightM) ||
    Number(job.sheetsInProduct) !== sheets
  )
    return "Отличается размер или число листов";
  return "";
}

async function printing(bindings, action, input) {
  const response = await bindings.RITM_LOCAL_PRINTING_STATE.fetch(
    "https://printing.internal/" + action,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!response.ok) throw Error("printing");
  const data = await response.json();
  if (data.ok !== true) throw Error("printing");
  return data;
}

export async function catalogDelivery(bindings, store, card, fetcher) {
  if (
    !["WB", "OZON"].includes(card?.market) ||
    !["1", "2"].includes(card.store) ||
    typeof card.article !== "string" ||
    !card.article.trim() ||
    card.article.length > 120
  )
    return { ok: false };
  const { market, store: shop } = card;
  const article = sku(market, card.article);
  const [main, print, stocks, layouts] = await Promise.allSettled([
    controlCenter(bindings, store, fetcher, null, "GET", card),
    printing(bindings, "route-geometry-candidates", {
      filter: { article, market, store: shop, includeStarted: true },
    }),
    Promise.all(
      ["roll", "box"].map((dept) =>
        readLocalStockLists(store, dept, bindings.RITM_LOCAL_STOCK_SEED, {
          includeRouteFacts: true,
        }),
      ),
    ),
    layoutPrintingStatuses(bindings, store),
  ]);
  const result = [];
  const add = (section, title, reason, started = false) =>
    result.push({
      section,
      title,
      reason: reason && started ? "Работа начата. " + reason : reason,
    });
  const rows = main.value?.rows,
    jobs = print.value?.rows;
  if (!rows)
    for (const section of ["main", "assembly"])
      add(section, "Поставки", "Нет ответа главного РИТМа");
  for (const row of rows || []) {
    const match = jobs?.filter(
      (j) => j.supplyId === row.supplyId && j.rowId === row.rowId,
    );
    const job = match?.length === 1 ? match[0] : null;
    const size = parsePrintingCatalogSize(card.size),
      count = parsePrintingCatalogSheets(card.sheetsPerUnit);
    const area =
      size && count ? row.plan * size.widthM * size.heightM * count : null;
    const route = row.reasons
      .filter((r) => r !== "Связь участков" && r !== "Нет площади")
      .join(", ");
    add(
      "main",
      row.shipment,
      route ||
        (!area
          ? "Проверьте размер и листы"
          : row.reasons.includes("Нет площади") || !equal(row.area, area)
            ? "Площадь не совпала"
            : ""),
      row.busy,
    );
    add(
      "assembly",
      row.shipment,
      row.assemblyOk ? "" : "Нет точного совпадения позиции или тиража",
    );
    const reason = !jobs
      ? "Нет ответа Печати"
      : !row.printOk
        ? "Нет связи с заданием Печати"
        : compareJob(card, job, row.plan) ||
          (job.department !== row.department
            ? "Участок отличается от плана"
            : "");
    add(row.department, row.shipment, reason, row.busy || job?.started);
    add(
      "cut",
      row.shipment,
      !row.printOk || !Number.isFinite(row.cut)
        ? "Нет подтверждения порезки"
        : reason,
      row.busy,
    );
  }
  if (!jobs)
    for (const section of ["roll", "box", "cut"])
      add(section, "Проверка", "Нет ответа Печати");
  else
    for (const job of jobs) {
      if (
        !rows?.some((r) => r.supplyId === job.supplyId && r.rowId === job.rowId)
      ) {
        add(
          job.department,
          job.supplyName,
          "Нет связи с активной строкой главного РИТМа",
        );
        add("main", job.supplyName, "Не удалось связать задание Печати");
      }
    }
  if (!rows)
    for (const section of ["roll", "box", "cut"])
      add(section, "Сверка", "Нет данных для сравнения");
  if (!stocks.value) add("stock", "Запасы", "Не удалось получить списки");
  else
    for (const list of stocks.value.flatMap((x) => x.lists)) {
      for (const order of list.orders) {
        if (
          order.closedAt ||
          (order.catalogMarket || "OZON") !== market ||
          sku(market, order.article) !== sku(market, article) ||
          (order.shop && order.shop !== shop)
        )
          continue;
        const job = await printing(bindings, "route-probe", {
          source: { kind: "stock", supplyId: list.id, rawUid: order.rawUid },
        })
          .then((r) => r.source)
          .catch(() => null);
        const reason = !order.shop
          ? "Не определён магазин"
          : !job
            ? "Нет подтверждения Печати"
            : compareJob(
                card,
                { ...job, department: job.department ?? list.department },
                order.quantity,
              );
        add("stock", list.name, reason, job?.hasWork);
      }
    }
  const code = key(card.printExtension);
  const statuses = layouts.value?.rows?.filter(
    (r) =>
      sku(market, r.article) === sku(market, article) &&
      key(r.extension) === code,
  );
  if (!statuses || !code)
    add("layout", "Макет", code ? "Нет ответа Макетов" : "Нет расширения");
  else if (
    statuses.length ||
    layouts.value.requiredExtensions?.includes(code)
  ) {
    add(
      "layout",
      code,
      statuses.some((r) => r.status === "approved")
        ? ""
        : statuses.some((r) => r.status === "review")
          ? "На проверке"
          : statuses.some((r) => r.status === "disabled")
            ? "Макет отключён"
            : statuses.length
              ? "Нет согласования"
              : "Нужен макет",
    );
  }
  return { ok: true, checks: result };
}
