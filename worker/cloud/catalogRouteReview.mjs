import { machineDepartment, shipmentMarketplace } from "../../agent/productionSupplies.js";
import { supplyCatalogShop } from "../../agent/productionCatalogSheet.js";
import { MAX_SUPPLY_QUANTITY } from "../../agent/rollSupply.js";
import { quantityRounding } from "../../agent/quantityRounding.js";
import { xeroxPlanRounding, xeroxSheetCount, xeroxUnits } from "../../agent/xeroxQuantity.js";
import { printExtensionPattern, xeroxExtensionIssue } from "../../shared/productionRouting.js";
import { CloudError } from "./access.js";
import { readAssemblyCatalogRouteProof } from "./assembly-v2-catalog-routing.mjs";
import { catalogRouteSource } from "./localCatalogRoutePlan.mjs";
import { localProductionBaseline } from "./localProductionReport.js";
import { readLocalStockLists } from "./localStocks.js";
import { validSupplyId } from "./printing-workspace/workspace-write.mjs";

const departments = ["roll", "box"];
const maxRows = 500;
const stockBatch = /^(ritm-stock-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}):[12]$/iu;
const text = value => typeof value === "string" ? value.trim() : "";
const key = value => text(value).normalize("NFC").toUpperCase();
const articleKey = (value, market) => market === "OZON" ? key(value).replace(/\(OZ\)$/u, "").trim() : key(value);
const machineKey = value => key(value).replace(/\s+/gu, " ");
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const revision = value => Number.isSafeInteger(value) && value >= 0;
const numeric = value => typeof value === "string" ? Number(value.trim().replace(",", ".")) : value;
const stockKey = (supplyId, rowId) => JSON.stringify([supplyId, rowId]);
const departmentOf = order => ({ "roll-printing": "roll", "box-printing": "box" })[order.sourceId];
const matchesRoute = (machine, extension, route) => machineKey(machine) === machineKey(route.machine) &&
  key(extension) === key(route.printExtension);
const unavailable = () => new CloudError("catalog_route_review_unavailable", "Не удалось сверить поставки и запасы в Печати.", 503);

function routeInput(input) {
  const { sku, market, store, before, after, reapply = false } = input ?? {};
  if (!["OZON", "WB"].includes(market) || !/^[12]$/u.test(text(store)) || !articleKey(sku, market) ||
      typeof sku !== "string" || sku.length > 160 || /[\u0000-\u001f\u007f]/u.test(sku) ||
      typeof reapply !== "boolean" || !before || !after || ![before.machine, after.machine, before.printExtension, after.printExtension]
        .every(value => typeof value === "string" && value.length <= 160)) {
    throw new CloudError("catalog_route_review_invalid", "Не подтверждены артикул, магазин или маршрут печати.", 400);
  }
  const to = machineDepartment(after.machine);
  const extension = key(after.printExtension);
  if (!to || (to === "roll" && !extension) || (extension && !printExtensionPattern.test(extension)) ||
      xeroxExtensionIssue(to, after.machine, extension)) {
    throw new CloudError("catalog_route_review_invalid", "Проверьте новый станок и расширение печати.", 400);
  }
  return { sku, market, store: text(store), before, after, to, reapply };
}

function existingRoute(order, { before, reapply }) {
  return reapply ? { machine: text(order.machine), printExtension: key(order.extension) } : before;
}

function validSourceRoute(order, from, context) {
  const expected = existingRoute(order, context);
  return from === machineDepartment(expected.machine) && matchesRoute(order.machine, order.extension, expected) &&
    (!context.reapply || ((from !== "roll" || Boolean(text(expected.printExtension))) &&
      !xeroxExtensionIssue(from, expected.machine, expected.printExtension)));
}

function expectedStore(order, shipment) {
  const shipmentStore = shipment?.catalogStores?.[key(order.article)];
  const namedStore = supplyCatalogShop(shipment?.name ?? order.sheetName ?? "");
  const stores = [...new Set([shipmentStore, order.shop, namedStore].map(text).filter(Boolean))];
  return stores.length === 1 && /^[12]$/u.test(stores[0]) ? stores[0] : "";
}

