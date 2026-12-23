import { createHash } from "node:crypto";
import { applyStockRounding, planStockAddition } from "../../agent/stockPlanning.js";
import { normalizeMissingCatalogRoutes, requireMissingCatalogRoutes, routeAssemblyCatalogLines } from "../../agent/productionSupplies.js";
import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { ASSEMBLY_STOCK_ID } from "./assemblyStock.js";
import { stockCloseBatchInput } from "./stockCloseBatch.js";
import { awaitingLayoutLookup } from "./layout-workflow-store.js";
import { shipmentOrderFacts } from "./printing-workspace/shipment-progress.mjs";
import { parsePrintingCatalogSheets, parsePrintingCatalogSize } from "./localPrintingArea.js";
import { acceptCatalogGeometryRevision } from "./localSupplySizes.mjs";
import { reportGeometryReceipt } from "./localCatalogGeometryReport.mjs";

const stateKey = "localStockState";
const additionKind = "local-stock";
const closeKind = "local-stock-close";
const routeKind = "local-stock-route";
const routeReviewKind = "local-catalog-stock-review";
const stockSizeUpdatesStartKey = "localStockSizeUpdatesStartedAt";
const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const stockBatchDocument = /^ritm-stock-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const emptyRevision = 1735689600000;
const dayMs = 86400000;
const epsilon = 1e-8;
const departments = ["box", "roll"];
const listsByDestination = { warehouse: "Запасы склад", urgent: "Срочные 2 этаж" };
const bookIds = {
  box: { documentId: "1VWIy6t3cIJzTMHgtwkiZKUbzjHf1TBSDNV1TJSrUMaI", warehouse: 122063726, urgent: 1669332875 },
  roll: { documentId: "1vzLLRe7oi4IlvzIaWZd08dte7byCkqeXVAL4iSFqhOg", warehouse: 119710351, urgent: 805775441 },
};
const stockLists = departments.flatMap(department => Object.entries(listsByDestination).map(([destination, name]) => {
  const { documentId, [destination]: sheetId } = bookIds[department];
  return { department, destination, name, documentId, sheetId, id: `${documentId}:${sheetId}` };
}));
const articleKey = value => value.trim().normalize("NFC").toUpperCase().replace(/\(OZ\)$/u, "").trim();
const routeCode = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const routeMachine = value => routeCode(value).replace(/\s+/gu, " ");
const reviewKey = (article, shop, market = "OZON") => JSON.stringify([market, article, shop]);
const reviewedStockKey = (supplyId, rowId) => JSON.stringify([supplyId, rowId]);
const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isQty = value => Number.isSafeInteger(value) && value > 0;
const isFact = value => Number.isFinite(value) && value >= 0;
const validArticle = value => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120 &&
  !value.trim().startsWith("#") && !/[\x00-\x1f\x7f]/u.test(value);
const validUid = value => typeof value === "string" && value.length > 0 && value.length <= 240 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const activeOrders = list => list.orders.filter(order => !order.archived);
const nextStockRouteRow = list => Math.max(4, ...list.orders.map(order => order.row).filter(isQty)) + 1;
const at = revision => new Date(revision).toISOString();

export function isLocalRollStockSupply(supplyId) {
  return stockLists.some(list => list.department === "roll" && list.id === supplyId) ||
    (typeof supplyId === "string" && supplyId.endsWith(":1") && stockBatchDocument.test(supplyId.slice(0, -2)));
}

function baselineOrders(snapshot, department) {
  const source = snapshot?.value?.[department === "box" ? "stockBox" : "stockRoll"];
  const lists = stockLists.filter(list => list.department === department);
  if (source?.status !== "available" || source.workspaceReady !== true || !Array.isArray(source.orders) ||
      !Array.isArray(source.sheets) || source.sheets.length !== lists.length ||
      !lists.every(list => source.sheets.some(sheet => sheet.gid === list.sheetId && sheet.name === list.name))) return null;
  const orders = new Map(lists.map(list => [list.sheetId, []]));
  const seen = new Set();
  for (const order of source.orders) {
    const list = lists.find(entry => entry.sheetId === order?.sheetId);
    if (!list || order.spreadsheetId !== list.documentId || order.sheetName !== list.name ||
        order.sourceId !== `${department}-printing` || !validUid(order.rawUid)) return null;
    const keys = [`${list.sheetId}:uid:${order.rawUid}`];
    if (order.archived !== true) {
      if (!validArticle(order.article) || !isQty(order.quantity) || !Number.isSafeInteger(order.row) || order.row < 5 || order.row > 9999) return null;
      keys.push(`${list.sheetId}:row:${order.row}`, `${list.sheetId}:article:${articleKey(order.article)}`);
    }
    if (keys.some(key => seen.has(key))) return null;
    for (const key of keys) seen.add(key);
    orders.get(list.sheetId).push(order);
  }
  return orders;
}

// Historical Sheet facts are read only. New writes belong to this stand and
// retain the verified source UIDs even after completion.
async function loadLocalStockState(store, saved, seed) {
  if (saved && seed === undefined) return saved;
  let snapshot;
  if (seed === undefined) {
    snapshot = await store.snapshot("printing");
  } else {
    try { snapshot = JSON.parse(seed); } catch { /* Checked below. */ }
  }
  const confirmed = Object.fromEntries(departments.map(department => [department, baselineOrders(snapshot, department)]));
  if (seed !== undefined && (Object.values(confirmed).some(orders => !orders) ||
      !Number.isSafeInteger(snapshot?.at) || snapshot.at < emptyRevision || snapshot.at > store.now() + 60_000)) {
    throw new CloudError("local_stock_seed_invalid", "Не удалось подтвердить состав перенесённых запасов.", 503);
  }
  if (saved) {
    const imported = new Set(Array.isArray(snapshot.addedStockUids) ? snapshot.addedStockUids : []);
    let changed = false;
    const lists = saved.lists.map(list => {
      if (list.batchId) return list;
      const source = confirmed[list.department]?.get(list.sheetId) ?? [];
      const added = source.filter(order => !order.archived && imported.has(order.rawUid) && !list.orders.some(savedOrder =>
        savedOrder.rawUid === order.rawUid || !savedOrder.archived &&
        (savedOrder.row === order.row || articleKey(savedOrder.article) === articleKey(order.article))));
      if (!added.length) return list;
      changed = true;
      return { ...list, orders: [...list.orders, ...added] };
    });
    return changed ? { ...saved, lists, revision: Math.max(saved.revision + 1, snapshot.at) } : saved;
  }
  return {
    revision: Math.max(emptyRevision, Number.isSafeInteger(snapshot?.at) && snapshot.at <= store.now() ? snapshot.at : 0),
    lists: stockLists.map(list => ({
      ...list,
      baselineConfirmed: confirmed[list.department] !== null,
      orders: confirmed[list.department]?.get(list.sheetId) || [],
    })),
  };
}

