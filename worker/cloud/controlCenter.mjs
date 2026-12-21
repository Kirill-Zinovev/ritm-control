import { createHash } from "node:crypto";
import {
  shipmentMarketplace,
  machineDepartment,
} from "../../agent/productionSupplies.js";
import { CloudError } from "./access.js";
import { localProductionSource } from "./localProduction.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import {
  expectedStore,
  printQuantity,
  supplyTarget,
  previewCatalogRoute,
} from "./catalogRouteReview.mjs";
import { catalogRouteSource } from "./localCatalogRoutePlan.mjs";
import { runLocalCatalogRouteTick } from "./localCatalogRouteTick.mjs";
import { recoverLocalPrintingArea } from "./localPrintingArea.js";
import { layoutPrintingStatuses } from "./localLayoutWorkflow.js";

const key = (s) =>
  String(s ?? "")
    .normalize("NFC")
    .trim()
    .toUpperCase();
const sku = (market, s) =>
  market === "OZON"
    ? key(s)
        .replace(/\(OZ\)$/, "")
        .trim()
    : key(s);
const identity = (...parts) => JSON.stringify(parts);
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const conflict = (message = "Данные изменились. Повторите проверку.") =>
  new CloudError("control_conflict", message, 409);
const route = (machine, code) =>
  [machine, code].filter(Boolean).join(" · ") || "Не задано";
const indexBy = (rows, fn) => {
  const result = new Map();
  for (const row of rows) {
    const id = fn(row);
    result.set(id, result.has(id) ? null : row);
  }
  return result;
};
async function catalog(bindings, orders, fetcher) {
  const cards = new Map();
  for (const market of ["WB", "OZON"]) {
    const articles = [
      ...new Set(
        orders
          .filter((x) => x.market === market)
          .map((x) => key(x.order.article))
          .filter((x) => x.length <= 120),
      ),
    ];
    for (let i = 0; i < articles.length; i += 400) {
      const rows = await readAssemblyProductionCatalog(
        bindings,
        market,
        articles.slice(i, i + 400),
        fetcher,
        {
          includeProductDetails: true,
          includePhotos: true,
          includeSizeEdits: true,
        },
      );
      for (const card of rows) {
        const id = identity(market, String(card.store), key(card.article));
        cards.set(id, cards.has(id) ? null : card);
      }
    }
  }
  return cards;
}

export function inspectPosition(
  { order, shipment, source, market, shop },
  card,
  p,
  a,
) {
  const article = order.article,
    plan = order.quantity;
  const printOk = !!p && p.plan === plan && key(p.article) === key(article);
  const assemblyOk =
    !!a &&
    a.plan === plan &&
    a.market === market &&
    a.store === shop &&
    sku(market, a.sku) === sku(market, article);
  const busy = !!(
    p?.taken ||
    p?.printed ||
    p?.cut ||
    a?.worked ||
    a?.allocated ||
    a?.packed ||
    a?.boxed ||
    a?.sent
  );
  const status = a?.sent
    ? "Отправлено"
    : a?.packed || a?.boxed || a?.worked || a?.allocated
      ? "В сборке"
      : p?.cut
        ? "В порезке"
        : p?.printed >= plan
          ? "Напечатано"
          : p?.taken || p?.printed
            ? "В печати"
            : !printOk || !assemblyOk
              ? "Нет сверки"
              : "Не начато";
  const reasons = [];
  if (!printOk || !assemblyOk) reasons.push("Связь участков");
  if (!shop || !card) reasons.push("Привязка к магазину");
  const target = machineDepartment(card?.machine || "");
  if (
    card &&
    (!target ||
      target !== source.department ||
      key(card.machine) !== key(order.machine))
  )
    reasons.push("Станок или участок");
  if (card && key(order.extension) !== key(card.printExtension))
    reasons.push("Расширение печати");
  if (!(order.plannedArea > 0 && order.areaKnown !== false))
    reasons.push("Нет площади");
  const mismatch =
    reasons.includes("Станок или участок") ||
    reasons.includes("Расширение печати");
  const rounding =
    target && card
      ? printQuantity("supply", plan, card, target, source.department)
      : null;
  const eligible = Boolean(
    printOk &&
    assemblyOk &&
    !busy &&
    mismatch &&
    target &&
    shop &&
    card &&
    !order.productionTabComplete &&
    supplyTarget(shipment, target) &&
    rounding &&
    !rounding.blocked &&
    (!rounding.step || plan % rounding.step === 0),
  );
  const id = identity("supply", source.supplyId, source.rowId);
  const stamp = digest([
    id,
    shipment.id,
    article,
    market,
    shop,
    plan,
    order.machine,
    order.extension,
    p?.revision,
    card?.editRevision,
    card?.machine,
    card?.printExtension,
    card?.size,
    card?.sheetsPerUnit,
    card?.rollMultiplicity,
    card?.xeroxMultiplicity,
  ]);
  return {
    id,
    stamp,
    article,
    market,
    shop,
    plan,
    shipment: shipment.name,
    department: source.department,
    target,
    supplyId: source.supplyId,
    rowId: source.rowId,
    photoUrl: card?.photoUrl || order.photoUrl || "",
    productName: card?.name || order.productName || "",
    current: route(order.machine, order.extension),
    expected: card
      ? route(card.machine, card.printExtension)
      : "Нет точной карточки",
    size: card?.size || "",
    sheets: card?.sheetsPerUnit || null,
    area: order.plannedArea || 0,
    printed: p?.printed,
    cut: p?.cut,
    packed: a?.packed,
    boxed: a?.boxed,
    sent: a?.sent,
    status,
    busy,
    reasons,
    eligible,
    printOk,
    assemblyOk,
  };
}