function supplyTarget(shipment, department) {
  const parts = shipment?.parts?.filter(part => part.department === department) ?? [];
  if (parts.length !== 1) return null;
  const { documentId, sheetId } = parts[0];
  const id = `${documentId}:${sheetId}`;
  return positiveInt(sheetId) && validSupplyId(id) ? id : null;
}

function stockTarget(list, lists, to) {
  if (list.department === to) return list;
  const batch = stockBatch.exec(list.id);
  const matches = lists.filter(other => other.department === to && other.destination === list.destination &&
    (stockBatch.exec(other.id)?.[1] ?? "") === (batch?.[1] ?? ""));
  if (matches.length > 1 || (matches.length === 1 && matches[0].name !== list.name)) return null;
  const target = matches[0] ?? (batch && { id: `${batch[1]}:${to === "roll" ? 1 : 2}`, orders: [] });
  return target && target.baselineConfirmed !== false && validSupplyId(target.id) ? target : null;
}

function printQuantity(kind, quantity, after, to, from) {
  const maximum = kind === "supply" ? MAX_SUPPLY_QUANTITY : Number.MAX_SAFE_INTEGER;
  if (!positiveInt(quantity) || quantity > maximum) return { blocked: "source_quantity_invalid" };
  const sheetsPerUnit = numeric(after.sheetsPerUnit);
  const xerox = machineKey(after.machine) === "XEROX";
  const multiplicity = numeric(to === "roll" ? after.rollMultiplicity : after.xeroxMultiplicity);
  if (to !== "roll" && !xerox) return positiveInt(sheetsPerUnit) ? { sheetsPerUnit } : {};
  const step = xerox ? xeroxUnits(sheetsPerUnit, multiplicity)?.pieceStep : multiplicity;
  // A move into Xerox can wait for approval. Without a step only the original plan is eligible.
  if (!positiveInt(step) && kind === "supply" && from === "roll" && xerox && key(after.printExtension) === "X" &&
      (!sheetsPerUnit || !multiplicity)) return {};
  if (!positiveInt(step)) return { blocked: "target_multiplicity_missing" };
  const bounds = { minimum: 1, maximum };
  const options = xerox ? xeroxPlanRounding(quantity, sheetsPerUnit, multiplicity, bounds)?.choices
    : quantityRounding(quantity, step, bounds);
  const choices = { step, multiplicity, ...(positiveInt(sheetsPerUnit) && { sheetsPerUnit }) };
  if (!options) return xerox && xeroxSheetCount(quantity, sheetsPerUnit, multiplicity) === null
    ? { blocked: "target_quantity_invalid" } : choices;
  if (!options.length) return { blocked: "target_quantity_invalid" };
  for (const option of options) {
    if (positiveInt(option.quantity)) choices[option.direction === "down" ? "lower" : "upper"] = option.quantity;
  }
  return choices;
}

async function readPrintingFacts(bindings) {
  const response = await bindings.RITM_LOCAL_PRINTING_STATE?.fetch("https://ritm-print-state.internal/positions");
  if (!response?.ok) throw unavailable();
  const { positions } = await response.json();
  if (!Array.isArray(positions) || positions.length > 25_000) throw unavailable();
  const index = new Map();
  for (const position of positions) {
    const id = stockKey(position.supplyId, position.rawUid || position.rowId);
    index.set(id, index.has(id) ? null : position);
  }
  return index;
}

async function probePrinting(bindings, source) {
  const response = await bindings.RITM_LOCAL_PRINTING_STATE?.fetch("https://printing.internal/route-probe", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source }),
  });
  if (!response?.ok) throw unavailable();
  const value = await response.json();
  if (value.ok !== true) throw unavailable();
  return value.source;
}