export async function readLocalStockLists(store, department, seed, { includeRouteFacts = false } = {}) {
  const state = await loadLocalStockState(store, await store.readMeta(stateKey), seed);
  const departmentLists = state.lists.filter(list => list.department === department);
  const datedReceipts = new Map();
  if (departmentLists.some(list => list.batchId && !list.createdAt)) {
    for (const receipt of await store.readOperationsByKind(additionKind)) {
      if (operationId.test(receipt.id ?? "") && receipt.operation?.status === "verified" &&
          receipt.operation.id === receipt.id && receipt.operation.updatedAt === receipt.date &&
          Number.isFinite(Date.parse(receipt.date))) {
        datedReceipts.set(receipt.id.toLowerCase(), new Date(receipt.date).toISOString());
      }
    }
  }
  return {
    sourceRevision: state.revision,
    lists: departmentLists.map(list => ({
      id: list.id, name: list.name, department, destination: list.destination, kind: "stock", market: "OZON",
      ...(list.batchId && { stockRevision: list.stockRevision, createdAt: list.createdAt ?? datedReceipts.get(list.batchId) }),
      ...(includeRouteFacts && { baselineConfirmed: list.baselineConfirmed,
        nextRouteRow: nextStockRouteRow(list) }),
      orders: activeOrders(list),
      archivedUids: list.orders.filter(order => order.archived).map(order => order.rawUid),
    })),
  };
}

export async function localStockPlanRevision(store) {
  return (await store.readMeta(stateKey))?.revision ?? 0;
}

export async function readLocalStockPlans(store, seed, { includeConfirmedLists = false } = {}) {
  const saved = await store.readMeta(stateKey);
  const state = await loadLocalStockState(store, saved, seed);
  const report = { stockPlanRevision: saved?.revision ?? 0 };
  for (const department of departments) {
    const departmentLists = state.lists.filter(list => list.department === department);
    const baseline = departmentLists.filter(list => !list.batchId);
    const workspaceReady = baseline.length === 2 && baseline.every(list => list.baselineConfirmed);
    const lists = workspaceReady ? departmentLists : departmentLists.filter(list => list.batchId || list.baselineConfirmed);
    if (workspaceReady || (includeConfirmedLists && lists.length)) {
      report[department === "box" ? "stockBox" : "stockRoll"] = {
        status: "available", workspaceReady,
        sheets: lists.map(list => ({ gid: list.sheetId, name: list.name })),
        orders: lists.flatMap(activeOrders),
      };
    }
  }
  return report;
}

function stockInput(input, bindings) {
  if (!Object.hasOwn(listsByDestination, input?.destination) || !Array.isArray(input.lines) || !input.lines.length ||
      input.lines.length > 500 || input.lines.some(line => !validArticle(line?.article) || !isQty(line.quantity)))
    throw new CloudError("local_stock_input_invalid", "Укажите назначение, артикулы и целое количество в каждой строке.", 400);
  if (input.lines.some(line => line.urgent !== undefined && typeof line.urgent !== "boolean"))
    throw new CloudError("local_stock_priority_invalid", "Укажите срочность артикула с помощью переключателя.", 400);
  const lines = input.lines.map(({ article, quantity, urgent }) => ({
    article: articleKey(article), quantity, ...(urgent !== undefined && { urgent }),
  }));
  if (bindings.RITM_LOCAL_LAYOUTS !== "true" && input.manualRoutes !== undefined)
    throw new CloudError("missing_catalog_route_unavailable", "Ручной выбор доступен при подключённом участке «Макеты».", 409);
  const manualRoutes = normalizeMissingCatalogRoutes(input.manualRoutes, lines);
  return { destination: input.destination, lines, ...(manualRoutes.length && { manualRoutes }) };
}

async function readStockCatalog(bindings, articles, fetcher, {
  readCatalog = readAssemblyProductionCatalog, allowWb = articles, savedWb = [], includeSizeEdits = false,
} = {}) {
  async function index(market, keys) {
    const matches = new Map(), requested = new Set(keys);
    for (let offset = 0; offset < keys.length; offset += 500) {
      const entries = await readCatalog(bindings, market, keys.slice(offset, offset + 500), fetcher,
        { includePhotos: true, includeProductDetails: true, ...(includeSizeEdits && { includeSizeEdits: true }) });
      for (const entry of entries) {
        if (!validArticle(entry?.article)) continue;
        const key = articleKey(entry.article);
        if (!requested.has(key) || market === "WB" && routeCode(entry.article) !== key) continue;
        if (!matches.has(key)) matches.set(key, []);
        matches.get(key).push({ ...entry, article: key, ...(market === "WB" && { catalogMarket: "WB" }) });
      }
    }
    return matches;
  }
  const ozon = await index("OZON", articles);
  const wb = await index("WB", [...new Set([...savedWb, ...allowWb.filter(article => !ozon.has(article))])]);
  return { ozon, wb };
}

