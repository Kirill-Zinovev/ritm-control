import { overlayPrintingV2, readAssemblyV2Events } from "./assemblyV2Events.js";
import { readLocalPrintingState } from "./local-printing-state.mjs";
import { recoverLocalPrintingArea } from "./localPrintingArea.js";
import { localProductionSource, withImportedProduction } from "./localProduction.js";
import { readLocalStockPlans } from "./localStocks.js";

export async function localProductionBaseline(bindings, store) {
  const [{ snapshot, scope }, previous] = await Promise.all([
    localProductionSource(store),
    store.snapshot("printing"),
  ]);
  const saved = withImportedProduction(previous?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
  const current = snapshot.value;
  return {
    localSupplies: scope.meta("productionSupplies"),
    historicalCount: saved.supplies?.length || 0,
    hasAssemblyArchive: Boolean(saved._assemblyStages),
    value: {
      ...saved,
      ...current,
      supplies: [...(saved.supplies || []), ...current.supplies],
      sheets: [...(saved.sheets || []), ...current.sheets],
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
  if (baseline.hasAssemblyArchive) return overlayPrintingV2(production, assemblyEvents);

  // Only new local positions have a known empty journal baseline.
  const local = overlayPrintingV2({ ...production, supplies: production.supplies.slice(baseline.historicalCount),
    _assemblyStages: { checkedAt: baseline.value.snapshotAt } }, assemblyEvents);
  return { ...local, supplies: [...production.supplies.slice(0, baseline.historicalCount), ...local.supplies] };
}