function supplyCandidates({ value, localSupplies }, context) {
  const { sku, market, store, after, to, reapply } = context;
  const shipments = new Map(localSupplies.map(shipment => [shipment.id, shipment]));
  const orders = value.supplies.filter(order => !order.archived && order.productionTabComplete !== true &&
    departments.includes(departmentOf(order)) && articleKey(order.article, market) === articleKey(sku, market));
  return orders.flatMap(order => {
    const shipment = shipments.get(order.assemblyShipmentId);
    const name = shipment?.name ?? order.sheetName;
    const from = departmentOf(order);
    const orderStore = expectedStore(order, shipment);
    if (shipmentMarketplace(name) !== market || (orderStore && orderStore !== store) ||
        (!reapply && from === to && matchesRoute(order.machine, order.extension, after))) return [];
    const source = catalogRouteSource(order, shipment);
    const sourceSupplyId = source?.supplyId ?? order.printingSupplyId ?? `${order.spreadsheetId}:${order.sheetId}`;
    const sourceRowId = source?.rowId ?? order.printingPositionId ?? `${order.sheetId}::${order.rawUid}:${order.row}`;
    const targetSupplyId = supplyTarget(shipment, to);
    const row = reviewRow("supply", { name, from, to, sourceSupplyId, sourceRowId, targetSupplyId, order, after });
    const conflicting = source && orders.filter(candidate => candidate.assemblyShipmentId === shipment.id &&
      [from, to].includes(departmentOf(candidate))).length > 1;
    const blocked = !orderStore ? "catalog_identity_unconfirmed" : !source ? "source_position_unconfirmed"
      : !validSourceRoute(order, from, context) ? "source_route_changed"
      : conflicting ? "target_position_conflict" : !targetSupplyId ? "target_list_unconfirmed" : undefined;
    return [{ row, order, source, shipment, blocked }];
  });
}

function stockCandidates(lists, context) {
  const { sku, market, store, after, to, reapply } = context;
  if (market !== "OZON") return [];
  return lists.flatMap(list => list.orders.flatMap(order => {
    const from = list.department;
    const orderStore = text(order.shop);
    if (articleKey(order.article, market) !== articleKey(sku, market) || (orderStore && orderStore !== store) ||
        (reapply && order.catalogMarket === "WB") ||
        (!reapply && from === to && matchesRoute(order.machine, order.extension, after))) return [];
    const target = stockTarget(list, lists, to);
    const row = reviewRow("stock", { name: list.name, from, to, sourceSupplyId: list.id,
      sourceRowId: order.rawUid, targetSupplyId: target?.id, order, after });
    const conflict = target && (target.archivedUids?.includes(order.rawUid) ||
      (target.id !== list.id && target.nextRouteRow > 9999) ||
      target.orders.some(other => (target.id !== list.id || other !== order) &&
        (other.rawUid === order.rawUid || articleKey(other.article, market) === articleKey(order.article, market))));
    const blocked = !orderStore ? "catalog_identity_unconfirmed" : order.closedAt ? "printing_started"
      : list.baselineConfirmed === false ? "source_position_unconfirmed"
      : !validSourceRoute(order, from, context) ? "source_route_changed" : !target ? "target_list_unconfirmed"
      : conflict ? "target_position_conflict" : undefined;
    return [{ row, order, list, blocked }];
  }));
}

function reviewRow(kind, { name, from, to, sourceSupplyId, sourceRowId, targetSupplyId, order, after }) {
  return {
    id: JSON.stringify([kind, sourceSupplyId, sourceRowId]), kind, name, from, to,
    fromMachine: text(order.machine), fromCode: key(order.extension), toCode: key(after.printExtension), quantity: order.quantity,
    sourceSupplyId, sourceRowId, ...(targetSupplyId && { targetSupplyId }),
    ...(kind === "stock" && { sourceRawUid: order.rawUid }),
  };
}

