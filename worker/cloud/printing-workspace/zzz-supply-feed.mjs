import { createHash } from "node:crypto";
import { CloudError, json } from "../access.js";
import { readConfirmedSupplySource } from "../assemblyV2Feed.js";
import { localCatalogRoutingFeed } from "../assembly-v2-catalog-routing.mjs";
import { cloudConfig, sourceId } from "../config.js";
import { localProductionEnabled } from "../localProduction.js";
import { readLocalStockLists } from "../localStocks.js";
import { matchesSupplyReadSignature } from "../ritmSupplyReadAuth.js";
import { isPrintingDepartment } from "./printing-departments.mjs";
import { formatRows, grouped, status } from "./workspace-data.mjs";
import { rollCutAvailable, shipmentOrderFacts, summarizeShipment } from "./shipment-progress.mjs";
import { validSupplyId } from "./workspace-write.mjs";
import { projectLayoutMultiplicities } from "./layout-multiplicity.mjs";
import { readLocalPrintingDeadlines } from "./supply-deadlines.mjs";
import { isDesignExtension } from "../layout-workflow-store.js";

const managed = /^RITM-SUPPLY-[a-f0-9-]{36}$/i;
// Restored positions can reuse a display row already occupied by a transfer.
const sheetRow = ({ sheetId, row, rawUid }) => JSON.stringify([sheetId, row, rawUid || null]);
const positive = value => Number.isFinite(value) && value > 0;
const stockLists = new Map([["Запасы склад", "warehouse"], ["Срочные 2 этаж", "urgent"]]);

function layoutStatusFields(order, extension) {
  const catalogMissing = order.catalogMissing === true;
  return {
    ...(order.layoutMultiplicityPending === true && { layoutMultiplicityPending: true }),
    ...(order.layoutCheckPending === true && { layoutCheckPending: catalogMissing || isDesignExtension(extension) }),
    ...(catalogMissing && { catalogMissing: true }),
  };
}

function confirmedGroups(feed, snapshot, department, since) {
  const confirmed = new Map();
  for (const supply of feed.supplies) {
    if (!managed.test(supply.shipmentId) || (since !== null && !(Date.parse(supply.createdAt) >= Number(since)))) continue;
    for (const position of supply.positions) {
      if (position.sourceId !== `${department}-printing`) continue;
      const sheet = confirmed.get(position.sheetId) || { supply, positions: new Map() };
      if (sheet.supply !== supply || sheet.positions.has(sheetRow(position))) {
        throw new CloudError("zzz_supply_conflict", "Связь позиций РИТМа требует проверки.", 409);
      }
      sheet.positions.set(sheetRow(position), position);
      confirmed.set(position.sheetId, sheet);
    }
  }
  return grouped(snapshot).filter(group => group.department === department).flatMap(group => {
    const match = confirmed.get(group.orders[0]?.sheetId);
    if (!match) return [];
    const positions = group.orders.map(order => {
      const position = match.positions.get(sheetRow(order));
      if (position?.sku === order.article && position.quantity === order.quantity &&
          position.rawUid === (order.rawUid || null) && order.assemblyShipmentId === match.supply.shipmentId) {
        return position;
      }
      return null;
    });
    if (positions.some(position => !position) || positions.length !== match.positions.size) {
      throw new CloudError("zzz_supply_conflict", "Состав участка требует проверки в РИТМе.", 409);
    }
    return [{ group, positions, shipmentId: match.supply.shipmentId, market: match.supply.market, createdAt: match.supply.createdAt }];
  });
}

function workspaceFacts(order, department) {
  const facts = shipmentOrderFacts(order);
  // Roll planning sets these values only after checking the remaining plan
  // and every start marker, including the presence of an assigned roll.
  const unstartedRoll = department === "roll" && order.planningPhysicalUnits === false &&
    order.planningPrinted === 0 && order.planningCut === 0;
  const unstartedBox = department === "box" && order.workspaceTaken === 0;
  return {
    ...facts,
    printed: facts.printed ?? (unstartedBox ? 0 : null),
    cut: facts.cut ?? (unstartedBox ? 0 : null),
    rolls: unstartedRoll ? [] : null,
  };
}