async function stockPlan(input, bindings, fetcher) {
  const priorities = new Map();
  for (const { article, urgent } of input.lines) {
    if (urgent === undefined) continue;
    if (priorities.has(article) && priorities.get(article) !== urgent) {
      throw new CloudError("local_stock_priority_conflict", `У артикула «${article}» указана разная срочность.`, 400);
    }
    priorities.set(article, urgent);
  }
  const articles = [...new Set(input.lines.map(line => articleKey(line.article)))];
  const { ozon, wb } = await readStockCatalog(bindings, articles, fetcher);
  const catalog = articles.flatMap(article => ozon.get(article) ?? wb.get(article) ?? []);
  const manualRoutes = bindings.RITM_LOCAL_LAYOUTS === "true" ? input.manualRoutes || [] : undefined;
  const details = routeAssemblyCatalogLines(input.lines, catalog, "OZON", { stock: true, manualRoutes });
  const awaitingLayout = await awaitingLayoutLookup(bindings, details);
  try {
    const plan = planStockAddition({ ...input, existing: { roll: [], box: [] }, catalog, awaitingLayout, manualRoutes });
    if (!priorities.size) return plan;
    return {
      ...plan,
      changes: plan.changes.map(change => {
        const key = articleKey(change.article);
        return priorities.has(key) ? { ...change, urgent: priorities.get(key) } : change;
      }),
      fingerprint: fingerprint([plan.fingerprint, [...priorities].sort(([a], [b]) => a.localeCompare(b, "en"))]),
    };
  } catch (error) {
    throw new CloudError("local_stock_plan_invalid", error.message, 409);
  }
}

export function previewLocalStocks(input, bindings, fetcher) {
  return stockPlan(stockInput(input, bindings), bindings, fetcher);
}

function stockDimensions(size, sheets, quantity) {
  const [width, height] = (size || "").split(/[xх×]/iu).map(value => Number(value.trim().replace(",", ".")) / 100);
  const widthM = Number.isFinite(width) && width > 0 ? width : null;
  const heightM = Number.isFinite(height) && height > 0 ? height : null;
  const plannedArea = widthM * heightM * sheets * quantity;
  const areaKnown = widthM !== null && heightM !== null && isQty(sheets) && Number.isFinite(plannedArea) && plannedArea > 0;
  return { widthM, heightM, areaKnown, plannedArea: areaKnown ? plannedArea : 0 };
}

function stockSizeLabel(order) {
  return order.widthM > 0 && order.heightM > 0 ? `${+(order.widthM * 100).toFixed(3)} × ${+(order.heightM * 100).toFixed(3)}` : "";
}

function newOrder(list, change, row, uid) {
  const details = change.stockDetails || {};
  return {
    rawUid: uid, row, article: change.article, quantity: change.newQuantity,
    stockDestination: list.destination,
    ...(typeof change.urgent === "boolean" && { urgent: change.urgent }),
    ...(change.catalogMarket === "WB" && { catalogMarket: "WB" }),
    spreadsheetId: list.documentId, sheetId: list.sheetId, sheetName: list.name, sourceId: `${list.department}-printing`,
    productName: details.name || "", photoUrl: change.photoUrl || "", machine: change.machine,
    extension: change.extension, shop: change.store || "", shopCatalogStatus: change.store ? "matched" : "missing",
    sheetsInProduct: change.sheetsPerUnit, multiplicity: change.stockMultiplicity,
    ...(change.layoutCheckPending === true && { layoutCheckPending: true }),
    ...(change.catalogMissing === true && { catalogMissing: true }),
    ...(change.layoutMultiplicityPending === true && { layoutMultiplicityPending: true }),
    ...stockDimensions(details.size, change.sheetsPerUnit, change.newQuantity),
    planningPrinted: 0, planningCut: 0, planningPhysicalUnits: false,
    printProgress: 0, cutProgress: 0, workspaceTaken: 0,
    ...(list.department === "roll" && { workspaceRolls: [], workspaceCutEmployee: "" }),
  };
}

export async function createLocalStocks(body, bindings, store, fetcher, manager) {
  if (!operationId.test(body?.operationId || "") || typeof body.expectedFingerprint !== "string")
    throw new CloudError("local_stock_write_invalid", "Проверьте список перед добавлением.", 400);
  const input = stockInput(body.input, bindings);
  const choices = body.input.rounding ?? [];
  const hash = fingerprint([input, body.expectedFingerprint, choices]);
  return store.withScope(async scope => {
    const prior = scope.operations.get(`${additionKind}:${body.operationId}`)?.value;
    if (prior) {
      if (prior.hash !== hash) throw new CloudError("local_stock_conflict", "Этот номер уже использован для другого списка.", 409);
      return { operation: prior.operation };
    }
    const state = await loadLocalStockState(store, scope.meta(stateKey), bindings.RITM_LOCAL_STOCK_SEED);
    let preview;
    try {
      preview = await stockPlan(input, bindings, fetcher);
    } catch (error) {
      if (error.code === "production_routing_changed") return { notSaved: true, message: error.message };
      throw error;
    }
    if (preview.fingerprint !== body.expectedFingerprint)
      return { notSaved: true, message: "Распределение изменилось. Проверьте список заново." };
    let changes;
    try {
      requireMissingCatalogRoutes(preview.changes);
      changes = applyStockRounding(preview.changes, choices).filter(change => change.action !== "skip");
    } catch (error) {
      return { notSaved: true, message: error.message };
    }
    if (!changes.length) return { notSaved: true, message: "В списке нет подтверждённых позиций для добавления." };
    const batchNumber = (state.batchNumber ?? 0) + 1;
    const batchId = body.operationId.toLowerCase();
    if (state.lists.some(list => list.batchId === batchId))
      throw new CloudError("local_stock_conflict", "Этот номер уже использован для другого списка.", 409);
    const batchName = `${listsByDestination[input.destination]} · Заявка №${batchNumber}`;
    const documentId = `ritm-stock-${batchId}`;
    const revision = Math.max(state.revision + 1, store.now());
    const added = [];
    for (const department of departments) {
      const plan = changes.filter(change => change.department === department);
      if (!plan.length) continue;
      const sheetId = department === "roll" ? 1 : 2;
      const list = { id: `${documentId}:${sheetId}`, department, destination: input.destination,
        name: batchName, documentId, sheetId, batchId, assemblyQueue: true, stockRevision: revision, createdAt: at(revision),
        baselineConfirmed: true, orders: [] };
      list.orders = plan.map((change, index) => {
        const uid = crypto.randomUUID();
        added.push({ uid, quantity: change.quantity, article: change.article, department, destination: list.destination,
          ...(typeof change.urgent === "boolean" && { urgent: change.urgent }) });
        return newOrder(list, change, index + 5, uid);
      });
      state.lists.push(list);
    }
    state.batchNumber = batchNumber;
    state.revision = revision;
    const operation = { id: body.operationId, status: "verified", updatedAt: at(state.revision), batchName };
    scope.meta(stateKey, state);
    scope.putOperation(additionKind, { id: body.operationId, hash, operation, manager, added, date: operation.updatedAt });
    if (bindings.RITM_LOCAL_LAYOUTS === "true") scope.putOperation("layout-intake", {
      id: `stock:${body.operationId}`, sourceKind: "stock", sourceId: body.operationId, sourceName: batchName, status: "pending",
    });
    scope.log("stock", `Локальные запасы. Добавлено позиций: ${added.length}.`, body.operationId);
    return { operation };
  }, { waitMs: 3000 });
}