async function verifyCandidate(candidate, context, { bindings, facts, readProof, fetcher, sendPrinting }) {
  const { row, order, source, shipment, list, blocked } = candidate;
  if (blocked) return { ...row, blocked };
  const qty = printQuantity(row.kind, row.quantity, context.after, row.to, row.from);
  if (qty.blocked) return { ...row, ...qty };
  let rowId = row.sourceRowId;
  if (list) {
    const current = facts.get(stockKey(list.id, order.rawUid));
    if (!current || current.department !== list.department || key(current.article) !== key(order.article) ||
        current.plan !== order.quantity) return { ...row, blocked: "printing_unconfirmed" };
    if (current.printed > 0 || current.cut > 0 || current.taken) return { ...row, blocked: "printing_started" };
    rowId = current.rowId;
  }
  const [printing, assembly] = await Promise.allSettled([
    sendPrinting(bindings, { supplyId: row.sourceSupplyId, rowId, ...(list && { kind: "stock" }) }),
    ...(shipment ? [readProof(bindings, { shipmentId: shipment.id, externalId: source.assemblyPositionId }, fetcher,
      { allowReady: true })] : []),
  ]);
  const fact = printing.value;
  const sourceProof = list && (fact?.kind !== "stock" || fact.rawUid !== order.rawUid ||
    fact.destination !== list.destination || fact.listName !== list.name);
  if (!fact || sourceProof || key(fact.article) !== key(order.article) || fact.plan !== row.quantity ||
      !revision(fact.expectedRevision)) return { ...row, blocked: "printing_unconfirmed" };
  if (fact.hasWork !== false) return { ...row, blocked: "printing_started" };
  if (!matchesRoute(fact.machine, fact.extension, existingRoute(order, context))) return { ...row, blocked: "source_route_changed" };
  const assemblyFact = assembly?.value;
  if (shipment && (assemblyFact?.supplyId !== shipment.id || assemblyFact.positionId !== source.assemblyPositionId ||
      articleKey(assemblyFact.sku, context.market) !== articleKey(order.article, context.market) ||
      assemblyFact.market !== context.market || assemblyFact.store !== context.store || assemblyFact.plan !== row.quantity ||
      assemblyFact.active !== true || assemblyFact.hasWork !== false || assemblyFact.packed !== 0 ||
      assemblyFact.sent !== 0 || !Array.isArray(assemblyFact.cartons) || assemblyFact.cartons.length !== 0)) {
    return { ...row, blocked: "assembly_unconfirmed_or_started" };
  }
  return {
    ...row, ...qty, sourceRevision: fact.expectedRevision,
    ...(rowId !== row.sourceRowId && { id: JSON.stringify([row.kind, row.sourceSupplyId, rowId]), sourceRowId: rowId }),
  };
}

export async function previewCatalogRoute(bindings, store, input, {
  readSupplies = localProductionBaseline, readStocks = readLocalStockLists, readFacts = readPrintingFacts,
  readProof = readAssemblyCatalogRouteProof, sendPrinting = probePrinting, fetcher = fetch,
} = {}) {
  const context = routeInput(input);
  if (!context.reapply && matchesRoute(context.before.machine, context.before.printExtension, context.after))
    return { status: "ready", rows: [] };
  const [supplies, ...stockParts] = await Promise.all([
    readSupplies(bindings, store),
    ...(context.market === "OZON" ? departments.map(department =>
      readStocks(store, department, bindings.RITM_LOCAL_STOCK_SEED, { includeRouteFacts: true })) : []),
  ]);
  const candidates = [
    ...supplyCandidates(supplies, context),
    ...stockCandidates(stockParts.flatMap(part => part.lists), context),
  ];
  const conflict = () => new CloudError("catalog_route_review_conflict", "Слишком много позиций или найдены дубли. Проверьте состав поставок и запасов.", 409);
  if (candidates.length > maxRows || new Set(candidates.map(({ row }) => row.id)).size !== candidates.length)
    throw conflict();
  const facts = candidates.some(candidate => candidate.list && !candidate.blocked) ? await readFacts(bindings).catch(() => new Map()) : new Map();
  const rows = [];
  for (let offset = 0; offset < candidates.length; offset += 8) {
    rows.push(...await Promise.all(candidates.slice(offset, offset + 8).map(candidate =>
      verifyCandidate(candidate, context, { bindings, facts, readProof, fetcher, sendPrinting }))));
  }
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw conflict();
  rows.sort((a, b) => b.kind.localeCompare(a.kind) || a.name.localeCompare(b.name, "ru") || a.id.localeCompare(b.id));
  return { status: "ready", rows };
}
