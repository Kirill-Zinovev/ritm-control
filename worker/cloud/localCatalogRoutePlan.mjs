import { createHash } from "node:crypto";
import { DEPARTMENTS, machineDepartment, routeAssemblyCatalogLines, shipmentMarketplace } from "../../agent/productionSupplies.js";
import { supplyCatalogShop } from "../../agent/productionCatalogSheet.js";
import { xeroxExtensionIssue } from "../../shared/productionRouting.js";
import { validSupplyId } from "./printing-workspace/workspace-write.mjs";

const departments = new Set(["roll", "box"]);
const shipmentPattern = /^RITM-(?:SUPPLY-[a-f\d-]{36}|(?:ROLL|BOX)-\d{1,16})$/i;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const number = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === "string" ? value.trim() : "";
const normalized = value => text(value).normalize("NFC").toUpperCase();
const articleKey = (value, market) => market === "OZON"
  ? normalized(value).replace(/\(OZ\)$/iu, "").trim() : normalized(value);
const machineKey = value => normalized(value).replace(/\s+/gu, " ");
const exactStore = value => /^[12]$/.test(text(value)) ? text(value) : "";
const blocked = reason => ({ status: "blocked", reason });

function partIdentity(shipment, department) {
  if (!departments.has(department) || !Array.isArray(shipment?.parts)) return null;
  const parts = shipment.parts.filter(part => part.department === department);
  const part = parts.length === 1 ? parts[0] : null;
  if (!number(part?.sheetId)) return null;
  const supplyId = `${part.documentId}:${part.sheetId}`;
  return validSupplyId(supplyId) ? { ...part, supplyId } : null;
}

export function catalogRouteSource(order, shipment) {
  if (!shipmentPattern.test(text(shipment?.id)) || order?.assemblyShipmentId !== shipment.id ||
      !text(order.rawUid) || !number(order.row) || !number(order.quantity) || !text(order.article)) return null;
  const department = { "roll-printing": "roll", "box-printing": "box" }[order.sourceId];
  const part = partIdentity(shipment, department);
  if (!part || part.documentId !== order.spreadsheetId || part.sheetId !== order.sheetId) return null;
  const uid = `${part.sheetId}::${order.rawUid}`;
  const rowId = `${uid}:${order.row}`;
  if (order.uid !== uid || (order.printingSupplyId && order.printingSupplyId !== part.supplyId) ||
      (order.printingPositionId && order.printingPositionId !== rowId)) return null;
  return {
    supplyId: part.supplyId, rowId, department, article: order.article, plan: order.quantity,
    assemblyPositionId: `${shipment.id}|${department === "box" ? `box:${part.sheetId}|` : ""}uid:${order.rawUid}|${order.article}`,
  };
}