async function printingFacts(service) {
  try {
    const response = await service?.fetch("https://ritm-print-state.internal/positions");
    if (!response?.ok) return null;
    const { positions } = await response.json();
    if (!Array.isArray(positions) || positions.length > 25_000) return null;
    const byId = new Map();
    for (const row of positions) {
      const key = `${row.supplyId}:${row.rawUid || row.rowId}`;
      byId.set(key, byId.has(key) ? null : row);
    }
    return byId;
  } catch {
    return null;
  }
}

function targetStockList(state, source, department) {
  const existing = state.lists.find(list => list.department === department &&
    list.destination === source.destination && list.batchId === source.batchId);
  if (existing || !source.batchId) return existing;
  const sheetId = department === "roll" ? 1 : 2;
  return { ...source, id: `${source.documentId}:${sheetId}`, sheetId, department, orders: [] };
}

function projectStockRoute(state, receipt, now) {
  const { intent, targetList, order } = receipt;
  const from = state.lists.find(list => list.id === intent.source.supplyId);
  const source = from && activeOrders(from).find(item => item.rawUid === intent.source.rawUid);
  const to = state.lists.find(list => list.id === targetList.id) ?? { ...targetList, orders: [] };
  const sameList = from === to;
  if (!source || source.article !== order.article || source.quantity !== intent.source.plan ||
      to.orders.some(item => (!sameList || item !== source) &&
        (item.rawUid === order.rawUid || (!item.archived && articleKey(item.article) === articleKey(order.article))))) {
    throw new CloudError("local_stock_route_changed", "Нужно сверить состав запаса после переноса.", 409);
  }
  if (sameList) to.orders[to.orders.indexOf(source)] = order;
  else {
    source.archived = true;
    to.orders.push(order);
  }
  if (!state.lists.includes(to)) state.lists.push(to);
  state.revision = Math.max(state.revision + 1, now);
  for (const list of [from, to]) if (list.batchId) list.stockRevision = state.revision;
}

function catalogStockReviews(operations) {
  const reviews = new Map(), exactReviews = new Map(), articles = new Set();
  for (const { kind, value } of operations.values()) {
    const after = value.after;
    if (kind !== routeReviewKind || !["OZON", "WB"].includes(after?.market) || !validArticle(after.article) ||
        !["1", "2"].includes(after.store) || !Array.isArray(value.choices)) continue;
    const article = articleKey(after.article);
    const key = reviewKey(article, after.store, after.market);
    if (value.reapply) {
      const selected = exactReviews.get(key) ?? new Map();
      for (const choice of value.choices) selected.set(reviewedStockKey(choice.sourceSupplyId, choice.sourceRowId), value);
      exactReviews.set(key, selected);
    } else {
      reviews.set(key, value);
      exactReviews.delete(key);
    }
    articles.add(article);
  }
  return { reviews, exactReviews, articles };
}

function reviewedStockRoute(review, choice, { list, order, position }) {
  return choice?.kind === "stock" && choice.sourceSupplyId === list.id && choice.sourceRowId === position.rowId &&
    choice.from === list.department && choice.fromCode === routeCode(order.extension) &&
    choice.toCode === routeCode(review.after.printExtension) && choice.originalQuantity === order.quantity &&
    (!review.reapply || (review.before && stockGeometryRouteMatches(order, review.before) &&
      (choice.quantity !== order.quantity || !stockGeometryRouteMatches(order, review.after)))) &&
    isQty(choice.quantity) && Number.isSafeInteger(choice.sourceRevision) && choice.sourceRevision >= 0;
}

