import { createHash } from "node:crypto";
import { machineDepartment, shipmentMarketplace } from "../../agent/productionSupplies.js";
import { xeroxExtensionIssue } from "../../shared/productionRouting.js";
import { catalogRouteSource } from "./localCatalogRoutePlan.mjs";

const norm = v => String(v ?? "").trim().normalize("NFC").toUpperCase();
const sku = (v, market) => market === "OZON" ? norm(v).replace(/\s*\(OZ\)$/u, "") : norm(v);
const stateKey = "catalogSupplySweepV1";

// A rejected event can be behind the cursor. Recheck current cards in bounded
// batches, in physical row order so neither marketplace starves the other.
export async function collectRouteDifferences({ production, scope, bindings, readCatalog, fetcher }) {
  const shipments = new Map((production.scope.meta("productionSupplies") || []).map(s => [s.id, s]));
  const rows = production.snapshot.value.supplies.filter(o => o.article && o.article.length <= 120);
  if (!rows.length) return [];
  const start = (scope.meta(stateKey) || 0) % rows.length;
  const count = Math.min(450, rows.length);
  const batch = rows.slice(start, start + count).concat(rows.slice(0, Math.max(0, start + count - rows.length)));
  const changes = [];
  const catalogs = new Map();
  for (const market of ["OZON", "WB"]) {
    const keys = new Set();
    for (const o of batch) {
      const s = shipments.get(o.assemblyShipmentId);
      if (s && shipmentMarketplace(s.name) === market && catalogRouteSource(o, s)) keys.add(sku(o.article, market));
    }
    if (!keys.size) continue;
    const cards = await readCatalog(bindings, market, [...keys], fetcher, { includeProductDetails:true, includeSizeEdits:true });
    const exact = new Map();
    for (const c of cards) {
      const id = JSON.stringify([market, c.store, sku(c.article, market)]);
      exact.set(id, exact.has(id) ? null : c);
    }
    catalogs.set(market, exact);
  }
  let scanned = 0;
  for (const o of batch) {
    scanned++;
    const s = shipments.get(o.assemblyShipmentId);
    const from = catalogRouteSource(o, s);
    if (!from) continue;
    const store = s.catalogStores?.[norm(o.article)] ?? o.shop;
    if (!["1","2"].includes(store) || (o.shop && o.shop !== store)) continue;
    const market = shipmentMarketplace(s.name);
    const article = sku(o.article, market);
    const identity = { market, store, article, id:JSON.stringify([market, store, article]) };
    const card = catalogs.get(market)?.get(identity.id);
    if (!card) continue;
    const machine = norm(card.machine), printExtension = norm(card.printExtension);
    const department = machineDepartment(machine);
    if (!department || !printExtension || xeroxExtensionIssue(department, machine, printExtension) ||
        (machine === norm(o.machine) && printExtension === norm(o.extension))) continue;
    const before = { ...identity, machine:o.machine, printExtension:o.extension || "" };
    const after = { ...identity, machine:card.machine, printExtension };
    const hash = createHash("sha256").update(JSON.stringify([from, before, after, card.editRevision,
      card.sheetsPerUnit, card.xeroxMultiplicity, card.rollMultiplicity])).digest("hex");
    const id = [hash.slice(0,8), hash.slice(8,12), hash.slice(12,16), hash.slice(16,20), hash.slice(20,32)].join("-");
    changes.push({ id, before, after, reconcile:from });
    if (changes.length === 6) break;
  }
  scope.meta(stateKey, (start + scanned) % rows.length);
  return changes;
}