function workspaceRows({ group, positions }) {
  return formatRows(group).rows.map((row, index) => {
    const order = group.orders[index];
    const position = positions[index];
    const { printed, cut, rolls } = workspaceFacts(order, group.department);
    const areaPerPiece = order.areaKnown === true && positive(order.plannedArea)
      ? order.plannedArea / position.quantity : null;
    const size = positive(order.widthM) && positive(order.heightM)
      ? [order.widthM, order.heightM].map(meters => Number((meters * 100).toFixed(3))).join(" × ")
      : "";
    const projected = {
      ...row,
      ...(order.shipmentEdit&&{urgent:!!order.urgent,addedAt:order.addedAt}),
      ...layoutStatusFields(order, row.extension),
      photo: position.photoUrl || "",
      layout: order.workspaceLayout || "unknown",
      material: order.workspaceMaterial || row.material,
      areaPerPiece,
      size,
      store: position.store,
      storeStatus: position.storeStatus,
      rawUid: position.rawUid,
      row: position.row,
      printed,
      cut,
      rolls,
    };
    if (group.department === "roll") return projected;
    return {
      ...projected,
      taken: order.workspaceTaken ?? null,
      fingerprint: createHash("sha256").update(JSON.stringify([
        row.id, row.article, row.machine, row.plan, row.sheetsInProduct, row.multiplicity, areaPerPiece,
      ])).digest("hex"),
    };
  });
}

function stockRows(group) {
  return formatRows(group).rows.map((row, index) => {
    const order = group.orders[index];
    const facts = workspaceFacts(order, group.department);
    const confirmedEmpty = facts.printed === 0 && facts.cut === 0 ? facts.rolls : null;
    const rolls = order.workspaceRolls ?? confirmedEmpty;
    const rollTotal = field => rolls?.reduce((sum, roll) => sum + roll[field], 0);
    const areaPerPiece = order.areaKnown === true && positive(order.plannedArea)
      ? order.plannedArea / row.plan : null;
    const projected = {
      ...row, id: order.rawUid, rawUid: order.rawUid, row: order.row,
      ...layoutStatusFields(order, row.extension),
      ...(typeof order.urgent === "boolean" && { urgent: order.urgent }),
      ...(order.catalogMarket === "WB" && { catalogMarket: "WB" }),
      layout: order.workspaceLayout || "unknown", material: order.workspaceMaterial || row.material,
      store: order.shop || "", storeStatus: order.shopCatalogStatus || "missing", areaPerPiece,
      size: positive(order.widthM) && positive(order.heightM)
        ? [order.widthM, order.heightM].map(value => Number((value * 100).toFixed(3))).join(" × ") : "",
      printed: rollTotal("printed") ?? facts.printed, cut: rollTotal("cut") ?? facts.cut,
      rolls,
    };
    if (group.department === "roll") {
      return { ...projected, cutEmployeeCode: order.workspaceCutEmployee ?? (rolls ? "" : null) };
    }
    return {
      ...projected,
      taken: order.workspaceTaken ?? null,
      fingerprint: createHash("sha256").update(JSON.stringify([
        group.id, row.article, order.rawUid, row.plan, row.machine, row.sheetsInProduct, row.multiplicity, areaPerPiece,
      ])).digest("hex"),
    };
  });
}

