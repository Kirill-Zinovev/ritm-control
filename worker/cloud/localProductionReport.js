import { overlayPrintingV2, readAssemblyV2Events } from "./assemblyV2Events.js";
import { readLocalPrintingState } from "./local-printing-state.mjs";
import { recoverLocalPrintingArea } from "./localPrintingArea.js";
import { localProductionSource, withImportedProduction } from "./localProduction.js";
import { readLocalStockPlans } from "./localStocks.js";

const partKey = (sourceId, documentId, sheetId) => JSON.stringify([sourceId, documentId, sheetId]);

export async function localProductionBaseline(bindings, store) {
  const [{ snapshot, scope, retirements }, previous] = await Promise.all([
    localProductionSource(store),
    store.snapshot("printing"),
  ]);
  const saved = withImportedProduction(previous?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
  const current = snapshot.value;
  const retiredParts = new Set(retirements.flatMap(({ parts }) => parts.map(({ department, documentId, sheetId }) =>
    partKey(`${department}-printing`, documentId, sheetId))));
  const isRetired = item => retiredParts.has(partKey(item.sourceId, item.spreadsheetId, item.sheetId));
  const historicalSupplies = (saved.supplies || []).filter(order => !isRetired(order));
  const retiredHistory = (saved.supplies || []).filter(isRetired);
  return {
    localSupplies: scope.meta("productionSupplies"),
    historicalCount: historicalSupplies.length,
    hasAssemblyArchive: Boolean(saved._assemblyStages),
    retiredHistory,
    value: {
      ...saved,
      ...current,
      supplies: [...historicalSupplies, ...current.supplies],
      sheets: [...(saved.sheets || []).filter(sheet => !isRetired(sheet)), ...current.sheets],
      events: saved.events || [],
      cutEvents: saved.cutEvents || [],
      ...(previous && { archivedSnapshotAt: new Date(previous.at).toISOString(),
        quality: saved.quality || current.quality, issues: saved.issues || current.issues }),
    },
  };
}

export async function localProductionReport(bindings, store, baseline, { fetcher, includeArea = true } = {}) {
  const stockPlans = includeArea ? await readLocalStockPlans(store, bindings.RITM_LOCAL_STOCK_SEED).catch(() => ({})) : {};
  const source = { ...baseline.value };
  for (const [key, plan] of Object.entries(stockPlans)) source[key] = { ...source[key], ...plan };
  const [measured, assemblyEvents] = await Promise.all([
    includeArea ? recoverLocalPrintingArea(source, null, bindings, fetcher) : source, readAssemblyV2Events(store),
  ]);
  const production = await readLocalPrintingState(measured, bindings.RITM_LOCAL_PRINTING_STATE);
  if (baseline.hasAssemblyArchive) {
    if (!baseline.retiredHistory.length) return overlayPrintingV2(production, assemblyEvents);
    // Historical Assembly work still needs its original position identities.
    const report = overlayPrintingV2({
      ...production, supplies: [...production.supplies, ...baseline.retiredHistory],
    }, assemblyEvents);
    return { ...report, supplies: report.supplies.slice(0, production.supplies.length) };
  }

  // Only new local positions have a known empty journal baseline.
  const local = overlayPrintingV2({ ...production, supplies: production.supplies.slice(baseline.historicalCount),
    _assemblyStages: { checkedAt: baseline.value.snapshotAt } }, assemblyEvents);
  return { ...local, supplies: [...production.supplies.slice(0, baseline.historicalCount), ...local.supplies] };
}
