import { validateDeadlines } from "../../../shared/productionPlanning.js";
import { CloudError } from "../access.js";
import { productionShipmentId } from "../importedSupplyRetirement.js";
import { localProductionEnabled } from "../localProduction.js";
import { localProductionBaseline } from "../localProductionReport.js";
import { readPlanning } from "../productionPlanning.js";
import { validSupplyId } from "./workspace-write.mjs";

const sources = new Set(["box-printing", "roll-printing"]);

function printingId(row) {
  if (!sources.has(row.sourceId) || typeof row.spreadsheetId !== "string" ||
      !Number.isSafeInteger(row.sheetId)) return null;
  const id = `${row.spreadsheetId}:${row.sheetId}`;
  return validSupplyId(id) ? id : null;
}

function addShipmentIdentity(candidate, identity) {
  if (identity === undefined || identity === null || identity === "") return;
  if (typeof identity !== "string" || !productionShipmentId.test(identity)) candidate.ambiguous = true;
  else candidate.shipmentIds.add(identity);
}

function projectDeadlines({ sheets, supplies }, department, planning) {
  const source = `${department}-printing`;
  const candidates = new Map();
  const documentsBySheet = new Map();
  for (const sheet of sheets) {
    const id = printingId(sheet);
    if (!id) continue;
    const candidate = candidates.get(id) || { sheet, shipmentIds: new Set(), ambiguous: false };
    if (candidate.sheet.sourceId !== sheet.sourceId) candidate.ambiguous = true;
    addShipmentIdentity(candidate, sheet.assemblyShipmentId);
    candidates.set(id, candidate);
    if (sheet.sourceId === source) {
      const documents = documentsBySheet.get(sheet.sheetId) || new Set();
      documents.add(sheet.spreadsheetId);
      documentsBySheet.set(sheet.sheetId, documents);
    }
  }
  for (const order of supplies) {
    if (order.archived) continue;
    const id = printingId(order);
    const candidate = candidates.get(id);
    if (!candidate || order.sourceId !== candidate.sheet.sourceId) continue;
    if (order.printingSupplyId && order.printingSupplyId !== id) candidate.ambiguous = true;
    addShipmentIdentity(candidate, order.assemblyShipmentId);
  }
  const deadlines = [];
  for (const [id, { sheet, shipmentIds, ambiguous }] of candidates) {
    if (sheet.sourceId !== source || ambiguous || shipmentIds.size > 1) continue;
    // Managed and historical sheets use the same planning identities as the
    // Main production view. An unlinked numeric sheet ID shared by different
    // documents cannot be resolved to a standalone supply.
    const [shipmentId] = shipmentIds;
    if (!shipmentId && documentsBySheet.get(sheet.sheetId).size !== 1) continue;
    const key = shipmentId ? `shipment:${shipmentId}` : department === "roll"
      ? `shipment:RITM-ROLL-${sheet.sheetId}` : `sheet:${source}:${sheet.sheetId}`;
    const saved = planning.deadlines[key]?.readyAt;
    if (typeof saved !== "string") continue;
    try {
      const { readyAt } = validateDeadlines({ readyAt: saved });
      if (readyAt) deadlines.push({ id, readyAt });
    } catch { /* Older incomplete planning records do not supply a deadline. */ }
  }
  return deadlines;
}

export async function readLocalPrintingDeadlines(bindings, store, department) {
  if (!localProductionEnabled(bindings)) {
    throw new CloudError("zzz_deadlines_unavailable", "Локальные сроки печати пока недоступны.", 503);
  }
  const assertStable = async () => {
    const { fence = 0 } = await store.db.prepare("SELECT fence FROM cloud_leases WHERE name='production'").first() || {};
    if (!await store.productionSnapshotReadAllowed()) {
      throw new CloudError("zzz_deadlines_busy", "Сроки уточняются в главном РИТМе.", 409);
    }
    return fence;
  };
  const before = await assertStable();
  const [{ value, localSupplies }, savedPlanning, priorSupplies] = await Promise.all([
    localProductionBaseline(bindings, store),
    store.readMeta("productionPlanning"),
    store.readMeta("productionSupplies"),
  ]);
  if (before !== await assertStable()) {
    throw new CloudError("zzz_deadlines_busy", "Сроки уточняются в главном РИТМе.", 409);
  }
  const planning = readPlanning({ meta: key => key === "productionPlanning" ? savedPlanning : priorSupplies }, localSupplies);
  return { deadlines: projectDeadlines(value, department, planning) };
}