async function stockFeed(bindings, store, department, id, revision) {
  const snapshot = await (store.assemblySourceSnapshot ? store.assemblySourceSnapshot() : store.snapshot("printing"));
  const now = store.now();
  if (!Number.isSafeInteger(snapshot?.at) || snapshot.at > now + 60_000 || now - snapshot.at >= cloudConfig(bindings).snapshotMaxAgeMs ||
      snapshot.value?.ok !== true || snapshot.value?.stale === true) {
    throw new CloudError("zzz_stock_snapshot_stale", "РИТМ ещё не подтвердил свежий список запасов.", 503);
  }
  if (revision !== null && Number(revision) !== snapshot.at) {
    throw new CloudError("zzz_stock_revision_changed", "РИТМ обновил запасы. Повторите чтение списка.", 409);
  }
  const source = snapshot.value[department === "box" ? "stockBox" : "stockRoll"];
  const documentId = sourceId(bindings, department === "box" ? "stockBoxPrintingId" : "stockRollPrintingId");
  const unconfirmed = () => new CloudError("zzz_stock_snapshot_unavailable", "РИТМ не подтвердил листы и состав запасов участка.", 503);
  if (!documentId || source?.status !== "available" || source.workspaceReady !== true ||
      !Array.isArray(source.sheets) || source.sheets.length !== stockLists.size || !Array.isArray(source.orders)) throw unconfirmed();
  const groups = new Map();
  const names = new Set();
  for (const { gid, name } of source.sheets) {
    const listId = `${documentId}:${gid}`;
    const destination = stockLists.get(name);
    if (!validSupplyId(listId) || !Number.isSafeInteger(gid) || !destination || names.has(name) || groups.has(gid)) throw unconfirmed();
    names.add(name);
    groups.set(gid, { id:listId, name, department, destination, kind:"stock", market:"OZON", orders:[], archivedUids:[] });
  }
  const uids = new Set();
  for (const order of source.orders) {
    const group = groups.get(order?.sheetId);
    const key = JSON.stringify([order?.sheetId, order?.rawUid]);
    if (!group || order.sheetName !== group.name || order.spreadsheetId !== documentId || order.sourceId !== `${department}-printing` ||
        typeof order.rawUid !== "string" || !order.rawUid.trim() || order.rawUid.length > 240 || uids.has(key)) throw unconfirmed();
    uids.add(key);
    if (order.archived === true) group.archivedUids.push(order.rawUid);
    else {
      if (!Number.isSafeInteger(order.quantity) || order.quantity <= 0 || typeof order.article !== "string" ||
          !order.article.trim() || order.article.startsWith("#") || order.article.length > 160 ||
          !Number.isSafeInteger(order.row) || order.row < 5) throw unconfirmed();
      group.orders.push(order);
    }
  }
  return projectStockFeed([...groups.values()], snapshot.at, id);
}

function projectStockFeed(groups, sourceRevision, id, local = false) {
  const metadata = { sourceRevision, at:new Date(sourceRevision).toISOString(), stale:false,
    ...(local && { stockMode: "local" }) };
  if (id) {
    const selected = groups.find(group => group.id === id);
    if (!selected) throw new CloudError("unknown_printing_stock", "РИТМ не подтвердил этот список запасов.", 404);
    return { id, ...metadata, ...(selected.stockRevision && { stockRevision: selected.stockRevision }),
      ...(selected.createdAt && { createdAt: selected.createdAt }),
      detailsAvailable:true, rows:stockRows(selected), archivedUids:selected.archivedUids };
  }
  const supplies = groups.map(group => {
    const { orders, archivedUids, ...item } = group;
    const progress = summarizeShipment(stockRows(group).map(row => group.department === "roll"
      ? { ...row, cutAvailable:rollCutAvailable(row.rolls,row.printed,row.cut) } : row));
    return { ...item, status:"open", count:orders.length, progress };
  });
  return { ...metadata, supplies };
}