function moveId(changeId, source) {
  const hash = createHash("sha256").update(JSON.stringify(["local-catalog-route", changeId.toLowerCase(), source.supplyId, source.rowId])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function confirmedAssembly(fact, source, shipment, market, store, allowReady) {
  return fact?.supplyId === shipment.id && fact.positionId === source.assemblyPositionId &&
    articleKey(fact.sku, market) === articleKey(source.article, market) && fact.market === market && fact.store === store &&
    fact.plan === source.plan && fact.active === true && fact.hasWork === false &&
    (fact.ready === false || (allowReady === true && fact.ready === true)) &&
    fact.packed === 0 && fact.sent === 0 && Array.isArray(fact.cartons) && fact.cartons.length === 0;
}

function confirmedPrinting(fact, source, before) {
  return normalized(fact?.article) === normalized(source.article) && fact.plan === source.plan &&
    Number.isSafeInteger(fact.expectedRevision) && fact.expectedRevision >= 0 && fact.hasWork === false &&
    machineKey(fact.machine) === machineKey(before.machine) && normalized(fact.extension) === normalized(before.printExtension);
}

function targetFields({ order, source, after, shipment, catalogEntries, preservePlan, quantity }) {
  const article = normalized(source.article);
  const lines = [{ article, quantity }];
  const entries = catalogEntries.filter(entry => exactStore(entry?.store) === after.store &&
    articleKey(entry.article, after.market) === articleKey(article, after.market)).map(entry => ({ ...entry, article }));
  const [details] = routeAssemblyCatalogLines(lines, entries, shipment.name, { stock: true });
  const xerox = details.department === "box" && machineKey(details.machine) === "XEROX" &&
    normalized(details.extension) === "X";
  const pending = xerox && source.department === "roll" && quantity === source.plan &&
    (!details.sheetsPerUnit || !details.stockMultiplicity) && entries.length === 1;
  const [route] = pending ? [details] : routeAssemblyCatalogLines(lines, entries, shipment.name);
  if (!route.department || route.issue || route.rollIssue ||
      (route.rounding && !(preservePlan && ((route.department === "roll" && number(route.rollMultiplicity)) ||
        (xerox && number(details.sheetsPerUnit) && number(details.stockMultiplicity))))) ||
      route.store !== after.store ||
      machineKey(route.machine) !== machineKey(after.machine) || normalized(route.extension) !== normalized(after.printExtension)) return null;
  const sourceSize = xerox && order.widthM > 0 && order.heightM > 0
    ? [order.widthM, order.heightM].map(n => Number((n * 100).toFixed(6))).join(" × ") : "";
  const size = details.stockDetails?.size || sourceSize;
  const [widthM, heightM] = size ? size.split(/[xх×]/iu).map(value => Number(value.replace(",", ".")) / 100) : [];
  const sheetsInProduct = details.sheetsPerUnit || (pending && number(order.sheetsInProduct) ? order.sheetsInProduct : null);
  const areaPerPiece = widthM > 0 && heightM > 0 && sheetsInProduct ? widthM * heightM * sheetsInProduct : null;
  const name = details.stockDetails?.name || order.productName || "";
  return {
    department: route.department,
    widthM: widthM || null,
    heightM: heightM || null,
    row: { article: source.article, plan: quantity, name, machine: route.machine, extension: route.extension || "",
      catalogStore: after.store, photo: details.photoUrl || order.photoUrl || "", size, sheetsInProduct,
      multiplicity: route.rollMultiplicity ?? route.xeroxMultiplicity ?? null, areaPerPiece,
      ...(pending && { layoutMultiplicityPending: true, layoutCheckPending: true }),
      layout: "unknown", printed: 0, cut: 0, ...(route.department === "roll" ? { rolls: [] } : { taken: 0 }),
    },
  };
}

function targetProjection(order, shipment, part, target, row) {
  const { department, widthM, heightM } = target;
  const { id, rawUid, article, plan, name, machine, extension, photo, sheetsInProduct, multiplicity, areaPerPiece, catalogStore } = row;
  return {
    sourceId: `${department}-printing`, sourceName: DEPARTMENTS[department].name,
    localD1: order.localD1 === true, sheetId: part.sheetId, spreadsheetId: part.documentId,
    sheetName: shipment.name, assemblyShipmentId: shipment.id,
    printingSupplyId: part.supplyId, printingPositionId: id,
    rawUid, uid: `${part.sheetId}::${rawUid}`, row: row.row, article, quantity: plan,
    machine, machineSource: "catalog", sourceMachine: machine, extension,
    productName: name, photoUrl: photo, workspaceLayout: "unknown", workspaceTaken: 0,
    widthM, heightM, sheetsInProduct, multiplicity, shop: catalogStore, shopCatalogStatus: "matched",
    ...(row.layoutMultiplicityPending && { layoutMultiplicityPending: true, layoutCheckPending: true }),
    plannedArea: areaPerPiece === null ? 0 : areaPerPiece * plan, areaKnown: areaPerPiece !== null,
    areaIssue: areaPerPiece === null ? "В справочнике не заполнен размер или листы на изделие." : null,
    printProgress: 0, cutProgress: 0, remainingPrint: plan,
    planningPrinted: 0, planningCut: 0, planningPhysicalUnits: false, productionTabComplete: false,
  };
}

// Every input is resolved by the caller from the current local source and its probes.
// Reusing the operation requires retaining the prepared target allocation with the intent.
export function planLocalCatalogRoute({ change, order, shipment, orders, catalogEntries, printingFact, assemblyFact, choice, allowReady = false, preservePlan = false }) {
  const source = catalogRouteSource(order, shipment);
  const { before, after } = change ?? {};
  if (!source || !before || !after || !uuid.test(text(change.id)) || !Array.isArray(orders) || !Array.isArray(catalogEntries))
    return blocked("position_unconfirmed");
  const market = shipmentMarketplace(shipment.name);
  const store = exactStore(shipment.catalogStores?.[normalized(source.article)] ?? order.shop);
  const namedStore = supplyCatalogShop(shipment.name);
  if (!market || market !== after.market || before.market !== market || !store || store !== after.store ||
      store !== before.store || (namedStore && namedStore !== store) || !text(after.id) || before.id !== after.id ||
      articleKey(before.article, market) !== articleKey(source.article, market) ||
      articleKey(after.article, market) !== articleKey(source.article, market))
    return blocked("catalog_identity_changed");
  if (machineDepartment(before.machine) !== source.department ||
      (source.department === "roll" && !text(before.printExtension)) ||
      xeroxExtensionIssue(source.department, before.machine, before.printExtension) ||
      machineKey(order.machine) !== machineKey(before.machine) || normalized(order.extension) !== normalized(before.printExtension))
    return blocked("source_route_changed");
  if (!confirmedPrinting(printingFact, source, before)) return blocked("printing_unconfirmed_or_started");
  if (!confirmedAssembly(assemblyFact, source, shipment, market, store, allowReady)) return blocked("assembly_unconfirmed_or_started");
  if (choice && (choice.sourceRevision !== printingFact.expectedRevision || choice.originalQuantity !== source.plan ||
      choice.from !== source.department || !number(choice.quantity))) return blocked("reviewed_position_changed");
  if (change.reapply && (!choice || choice.fromCode !== normalized(before.printExtension) ||
      choice.toCode !== normalized(after.printExtension) ||
      (choice.quantity === source.plan && machineKey(before.machine) === machineKey(after.machine) && choice.fromCode === choice.toCode)))
    return blocked("reviewed_position_changed");

  const target = targetFields({ order, source, after, shipment, catalogEntries, preservePlan: preservePlan && !choice,
    quantity: choice?.quantity ?? source.plan });
  if (target?.row.layoutMultiplicityPending && !choice && !change.reconcile) return blocked("target_route_unconfirmed");
  if (!target || (!choice && !change.reconcile && target.department === source.department)) return blocked("target_route_unconfirmed");
  const part = partIdentity(shipment, target.department);
  if (!part || (choice && (choice.to !== target.department || choice.targetSupplyId !== part.supplyId)))
    return blocked("target_part_unconfirmed");
  const targetOrders = orders.filter(row => row.assemblyShipmentId === shipment.id &&
    row.spreadsheetId === part.documentId && row.sheetId === part.sheetId && row.sourceId === `${target.department}-printing`);
  if (targetOrders.some(row => row !== order && (!number(row.row) || articleKey(row.article, market) === articleKey(source.article, market))))
    return blocked("target_position_conflict");
  if (orders.filter(row => row.assemblyShipmentId === shipment.id && row.sourceId === order.sourceId &&
      articleKey(row.article, market) === articleKey(source.article, market)).length !== 1) return blocked("source_position_conflict");
  const operationId = moveId(change.id, source);
  const row = Math.max(4, ...targetOrders.map(order => order.row)) + 1;
  if (!number(row)) return blocked("target_position_conflict");
  const rawUid = `ritm-${operationId}-1`;
  const id = `${part.sheetId}::${rawUid}:${row}`;
  const targetRow = { ...target.row, id, rawUid, row };
  const targetOrder = targetProjection(order, shipment, part, target, targetRow);
  const { assemblyPositionId, ...printingSource } = source;
  return {
    status: "ready", assemblyPositionId, projection: { targetOrder }, intent: {
      operationId, shipmentName: shipment.name, market, ...(choice && { reviewedPlan: choice.quantity }),
      ...(change.reconcile && !choice && { catalogPlan: source.plan }),
      source: { ...printingSource, expectedRevision: printingFact.expectedRevision,
        machine: printingFact.machine, extension: printingFact.extension },
      target: { department: target.department, supplyId: part.supplyId, row: targetRow },
    },
  };
}