function reviewedRouteId(review, sourceTargetFingerprint, retries) {
  const hash = fingerprint([routeReviewKind, review.changeId ?? review.id, sourceTargetFingerprint, retries]);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function stockGeometryRouteMatches(order, entry) {
  return routeMachine(entry.machine) === routeMachine(order.machine) && routeCode(entry.printExtension) === routeCode(order.extension);
}

function resolveMissingStockCard(list, order, entries) {
  if (order.catalogMissing !== true) return null;
  const candidates = entries.filter(entry => !order.shop || entry.store === order.shop);
  if (candidates.length !== 1 || !stockGeometryRouteMatches(order, candidates[0])) return null;
  const [change] = routeAssemblyCatalogLines([{ article: articleKey(order.article), quantity: order.quantity }],
    candidates, "OZON", { stock: true });
  if (change.department !== list.department || !["1", "2"].includes(change.store)) return null;
  const { catalogMissing: _missing, ...existing } = order;
  const sheetsInProduct = isQty(order.sheetsInProduct) ? order.sheetsInProduct : change.sheetsPerUnit;
  const multiplicity = isQty(order.multiplicity) ? order.multiplicity : change.stockMultiplicity;
  if (list.department === "box" && routeMachine(order.machine) === "XEROX" &&
      (!isQty(sheetsInProduct) || !isQty(multiplicity) || BigInt(order.quantity) * BigInt(sheetsInProduct) % BigInt(multiplicity) !== 0n)) return null;
  return {
    ...existing, shop: change.store, shopCatalogStatus: "matched",
    ...(change.catalogMarket === "WB" && { catalogMarket: "WB" }),
    productName: change.stockDetails.name || order.productName,
    photoUrl: change.photoUrl || order.photoUrl, sheetsInProduct, multiplicity,
    ...(!order.areaKnown && stockDimensions(stockSizeLabel(order) || change.stockDetails.size, sheetsInProduct, order.quantity)),
  };
}

function changedStockDimensions(order, entries, startedAt, now, confirmed, report) {
  const shop = String(order.shop ?? "").trim();
  if (!["1", "2"].includes(shop) || !report && (order.shopCatalogStatus !== "matched" || !isQty(order.sheetsInProduct))) return null;
  const matches = entries.filter(entry => entry.store === shop && articleKey(entry.article) === articleKey(order.article));
  if (matches.length !== 1) return null;
  const [entry] = matches;
  const editedAt = Date.parse(entry.sizeEditedAt);
  if ((!confirmed && !(editedAt > startedAt && editedAt <= now)) || !report && !stockGeometryRouteMatches(order, entry)) return null;
  const size = parsePrintingCatalogSize(entry.size);
  const sheetsInProduct = parsePrintingCatalogSheets(entry.sheetsPerUnit);
  if (!size || sheetsInProduct === null) return null;
  const { widthM, heightM } = size;
  const plannedArea = widthM * heightM * sheetsInProduct * order.quantity;
  if (!Number.isFinite(plannedArea) || plannedArea <= 0 || plannedArea > Number.MAX_SAFE_INTEGER ||
      widthM === order.widthM && heightM === order.heightM && sheetsInProduct === order.sheetsInProduct) return null;
  return { widthM, heightM, sheetsInProduct, plannedArea, areaKnown: true };
}

export async function runLocalStockRoutes(bindings, store, {
  fetcher = fetch, sendPrinting, readCatalog = readAssemblyProductionCatalog, reviewOnly = false, catalogCard, report,
} = {}) {
  return store.withScope(async scope => {
    if (!acceptCatalogGeometryRevision(scope, catalogCard)) {
      report?.partial();
      return { applied: 0 };
    }
    const state = await loadLocalStockState(store, scope.meta(stateKey), bindings.RITM_LOCAL_STOCK_SEED);
    const now = store.now();
    const savedStart = scope.meta(stockSizeUpdatesStartKey);
    const stockSizeUpdatesStartedAt = savedStart ?? now;
    if (savedStart == null) {
      // Only a size edit saved after this feature starts can update an existing order.
      scope.meta(stockSizeUpdatesStartKey, now);
      await scope.checkpoint();
    }
    let applied = 0;
    async function settle(receipt, result) {
      if (result?.operationId !== receipt.id || typeof result.status !== "string" ||
          result.status === "operation-conflict") {
        throw new CloudError("local_stock_route_unconfirmed", "Печать не подтвердила перенос запаса.", 503);
      }
      const moved = result.status === "applied" || result.status === "already-applied";
      if (moved) {
        const sameList = receipt.intent.source.supplyId === receipt.intent.target.supplyId;
        const targetRowId = sameList ? receipt.intent.source.rowId : receipt.intent.target.row.id;
        if (result.targetRowId !== targetRowId)
          throw new CloudError("local_stock_route_unconfirmed", "Печать вернула другой артикул запаса.", 503);
        projectStockRoute(state, receipt, store.now());
        scope.meta(stateKey, state);
        const description = receipt.intent.catalogBackfill ? `Карточка запаса ${receipt.order.article} обновлена по справочнику.`
          : receipt.intent.geometryOnly ? `Размер запаса ${receipt.order.article} обновлён по справочнику.`
          : sameList ? `Маршрут печати запаса ${receipt.order.article} обновлён.`
            : `Запас ${receipt.order.article} перенесён на другой участок.`;
        scope.log("stock", description, receipt.id);
        applied++;
      }
      scope.putOperation(routeKind, { ...receipt, status: moved ? "applied" : "blocked", outcome: result.status });
      await scope.checkpoint();
      if (report && receipt.catalogEditRevision === catalogCard.editRevision) {
        reportGeometryReceipt(report, "stock", { ...receipt.intent.source, title: receipt.intent.shipmentName }, result.status);
      }
    }

    for (const { kind, value } of scope.operations.values()) {
      if (kind !== routeKind || value.status !== "pending") continue;
      if (catalogCard && ((value.intent.target.row.catalogMarket || "OZON") !== catalogCard.market ||
          value.intent.target.row.store !== catalogCard.store ||
          articleKey(value.intent.source.article) !== articleKey(catalogCard.article))) continue;
      if (report && !report.hasTime()) return { applied };
      const { result } = await sendPrinting(bindings, "route-cancel", { intent: value.intent });
      await settle(value, result);
    }

    if (report && !report.hasTime()) return { applied };
    const positions = report ? null : await printingFacts(bindings.RITM_LOCAL_PRINTING_STATE);
    if (!report && !positions) return { applied };
    const candidates = state.lists.filter(list => list.baselineConfirmed).flatMap(list => activeOrders(list).flatMap(order => {
      if (catalogCard && (catalogCard.market !== (order.catalogMarket || "OZON") || catalogCard.store !== order.shop ||
          articleKey(catalogCard.article) !== articleKey(order.article))) return [];
      if (report) return [{ list, order, position: null }];
      const position = positions.get(`${list.id}:${order.rawUid}`);
      return position?.department === list.department && position.article === order.article &&
        position.plan === order.quantity && position.printed === 0 && position.cut === 0 && !position.taken &&
        validUid(order.rawUid) && validArticle(order.article) && isQty(order.quantity) ? [{ list, order, position }] : [];
    }));
    const { reviews, exactReviews, articles: reviewedArticles } = catalogStockReviews(scope.operations);
    const articles = [...new Set(candidates.map(({ order }) => articleKey(order.article)))];
    const catalogs = !catalogCard && await readStockCatalog(bindings, articles, fetcher, {
      readCatalog, includeSizeEdits: true,
      allowWb: candidates.filter(({ order }) => order.catalogMissing === true).map(({ order }) => articleKey(order.article)),
      savedWb: candidates.filter(({ order }) => order.catalogMarket === "WB").map(({ order }) => articleKey(order.article)),
    });
    for (const candidate of candidates) {
      if (report && !report.hasTime()) return { applied };
      const { list, order } = candidate;
      let { position } = candidate;
      const article = articleKey(order.article), shop = String(order.shop ?? "").trim();
      const entries = catalogCard ? [catalogCard] : ((order.catalogMarket === "WB" ? catalogs.wb.get(article)
        : catalogs.ozon.get(article) ?? (order.catalogMissing === true ? catalogs.wb.get(article) : null)) ?? []);
      const key = reviewKey(article, shop, order.catalogMarket);
      const pendingReview = !position || catalogCard ? null :
        exactReviews.get(key)?.get(reviewedStockKey(list.id, position.rowId)) ?? reviews.get(key);
      const choice = pendingReview?.choices.find(item => item.sourceSupplyId === list.id && item.sourceRowId === position.rowId);
      const review = pendingReview && reviewedStockRoute(pendingReview, choice, candidate) ? pendingReview : null;
      const geometry = review ? null : changedStockDimensions(order, entries, stockSizeUpdatesStartedAt, now, Boolean(catalogCard), report);
      const catalogBackfill = !catalogCard && !pendingReview && resolveMissingStockCard(list, order, entries);
      let fact, job;
      if (report && geometry) {
        if (!validUid(order.rawUid) || !validArticle(order.article) || !isQty(order.quantity)) {
          report.partial();
          continue;
        }
        ({ source: fact } = await sendPrinting(bindings, "route-probe", {
          source: { supplyId: list.id, rawUid: order.rawUid, kind: "stock" },
        }));
        if (!fact || fact.department !== list.department || fact.article !== order.article ||
            fact.rawUid !== order.rawUid || fact.catalogStore !== shop || !validUid(fact.rowId)) {
          report.partial();
          continue;
        }
        position = fact;
        job = { supplyId: list.id, rowId: fact.rowId, title: fact.listName, department: list.department, article: fact.article };
        if (fact.hasWork === true) {
          report.add("stock", job, "started", "work-exists");
          continue;
        }
        const routeMatches = stockGeometryRouteMatches(order, catalogCard);
        if (!routeMatches ||
            order.shopCatalogStatus !== "matched" || !isQty(order.sheetsInProduct)) {
          report.add("stock", job, "blocked", !routeMatches ? "route-changed" : "position-unconfirmed");
          continue;
        }
      }
      if (!geometry && !catalogBackfill && (catalogCard || pendingReview && !review || reviewOnly && !review || !shop && reviewedArticles.has(article))) continue;
      const catalog = review ? entries.filter(entry => entry.store === shop)
        .map(entry => ({ ...entry, article: order.article.trim().normalize("NFC").toUpperCase() })) : entries;
      const quantity = review ? choice.quantity : order.quantity;
      const change = geometry || catalogBackfill ? null : planStockAddition({
        destination: list.destination, lines: [{ article: order.article, quantity }],
        existing: { box: [], roll: [] }, catalog,
      }).changes[0];
      if (change && (change.action !== "insert" || change.rounding || change.newQuantity !== quantity)) continue;
      const department = change?.department ?? list.department;
      const sameList = department === list.department;
      if (change && !review && sameList) continue;
      if (review && (choice.to !== change.department || change.store !== shop ||
          routeMachine(change.machine) !== routeMachine(review.after.machine) ||
          routeCode(change.extension) !== routeCode(review.after.printExtension))) continue;
      const target = targetStockList(state, list, department);
      if (!target?.baselineConfirmed || target.name !== list.name || (review && target.id !== choice.targetSupplyId) ||
          target.orders.some(item => (!sameList || item !== order) &&
            (item.rawUid === order.rawUid || (!item.archived && articleKey(item.article) === article)))) {
        if (job) report.add("stock", job, "blocked", "position-unconfirmed");
        continue;
      }
      const row = sameList ? order.row : nextStockRouteRow(target);
      if (!Number.isSafeInteger(row) || row < 5 || row > 9999) {
        if (job) report.add("stock", job, "blocked", "position-unconfirmed");
        continue;
      }
      if (job && !report.hasTime()) return { applied };
      if (!fact) ({ source: fact } = await sendPrinting(bindings, "route-probe", {
        source: { supplyId: list.id, rowId: position.rowId, kind: "stock" },
      }));
      if (fact?.hasWork !== false || fact.rawUid !== order.rawUid || fact.article !== order.article ||
          fact.plan !== order.quantity) {
        if (job) report.add("stock", job, "blocked", "position-unconfirmed");
        continue;
      }
      if (review ? fact.expectedRevision !== choice.sourceRevision || routeMachine(fact.machine) !== routeMachine(order.machine) ||
          routeCode(fact.extension) !== routeCode(order.extension)
        : fact.machine !== order.machine || fact.extension !== (order.extension ?? "")) {
        if (job) report.add("stock", job, "blocked", "route-changed");
        continue;
      }
      const updateSheets = Boolean(geometry && geometry.sheetsInProduct !== order.sheetsInProduct);
      if (geometry && (fact.stockGeometrySupported !== true || fact.catalogStore !== shop ||
          updateSheets && fact.stockGeometrySheetsSupported !== true)) {
        if (job) report.add("stock", job, "blocked", "position-unconfirmed");
        continue;
      }
      const createdAt = target.createdAt ?? list.createdAt ?? fact.createdAt;
      const next = geometry ? { ...order, ...geometry } : catalogBackfill ||
        newOrder(target, { ...change, ...(order.catalogMarket === "WB" && { catalogMarket: "WB" }), article: order.article, urgent: order.urgent }, row, order.rawUid);
      const intent = { kind: "stock", shipmentName: list.name, market: "OZON", destination: list.destination,
        ...(review && { reviewedPlan: quantity }),
        ...(geometry && { geometryOnly: true }),
        ...(catalogBackfill && { catalogBackfill: true }),
        ...(updateSheets && { updateSheets: true }),
        source: { supplyId: list.id, department: list.department, rowId: position.rowId, rawUid: order.rawUid,
          article: order.article, plan: order.quantity, expectedRevision: fact.expectedRevision,
          machine: fact.machine, extension: fact.extension, ...(geometry && { catalogStore: shop }) },
        target: { supplyId: target.id, department: target.department, list: { createdAt },
          row: { id: geometry || catalogBackfill ? position.rowId : next.rawUid, rawUid: next.rawUid, article: next.article, plan: next.quantity,
            name: next.productName, photo: next.photoUrl, machine: next.machine, extension: next.extension,
            store: next.shop, sheetsInProduct: next.sheetsInProduct, multiplicity: next.multiplicity,
            ...(next.catalogMarket === "WB" && { catalogMarket: "WB" }),
            ...(typeof next.urgent === "boolean" && { urgent: next.urgent }),
            size: stockSizeLabel(next),
            plannedArea: next.plannedArea } },
      };
      const routeFingerprint = fingerprint([intent.source, intent.target]);
      const reviewChangeId = review && (review.changeId ?? review.id);
      const previous = [...scope.operations.values()].filter(entry => entry.kind === routeKind &&
        entry.value.status === "blocked" && (!review || entry.value.reviewChangeId === reviewChangeId) &&
        fingerprint([entry.value.intent.source, entry.value.intent.target]) === routeFingerprint);
      if (previous.some(entry => entry.value.outcome !== "cancelled")) {
        if (job) reportGeometryReceipt(report, "stock", job, previous.find(entry => entry.value.outcome !== "cancelled").value.outcome);
        continue;
      }
      const id = review ? reviewedRouteId(review, routeFingerprint, previous.length) : crypto.randomUUID();
      intent.operationId = id;
      const { orders: _orders, ...listMetadata } = target;
      const receipt = { id, intent, targetList: { ...listMetadata, createdAt }, order: next, status: "pending",
        ...(job && { catalogEditRevision: catalogCard.editRevision }),
        ...(reviewChangeId && { reviewChangeId }) };
      scope.putOperation(routeKind, receipt);
      await scope.checkpoint();
      const { result } = await sendPrinting(bindings, "route-apply", { intent });
      await settle(receipt, result);
    }
    return { applied };
  }, { waitMs: 1000 });
}

function stockTask(list, order, positions) {
  const { rawUid: uid, article, quantity } = order;
  const prefix = list.batchId ? `local-stock:${list.batchId}` : "sheet";
  const id = `${prefix}:${list.department}:${list.destination}:${order.row}:${fingerprint([list.sheetId, uid, article, quantity])}`;
  const position = positions?.get(`${list.id}:${uid}`);
  const matches = position?.department === list.department && position.article === article && position.plan === quantity;
  const facts = list.baselineConfirmed && !position ? shipmentOrderFacts(order) : { printed: null, cut: null };
  const phase = value => !isFact(value) ? "unknown" : value >= quantity - epsilon ? "done" : value > 0 ? "partial" : "not_started";
  const print = phase(matches ? position.printed : facts.printed);
  const cut = phase(matches ? position.cut : facts.cut);
  return { id, uid, article, quantity, department: list.department, destination: list.destination, print, cut,
    ...(list.batchId && { batchName: list.name }),
    ...(typeof order.urgent === "boolean" && { urgent: order.urgent }),
    ...(matches && { confirmed: print === "done" && cut === "done" }) };
}

export function assemblyQueueRows(lists, positions) {
  const items = [], seen = new Set();
  for (const list of lists) {
    if (list.destination !== "warehouse" || !list.batchId) continue;
    for (const order of list.orders) {
      if (order.archived && !order.closedAt) continue;
      const { rawUid, article, quantity } = order;
      const id = list.batchId + ":" + rawUid;
      if (!validUid(rawUid) || seen.has(id) || !validArticle(article) || !isQty(quantity) ||
          !departments.includes(list.department))
        throw new CloudError("assembly_stock_invalid", "Проверьте строки заявок на склад.", 409);
      seen.add(id);
      const fact = positions.get(list.id + ":" + rawUid);
      const match = fact && fact.department === list.department && fact.article === article && fact.plan === quantity;
      const count = key => match && isFact(fact[key]) ? Math.min(quantity, Math.floor(fact[key])) : null;
      items.push({ id, batch: list.batchId, title: list.name, created: list.createdAt || "",
        sku: article, market: order.catalogMarket || "OZON", store: String(order.shop || ""),
        department: list.department, plan: quantity, name: order.productName || article,
        printed: count("printed"), cut: count("cut"), legacy: !list.assemblyQueue && order.assemblyQueue !== true });
    }
  }
  return items;
}

export async function readAssemblyQueue(store, service, seed) {
  const [state, positions] = await Promise.all([
    store.readMeta(stateKey).then(saved => loadLocalStockState(store, saved, seed)),
    printingFacts(service),
  ]);
  if (!positions) throw new CloudError("assembly_stock_unavailable", "Нет связи с Печатью.", 503);
  return { ok: true, items: assemblyQueueRows(state.lists, positions) };
}

export async function readLocalForecastStocks(store, service, seed) {
  const [state, positions] = await Promise.all([
    store.readMeta(stateKey).then(saved => loadLocalStockState(store, saved, seed)),
    printingFacts(service),
  ]);
  const warehouse = state.lists.filter(list => list.destination === "warehouse");
  const baseline = warehouse.filter(list => !list.batchId);
  if (!positions || baseline.length !== departments.length || baseline.some(list => !list.baselineConfirmed))
    throw new CloudError("assembly_stock_unavailable", "Запасы для сборки: состав или журнал местной Печати пока не подтверждён.", 503);
  const items = [];
  const seen = new Set();
  for (const list of warehouse) {
    for (const order of list.orders) {
      if (order.archived && !order.closedAt) continue;
      const { rawUid: uid, article, quantity, row } = order;
      const { department, documentId, sheetId } = list;
      const positionId = `${ASSEMBLY_STOCK_ID}|uid:${department}:${documentId}:${sheetId}:${uid}|${article}`;
      if (!validUid(uid) || !validArticle(article) || !isQty(quantity) || !Number.isSafeInteger(row) ||
          row < 5 || seen.has(positionId) || items.length === 1500)
        throw new CloudError("assembly_stock_unavailable", "Запасы для сборки: проверьте состав и идентификаторы позиций.", 503);
      seen.add(positionId);
      const facts = order.closedAt ? { print: "done", cut: "done" } : stockTask(list, order, positions);
      items.push({ department, documentId, sheetId, row, uid, article, quantity, positionId,
        ...(list.batchId && { batchName: list.name }),
        print: facts.print, cut: facts.cut, archivedAt: order.closedAt || "" });
    }
  }
  return { ok: true, shipmentId: ASSEMBLY_STOCK_ID, destination: "warehouse", marketplace: "OZON", items,
    revision: fingerprint(items), updatedAt: at(store.now()) };
}

export async function readLocalStockHistory(store, service, seed) {
  const [state, receipts, positions] = await Promise.all([
    store.readMeta(stateKey).then(saved => loadLocalStockState(store, saved, seed)),
    store.operationReadScope(additionKind),
    printingFacts(service),
  ]);
  const byKey = new Map();
  const ready = [];
  const active = [];
  const closed = [];
  for (const list of state.lists) {
    for (const order of list.orders) {
      if (order.archived && !order.closedAt) continue;
      const task = { ...stockTask(list, order, positions), catalogMarket: order.catalogMarket, catalogStore: order.shop };
      byKey.set(`${list.department}:${list.destination}:${order.rawUid}`, task);
      if (order.closedAt) {
        const { confirmed: _confirmed, ...data } = task;
        closed.push({ ...data, print: "done", cut: "done", event: "close", date: order.closedAt,
          closedAt: order.closedAt, manager: order.closedBy });
      } else if (task.confirmed) ready.push(task);
      else active.push(task);
    }
  }
  const entries = [...receipts.operations.values()].flatMap(({ value }) => value.added.map((row, index) => {
    const task = byKey.get(`${row.department}:${row.destination}:${row.uid}`);
    return { ...row, id: `${value.id}:${index}`, date: value.date, manager: value.manager,
      ...(value.operation?.batchName && { batchName: value.operation.batchName }),
      ...(task?.article === row.article && { catalogMarket: task.catalogMarket, catalogStore: task.catalogStore }),
      print: task?.print || "unknown", cut: task?.cut || "unknown", readyId: task?.confirmed ? task.id : undefined };
  }));
  const cutoff = store.now() - 7 * dayMs;
  return {
    entries: [...entries, ...closed].filter(row => Date.parse(row.date) >= cutoff).sort((a, b) => b.date.localeCompare(a.date)),
    completed: closed.sort((a, b) => b.date.localeCompare(a.date)),
    active, ready, checking: [],
    unavailable: positions ? [] : stockLists.map(({ department, destination }) => ({ department, destination })),
  };
}

export function closeLocalStocks(body, store, service, manager, batch, seed) {
  const items = stockCloseBatchInput(batch ? body : { items: [body] }, { local: true });
  return store.withScope(async scope => {
    const state = await loadLocalStockState(store, scope.meta(stateKey), seed);
    const positions = await printingFacts(service);
    const results = [];
    const changedLists = new Set();
    let closed = 0;
    for (const { entryId, operationId, source } of items) {
      const prior = scope.operations.get(`${closeKind}:${operationId}`)?.value;
      if (prior) {
        if (prior.entryId !== entryId) throw new CloudError("stock_close_conflict", "Номер операции уже используется.", 409);
        results.push(prior);
        continue;
      }
      const list = state.lists.find(item => item.department === source.department &&
        item.destination === source.destination && item.batchId === source.batchId);
      const order = list && activeOrders(list).find(item => item.row === source.row);
      const task = order && stockTask(list, order, positions);
      if (task?.id !== entryId || !task.confirmed) {
        results.push({ id: operationId, status: "not_saved", message: "Печать и порезка ещё не подтверждены по текущему плану." });
        continue;
      }
      const closedAt = at(store.now());
      order.archived = true;
      order.closedAt = closedAt;
      order.closedBy = manager;
      const operation = { id: operationId, entryId, status: "verified", closedAt };
      scope.putOperation(closeKind, operation);
      results.push(operation);
      changedLists.add(list);
      closed++;
    }
    if (closed) {
      state.revision = Math.max(state.revision + 1, store.now());
      for (const list of changedLists) if (list.batchId) list.stockRevision = state.revision;
      scope.meta(stateKey, state);
      scope.log("stock-close", `Локальные запасы. Завершено позиций: ${closed}.`);
    }
    return batch ? { results } : { operation: results[0] };
  }, { waitMs: 3000 });
}