export async function zzzPrintingSupplyFeed(request, bindings, store, fetcher) {
  if (!matchesSupplyReadSignature(request, bindings.RITM_ZZZ_SUPPLY_SECRET, store.now())) {
    throw new CloudError("zzz_supply_forbidden", "Служебный доступ ZZZ не подтверждён.", 403);
  }
  const values = new URL(request.url).searchParams;
  if (values.has("deadlines")) {
    const department = values.get("department");
    if (values.size !== 2 || values.get("deadlines") !== "1" || !isPrintingDepartment(department)) {
      throw new CloudError("zzz_deadlines_query_invalid", "Укажите только участок для чтения сроков.", 400);
    }
    return json(await readLocalPrintingDeadlines(bindings, store, department));
  }
  if (values.has("catalogRouting")) return localCatalogRoutingFeed(values, bindings, fetcher);
  const department = values.get("department");
  const id = values.get("supply");
  const revision = values.get("revision");
  const since = values.get("since");
  const stock = values.get("stock");
  if ([...values].some(([name]) => !["department", "supply", "revision", "since", "stock"].includes(name) || values.getAll(name).length !== 1) ||
      !isPrintingDepartment(department) || (id !== null && !validSupplyId(id)) ||
      (stock !== null && stock !== "1") ||
      (since !== null && !/^\d{13}$/.test(since)) ||
      (revision !== null && (!id || !/^\d{13}$/.test(revision)))) {
    throw new CloudError("zzz_supply_query_invalid", "Укажите участок, поставку и ревизию для чтения.", 400);
  }
  if (stock === "1") {
    if (!localProductionEnabled(bindings)) return json(await stockFeed(bindings, store, department, id, revision));
    const { sourceRevision, lists } = await readLocalStockLists(store, department, bindings.RITM_LOCAL_STOCK_SEED);
    if (revision !== null && Number(revision) !== sourceRevision)
      throw new CloudError("zzz_stock_revision_changed", "РИТМ обновил запасы. Повторите чтение списка.", 409);
    return json(await projectLayoutMultiplicities(bindings, projectStockFeed(lists, sourceRevision, id, true), department, true));
  }
  const result = await readConfirmedSupplySource(bindings, store, (feed, snapshot, retirements, removals) => {
    if (revision !== null && Number(revision) !== feed.sourceRevision) {
      throw new CloudError("zzz_supply_revision_changed", "РИТМ обновил состав. Запросите список поставок повторно.", 409);
    }
    const groups = confirmedGroups(feed, snapshot, department, since);
    const metadata = { sourceRevision: feed.sourceRevision, at: feed.sourceAt, stale: false };
    if (id) {
      const selected = groups.find(({ group }) => group.id === id);
      if (!selected) throw new CloudError("unknown_printing_supply", "РИТМ пока не подтвердил эту поставку.", 404);
      return { id, ...metadata, detailsAvailable: true, rows: workspaceRows(selected) };
    }
    const supplies = groups.map(({ group: { orders, ...item }, shipmentId, market, createdAt }) => ({
      ...item,
      shipmentId,
      market,
      createdAt,
      ...(orders[0]?.shipmentEdit&&{shipmentEdit:orders[0].shipmentEdit,identityRevision:orders[0].identityRevision}),
      count: orders.length,
      status: status(orders),
      progress: summarizeShipment(orders.map(order => {
        const facts = workspaceFacts(order, department);
        return department === "roll" ? {
          ...facts, cutAvailable: rollCutAvailable(facts.rolls, facts.printed, facts.cut),
        } : facts;
      })),
    }));
    const retiredSupplyIds = [...new Set(retirements.flatMap(receipt => receipt.parts
      .filter(part => part.department === department)
      .map(part => `${part.documentId}:${part.sheetId}`)))].sort();
    const retiredPositions = removals.flatMap(receipt => [receipt.printing, ...(receipt.printingAliases ?? [])])
      .filter(item => item.department === department);
    return { ...metadata, supplies, ...(retiredSupplyIds.length && { retiredSupplyIds }),
      ...(retiredPositions.length && { retiredPositions }) };
  }, true);
  return json(await projectLayoutMultiplicities(bindings, result, department));
}
