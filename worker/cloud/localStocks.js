import { createHash } from "node:crypto";
import { applyStockRounding, planStockAddition } from "../../agent/stockPlanning.js";
import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { ASSEMBLY_STOCK_ID } from "./assemblyStock.js";
import { stockCloseBatchInput } from "./stockCloseBatch.js";
import { shipmentOrderFacts } from "./printing-workspace/shipment-progress.mjs";

const stateKey = "localStockState";
const additionKind = "local-stock";
const closeKind = "local-stock-close";
const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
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
const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isQty = value => Number.isSafeInteger(value) && value > 0;
const isFact = value => Number.isFinite(value) && value >= 0;
const validArticle = value => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120 &&
  !value.trim().startsWith("#") && !/[\x00-\x1f\x7f]/u.test(value);
const validUid = value => typeof value === "string" && value.length > 0 && value.length <= 240 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const activeOrders = list => list.orders.filter(order => !order.archived);
const at = revision => new Date(revision).toISOString();

export function isLocalRollStockSupply(supplyId) {
  return stockLists.some(list => list.department === "roll" && list.id === supplyId);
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

export async function readLocalStockLists(store, department, seed) {
  const state = await loadLocalStockState(store, await store.readMeta(stateKey), seed);
  return {
    sourceRevision: state.revision,
    lists: state.lists.filter(list => list.department === department).map(list => ({
      id: list.id, name: list.name, department, destination: list.destination, kind: "stock", market: "OZON",
      orders: activeOrders(list),
      archivedUids: list.orders.filter(order => order.archived).map(order => order.rawUid),
    })),
  };
}

export async function readLocalStockPlans(store, seed) {
  const state = await loadLocalStockState(store, await store.readMeta(stateKey), seed);
  const report = {};
  for (const department of departments) {
    const lists = state.lists.filter(list => list.department === department);
    if (lists.length === 2 && lists.every(list => list.baselineConfirmed)) {
      report[department === "box" ? "stockBox" : "stockRoll"] = {
        status: "available", workspaceReady: true,
        sheets: lists.map(list => ({ gid: list.sheetId, name: list.name })),
        orders: lists.flatMap(activeOrders),
      };
    }
  }
  return report;
}

function stockInput(input) {
  if (!Object.hasOwn(listsByDestination, input?.destination) || !Array.isArray(input.lines) || !input.lines.length ||
      input.lines.length > 500 || input.lines.some(line => !validArticle(line?.article) || !isQty(line.quantity)))
    throw new CloudError("local_stock_input_invalid", "Укажите назначение, артикулы и целое количество в каждой строке.", 400);
  return { destination: input.destination, lines: input.lines.map(({ article, quantity }) => ({ article: articleKey(article), quantity })) };
}

async function stockPlan(input, state, bindings, fetcher) {
  const articles = [...new Set(input.lines.map(line => articleKey(line.article)))];
  const catalog = await readAssemblyProductionCatalog(bindings, "OZON", articles, fetcher, { includePhotos: true, includeProductDetails: true });
  const existing = Object.fromEntries(state.lists.filter(list => list.destination === input.destination).map(list => [
    list.department,
    activeOrders(list).map(({ article, quantity, row, machine, sheetsInProduct, multiplicity }) => ({
      article, quantity, row,
      ...(/^XEROX$/i.test(machine || "") && { xerox: { factor: sheetsInProduct, multiplicity } }),
    })),
  ]));
  try {
    return planStockAddition({ ...input, existing, catalog });
  } catch (error) {
    throw new CloudError("local_stock_plan_invalid", error.message, 409);
  }
}

export async function previewLocalStocks(input, bindings, store, fetcher) {
  const state = await loadLocalStockState(store, await store.readMeta(stateKey), bindings.RITM_LOCAL_STOCK_SEED);
  return stockPlan(stockInput(input), state, bindings, fetcher);
}

function newOrder(list, change, row, uid) {
  const details = change.stockDetails || {};
  const [width, height] = (details.size || "").split(/[xх×]/iu).map(value => Number(value.trim().replace(",", ".")) / 100);
  const areaKnown = width > 0 && height > 0 && isQty(change.sheetsPerUnit);
  return {
    rawUid: uid, row, article: change.article, quantity: change.newQuantity,
    spreadsheetId: list.documentId, sheetId: list.sheetId, sheetName: list.name, sourceId: `${list.department}-printing`,
    productName: details.name || "", photoUrl: change.photoUrl || "", machine: change.machine,
    extension: change.extension, shop: change.store || "", shopCatalogStatus: change.store ? "matched" : "missing",
    sheetsInProduct: change.sheetsPerUnit, multiplicity: change.stockMultiplicity,
    widthM: width || null, heightM: height || null, areaKnown,
    plannedArea: areaKnown ? width * height * change.sheetsPerUnit * change.newQuantity : 0,
    planningPrinted: 0, planningCut: 0, planningPhysicalUnits: false,
    printProgress: 0, cutProgress: 0, workspaceTaken: 0,
    ...(list.department === "roll" && { workspaceRolls: [], workspaceCutEmployee: "" }),
  };
}

function updateQuantity(order, quantity) {
  const plannedArea = order.areaKnown === true && isFact(order.plannedArea)
    ? order.plannedArea / order.quantity * quantity : order.plannedArea;
  return { ...order, quantity, plannedArea };
}

export async function createLocalStocks(body, bindings, store, fetcher, manager) {
  if (!operationId.test(body?.operationId || "") || typeof body.expectedFingerprint !== "string")
    throw new CloudError("local_stock_write_invalid", "Проверьте список перед добавлением.", 400);
  const input = stockInput(body.input);
  const choices = body.input.rounding ?? [];
  const hash = fingerprint([input, body.expectedFingerprint, choices]);
  return store.withScope(async scope => {
    const prior = scope.operations.get(`${additionKind}:${body.operationId}`)?.value;
    if (prior) {
      if (prior.hash !== hash) throw new CloudError("local_stock_conflict", "Этот номер уже использован для другого списка.", 409);
      return { operation: prior.operation };
    }
    const state = await loadLocalStockState(store, scope.meta(stateKey), bindings.RITM_LOCAL_STOCK_SEED);
    const preview = await stockPlan(input, state, bindings, fetcher);
    if (preview.fingerprint !== body.expectedFingerprint)
      return { notSaved: true, message: "Состав запасов или справочник изменился. Проверьте список заново." };
    let changes;
    try {
      changes = applyStockRounding(preview.changes, choices).filter(change => change.action !== "skip");
    } catch (error) {
      return { notSaved: true, message: error.message };
    }
    if (!changes.length) return { notSaved: true, message: "В списке нет подтверждённых позиций для добавления." };
    const added = [];
    for (const list of state.lists.filter(list => list.destination === input.destination)) {
      const byArticle = new Map(activeOrders(list).map(order => [articleKey(order.article), order]));
      let row = list.orders.reduce((value, order) => Math.max(value, Number.isSafeInteger(order.row) ? order.row : 4), 4);
      for (const change of changes.filter(change => change.department === list.department)) {
        const current = byArticle.get(articleKey(change.article));
        const uid = current?.rawUid || crypto.randomUUID();
        if (current) {
          list.orders[list.orders.indexOf(current)] = updateQuantity(current, change.newQuantity);
        } else {
          if (row === 9999) throw new CloudError("local_stock_list_full", "В списке запасов закончились доступные строки.", 409);
          list.orders.push(newOrder(list, change, ++row, uid));
        }
        added.push({ uid, quantity: change.quantity, article: change.article, department: list.department, destination: list.destination });
      }
    }
    state.revision = Math.max(state.revision + 1, store.now());
    const operation = { id: body.operationId, status: "verified", updatedAt: at(state.revision) };
    scope.meta(stateKey, state);
    scope.putOperation(additionKind, { id: body.operationId, hash, operation, manager, added, date: operation.updatedAt });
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

function stockTask(list, order, positions) {
  const { rawUid: uid, article, quantity } = order;
  const id = `sheet:${list.department}:${list.destination}:${order.row}:${fingerprint([list.sheetId, uid, article, quantity])}`;
  const position = positions?.get(`${list.id}:${uid}`);
  const matches = position?.department === list.department && position.article === article && position.plan === quantity;
  const facts = list.baselineConfirmed && !position ? shipmentOrderFacts(order) : { printed: null, cut: null };
  const phase = value => !isFact(value) ? "unknown" : value >= quantity - epsilon ? "done" : value > 0 ? "partial" : "not_started";
  const print = phase(matches ? position.printed : facts.printed);
  const cut = phase(matches ? position.cut : facts.cut);
  return { id, uid, article, quantity, department: list.department, destination: list.destination, print, cut,
    ...(matches && { confirmed: print === "done" && cut === "done" }) };
}

export async function readLocalForecastStocks(store, service, seed) {
  const [state, positions] = await Promise.all([
    store.readMeta(stateKey).then(saved => loadLocalStockState(store, saved, seed)),
    printingFacts(service),
  ]);
  const warehouse = state.lists.filter(list => list.destination === "warehouse");
  if (!positions || warehouse.length !== departments.length || warehouse.some(list => !list.baselineConfirmed))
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
      const task = stockTask(list, order, positions);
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
      print: task?.print || "unknown", cut: task?.cut || "unknown", readyId: task?.confirmed ? task.id : undefined };
  }));
  const cutoff = store.now() - 7 * dayMs;
  return {
    entries: [...entries, ...closed].filter(row => Date.parse(row.date) >= cutoff).sort((a, b) => b.date.localeCompare(a.date)),
    active, ready, checking: [],
    unavailable: positions ? [] : state.lists.map(({ department, destination }) => ({ department, destination })),
  };
}

export function closeLocalStocks(body, store, service, manager, batch, seed) {
  const items = stockCloseBatchInput(batch ? body : { items: [body] });
  return store.withScope(async scope => {
    const state = await loadLocalStockState(store, scope.meta(stateKey), seed);
    const positions = await printingFacts(service);
    const results = [];
    let closed = 0;
    for (const { entryId, operationId, source } of items) {
      const prior = scope.operations.get(`${closeKind}:${operationId}`)?.value;
      if (prior) {
        if (prior.entryId !== entryId) throw new CloudError("stock_close_conflict", "Номер операции уже используется.", 409);
        results.push(prior);
        continue;
      }
      const list = state.lists.find(item => item.department === source.department && item.destination === source.destination);
      const order = activeOrders(list).find(item => item.row === source.row);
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
      closed++;
    }
    if (closed) {
      state.revision = Math.max(state.revision + 1, store.now());
      scope.meta(stateKey, state);
      scope.log("stock-close", `Локальные запасы. Завершено позиций: ${closed}.`);
    }
    return batch ? { results } : { operation: results[0] };
  }, { waitMs: 3000 });
}