async function applyRoute(
  bindings,
  store,
  fetcher,
  base,
  item,
  card,
  row,
  input,
) {
  if (!row.eligible || input.stamp !== row.stamp) throw conflict();
  const { order, source, shipment, market, shop } = item;
  const context = {
    ...card,
    printExtension: card.printExtension || "",
    market,
    store: shop,
    article: order.article,
    id: identity(market, shop, key(order.article)),
  };
  const before = {
    ...context,
    machine: order.machine,
    printExtension: order.extension || "",
  };
  const preview = await previewCatalogRoute(
    bindings,
    store,
    {
      sku: order.article,
      market,
      store: shop,
      before,
      after: context,
      reapply: true,
    },
    {
      fetcher,
      readSupplies: async () => base,
      readStocks: async () => ({ lists: [] }),
    },
  );
  const choice = preview.rows.find((c) => c.id === row.id);
  if (
    !choice ||
    choice.blocked ||
    choice.quantity !== row.plan ||
    (choice.step && row.plan % choice.step)
  )
    throw conflict("Проверьте кратность, доступность участка и начало работы.");
  const hash = digest([row.stamp, choice]);
  const auditId = [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "4" + hash.slice(13, 16),
    "8" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
  const change = {
    id: auditId,
    createdAt: new Date().toISOString(),
    before,
    after: context,
    reapply: true,
    routeConfirmation: {
      choices: [{ ...choice, originalQuantity: row.plan, quantity: row.plan }],
    },
  };
  const replay = {
    auditId,
    shipmentId: shipment.id,
    sourceSupplyId: source.supplyId,
    sourceRowId: source.rowId,
    expectedPlan: row.plan,
  };
  const dryRun = input.action === "preview";
  if (!dryRun && (input.action !== "apply" || input.confirmation !== hash))
    throw conflict();
  // Replay is scoped to one row. Never advance the background catalog cursor.
  const result = await runLocalCatalogRouteTick(bindings, store, {
    fetcher,
    replay,
    dryRun,
    readPage: async () => ({ changes: [change] }),
  });
  if (
    !(dryRun ? ["ready"] : ["applied", "already-applied"]).includes(
      result.status,
    )
  )
    throw conflict("Перенос не подтверждён. Проверьте задание и карточку.");
  return { status: result.status, confirmation: hash };
}

function auditHistory(facts, operations) {
  const history = facts.history.map((e) => {
    const fields = [
      ["Станок", e.oldMachine, e.machine],
      ["Расширение", e.oldCode, e.code],
      ["Размер", e.oldSize, e.size],
      ["Листов", e.oldSheets, e.sheets],
    ];
    const changes = fields
      .filter(([, a, b]) => a !== b)
      .map(([field, a, b]) => field + " " + (a || "—") + " → " + (b || "—"));
    return {
      article: e.article,
      market: e.market,
      shop: e.store,
      at: e.atTime,
      text:
        e.kind === "catalog.assignStore"
          ? "Привязка к магазину " + e.store
          : changes.join(", ") || "Карточка обновлена",
    };
  });
  for (const op of operations) {
    const intent = op.intent;
    if (!intent?.target?.row || !op.assembly) continue;
    history.push({
      article: intent.source.article,
      market: intent.market,
      shop: op.assembly.store,
      at: op.updatedAt || op.createdAt,
      text:
        intent.shipmentName +
        " · " +
        route(intent.source.machine, intent.source.extension) +
        " → " +
        route(intent.target.row.machine, intent.target.row.extension) +
        " · " +
        ({ applied: "Перенесено", pending: "В обработке" }[op.status] ||
          "Не перенесено"),
    });
  }
  return history
    .filter((e) => e.article)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
export async function controlCenter(bindings, store, fetcher, input, method, filter) {
  const write = method === "POST";
  if (
    write &&
    (!input ||
      typeof input.id !== "string" ||
      !["apply", "preview"].includes(input.action))
  )
    throw conflict();
  const production = await localProductionSource(store);

  const localSupplies = production.scope.meta("productionSupplies");
  const value = production.snapshot.value;
  const shipments = new Map(localSupplies.map((s) => [s.id, s]));
  const items = [];
  for (const order of value.supplies) {
    if (order.archived || order.productionTabComplete) continue;
    const shipment = shipments.get(order.assemblyShipmentId);
    if (filter && (shipmentMarketplace(shipment?.name || "") !== filter.market ||
        expectedStore(order,shipment) !== filter.store ||
        sku(filter.market,order.article)!==sku(filter.market,filter.article))) continue;
    const source = catalogRouteSource(order, shipment);
    if (!source)
      throw conflict(
        "Не удалось подтвердить идентификатор позиции " + order.article,
      );
    if (write && identity("supply", source.supplyId, source.rowId) !== input.id)
      continue;
    items.push({
      order,
      shipment,
      source,
      market: shipmentMarketplace(shipment.name),
      shop: expectedStore(order, shipment),
    });
  }
  if (write && items.length !== 1) throw conflict();
  const response = await bindings.RITM_CONTROL_FACTS.fetch(
    "https://ritm-position.internal/control",
    write
      ? {
          method: "POST",
          body: JSON.stringify({
            shipment: items[0].shipment.id,
            supply: items[0].source.supplyId,
          }),
        }
      : undefined,
  );
  if (!response.ok) throw conflict("Не удалось получить состояние участков.");
  const facts = await response.json();
  const prints = indexBy(facts.printing, (p) => identity(p.supply, p.rowId));
  const assembly = indexBy(facts.assembly, (p) =>
    identity(p.shipment, p.position),
  );
  const cards = await catalog(bindings, items, fetcher);
  const base = { localSupplies, value };
  const cardFor = (x) =>
    cards.get(identity(x.market, x.shop, key(x.order.article)));
  const inspect = (x) =>
    inspectPosition(
      x,
      cardFor(x),
      prints.get(identity(x.source.supplyId, x.source.rowId)),
      assembly.get(identity(x.shipment.id, x.source.assemblyPositionId)),
    );
  if (write)
    return applyRoute(
      bindings,
      store,
      fetcher,
      base,
      items[0],
      cardFor(items[0]),
      inspect(items[0]),
      input,
    );
  const [measured, layouts, operations] = await Promise.all([
    recoverLocalPrintingArea(
      { supplies: items.map((x) => x.order) },
      null,
      bindings,
      fetcher,
    ),
    layoutPrintingStatuses(bindings, store).catch(() => null),
    store.readOperationsByKind("local-catalog-route"),
  ]);
  const layoutIndex = new Map();
  for (const l of layouts?.rows || []) {
    const id = identity(key(l.article), key(l.extension));
    if (!layoutIndex.has(id) || l.status === "approved")
      layoutIndex.set(id, l.status);
  }
  const rows = items.map((x, i) => {
    const row = inspect({ ...x, order: measured.supplies[i] });
    const state = layoutIndex.get(
      identity(sku(x.market, row.article), key(x.order.extension)),
    );
    row.layout = !layouts
      ? "Нет связи"
      : state === "approved"
        ? "Готов"
        : state === "disabled"
          ? "Отключён"
          : state === "review"
            ? "На проверке"
            : state
              ? "У дизайнера"
              : layouts.requiredExtensions?.includes(key(x.order.extension))
                ? "Нужен макет"
                : "Нет сведений";
    return row;
  });
  const sections = ["assembly", "box", "roll"].map((type) => {
    const groups = new Map();
    items.forEach((item, i) => {
      if (type !== "assembly" && type !== item.source.department) return;
      const id = item.shipment.id;
      groups.set(
        id,
        groups.get(id) !== false &&
          (type === "assembly" ? rows[i].assemblyOk : rows[i].printOk),
      );
    });
    return {
      type,
      total: groups.size,
      received: [...groups.values()].filter(Boolean).length,
    };
  });
  return {
    rows,
    sections,
    history: auditHistory(facts, operations),
    assemblySync: facts.status,
    issues: facts.issues,
    checkedAt: facts.checkedAt,
    at: Date.now(),
  };
}
