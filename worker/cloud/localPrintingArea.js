import { selectSupplyCatalogEntries, supplyCatalogShop } from "../../agent/productionCatalogSheet.js";
import { marketplaceForSupply } from "../printing.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";

const sourceIds = new Set(["box-printing", "roll-printing"]);
const sku = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const positive = value => Number.isFinite(value) && value > 0;
const missing = event => event.area == null || event.area === 0 && event.areaMissing === true;
const agrees = (before, now) => before == null || Math.abs(before - now) < 1e-9;
const fields = ["rollPrint", "rollCut", "boxPrint", "boxCut"];

export const workNeedsLocalArea = work => fields.some(field => work[field]?.some(missing));

function lineKey(row, source) {
  return JSON.stringify([source, row.spreadsheetId, row.sheetId, sku(row.article)]);
}

export function parsePrintingCatalogSize(value) {
  const match = /^(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)(?:\s*см)?$/iu.exec(String(value ?? "").trim());
  if (!match) return null;
  const widthM = Number(match[1].replace(",", ".")) / 100;
  const heightM = Number(match[2].replace(",", ".")) / 100;
  return positive(widthM) && positive(heightM) ? { widthM, heightM } : null;
}

export function parsePrintingCatalogSheets(value) {
  const sheets = Number(String(value ?? "").trim().replace(",", "."));
  return Number.isSafeInteger(sheets) && sheets > 0 ? sheets : null;
}

function dimensionsFrom(card, order) {
  const size = parsePrintingCatalogSize(card?.size);
  if (!size) return null;
  const { widthM, heightM } = size;
  const sheetsInProduct = Number(card.sheetsPerUnit);
  if (!Number.isSafeInteger(sheetsInProduct) || sheetsInProduct <= 0 ||
      !agrees(order.widthM, widthM) || !agrees(order.heightM, heightM) ||
      (order.sheetsInProduct != null && order.sheetsInProduct !== sheetsInProduct)) return null;
  const plannedArea = order.quantity * widthM * heightM * sheetsInProduct;
  return positive(plannedArea) ? {widthM, heightM, sheetsInProduct, plannedArea, areaKnown: true, areaIssue: null} : null;
}

// Re-evaluate gaps on each normal refresh. The stored event stays immutable.
export async function recoverLocalPrintingArea(snapshot, work, bindings, fetcher, lookup = readAssemblyProductionCatalog) {
  const stocks = [snapshot.stockRoll, snapshot.stockBox];
  const allOrders = [...(snapshot.supplies || []), ...stocks.flatMap(stock => stock?.orders || [])];
  const owners = new Map();
  const pending = new Map();
  const stockOrders = new Set(stocks.flatMap(stock => stock?.orders || []));
  const workKeys = work && new Set(fields.flatMap(field => (work[field] || []).filter(missing)
    .map(event => lineKey(event, field.startsWith("roll") ? "roll-printing" : "box-printing"))));
  for (const order of allOrders) {
    if (!sourceIds.has(order.sourceId) || !order.spreadsheetId || !Number.isSafeInteger(order.sheetId) ||
        !order.article || order.archived || !positive(order.quantity)) continue;
    const key = lineKey(order, order.sourceId);
    if (workKeys && !workKeys.has(key)) continue;
    if (!owners.has(key)) owners.set(key, []);
    owners.get(key).push(order);
    if (order.areaKnown === true && positive(order.plannedArea)) continue;
    const market = marketplaceForSupply(order.sheetName) || (stockOrders.has(order) ? "OZON" : "");
    const article = sku(order.article);
    if (!market || article.length > 120 || article.startsWith("#")) continue;
    if (!pending.has(market)) pending.set(market, new Map());
    const articles = pending.get(market);
    if (!articles.has(article)) articles.set(article, []);
    articles.get(article).push(order);
  }
  const updated = new Map();
  await Promise.all([...pending].map(async ([market, articles]) => {
    const keys = [...articles.keys()];
    for (let i = 0; i < keys.length; i += 500) {
      let cards;
      try { cards = await lookup(bindings, market, keys.slice(i, i + 500), fetcher, {includeProductDetails: true, timeout: 2500}); }
      catch { break; } // A catalog outage must preserve the confirmed part of the report.
      const bySku = new Map();
      for (const card of cards) {
        const key = sku(card.article);
        if (!bySku.has(key)) bySku.set(key, []);
        bySku.get(key).push(card);
      }
      for (const [article, matches] of bySku) {
        for (const order of articles.get(article) || []) {
          const shop = order.shop || supplyCatalogShop(order.sheetName);
          const exact = selectSupplyCatalogEntries(matches, shop);
          if (exact.length !== 1) continue;
          const dimensions = dimensionsFrom(exact[0], order);
          if (dimensions) updated.set(order, {...order, ...dimensions});
        }
      }
    }
  }));
  const project = (events, source) => events?.map(event => {
    if (!missing(event) || !positive(event.quantity) || event.historical || event.areaOrigin === "historical" ||
        event.correction || (event.sourceId && event.sourceId !== source)) return event;
    let lines = owners.get(lineKey(event, source)) || [];
    const uid = event.nativeRowId || (source === "roll-printing" && event.uid);
    if (!uid && event.nativeReceiptId && lines.some(line => stockOrders.has(line))) return event;
    if (uid) {
      lines = lines.filter(line => [line.uid, line.rawUid, line.printingPositionId, line.boxPositionId,
        line.uid && line.row ? line.uid + ":" + line.row : null].includes(uid));
    }
    if (event.positionId && lines.some(line => line.boxPositionId)) {
      lines = lines.filter(line => line.boxPositionId === event.positionId);
    }
    if (lines.length !== 1) return event;
    const line = updated.get(lines[0]) || lines[0];
    if (!line.areaKnown || !positive(line.widthM) || !positive(line.heightM) ||
        !Number.isSafeInteger(line.sheetsInProduct) || line.sheetsInProduct <= 0 ||
        !agrees(event.width, line.widthM) || !agrees(event.height, line.heightM) ||
        (event.sheetsPerKit != null && event.sheetsPerKit !== line.sheetsInProduct)) return event;
    const unitArea = line.widthM * line.heightM * line.sheetsInProduct;
    // A recorded plan may have a manual area that does not match the dimensions.
    if (!positive(line.plannedArea) || Math.abs(line.quantity * unitArea - line.plannedArea) > 0.00051) return event;
    const area = event.quantity * unitArea;
    return positive(area) ? {...event, area, areaMissing: false} : event;
  });
  const orders = rows => rows?.map(order => updated.get(order) || order);
  if (work) return Object.fromEntries(Object.entries(work).map(([key, val]) =>
    [key, fields.includes(key) ? project(val, key.startsWith("roll") ? "roll-printing" : "box-printing") : val]));
  return {...snapshot, supplies: orders(snapshot.supplies),
    events: project(snapshot.events, "roll-printing"), cutEvents: project(snapshot.cutEvents, "roll-printing"),
    ...(snapshot.boxPrinting && {boxPrinting: {...snapshot.boxPrinting,
      events: project(snapshot.boxPrinting.events, "box-printing"), cutEvents: project(snapshot.boxPrinting.cutEvents, "box-printing")}}),
    ...Object.fromEntries(["stockRoll", "stockBox"].filter(key => snapshot[key]).map(key =>
      [key, {...snapshot[key], orders: orders(snapshot[key].orders)}])),
  };
}
