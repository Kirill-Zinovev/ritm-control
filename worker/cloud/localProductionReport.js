import { overlayPrintingV2, readAssemblyV2Events } from "./assemblyV2Events.js";
import { localPrintingRevision, readLocalPrintingState } from "./local-printing-state.mjs";
import { recoverLocalPrintingArea } from "./localPrintingArea.js";
import { excludeLocalRetiredPositions, localProductionSource, withImportedProduction } from "./localProduction.js";
import { localStockPlanRevision, readLocalStockPlans } from "./localStocks.js";

export const localAssemblyPackingLinksKey = "localAssemblyPackingLinks";

const partKey = (sourceId, documentId, sheetId) => JSON.stringify([sourceId, documentId, sheetId]);
const reportRevision = (supply, stock, assembly, printing) =>
  `local:${supply || 0}:${stock ?? "unavailable"}:${assembly}:${printing ?? "unavailable"}`;
const cachedAssemblyEvents = new WeakMap();
const maxCachedEvents = 15_000;
const eventCacheMs = 60_000;

async function localReportAssemblyEvents(bindings, store) {
  const binding = bindings.DB ?? store.db;
  const stamp = await store.db.prepare(`SELECT
    (SELECT count(*) FROM assembly_v2_work_events) AS count,
    (SELECT hash FROM assembly_v2_work_events ORDER BY rowid DESC LIMIT 1) AS tail`).first();
  if (!stamp || stamp.count > maxCachedEvents) return readAssemblyV2Events(store);
  const now = store.now();
  const cached = cachedAssemblyEvents.get(binding);
  if (cached?.count === stamp.count && cached.tail === stamp.tail && cached.expiresAt > now)
    return cached.events;

  // The receiving journal is append-only. A cancellation or a repair is a
  // separate event. The catalog and the resulting report still run fresh.
  const entry = { ...stamp, expiresAt: now + eventCacheMs };
  entry.events = readAssemblyV2Events(store).then(events => {
    if (events.length !== stamp.count && cachedAssemblyEvents.get(binding) === entry)
      cachedAssemblyEvents.delete(binding);
    return events;
  }, error => {
    if (cachedAssemblyEvents.get(binding) === entry) cachedAssemblyEvents.delete(binding);
    throw error;
  });
  cachedAssemblyEvents.set(binding, entry);
  return entry.events;
}

export async function readLocalProductionReportRevision(bindings, store) {
  const [supply, stock, events, printing] = await Promise.all([
    store.readMeta("localProductionRevision"),
    localStockPlanRevision(store),
    store.db.prepare("select count(*) as count from assembly_v2_work_events").first("count"),
    localPrintingRevision(bindings.RITM_LOCAL_PRINTING_STATE),
  ]);
  return reportRevision(supply, stock, events, printing);
}

export async function localProductionBaseline(bindings, store) {
  const [{ snapshot, scope, retirements, removals, savedRevision }, previous, packingPositionLinks] = await Promise.all([
    localProductionSource(store),
    store.snapshot("printing"),
    store.readMeta(localAssemblyPackingLinksKey),
  ]);
  const saved = withImportedProduction(previous?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
  const current = snapshot.value;
  const retiredParts = new Set(retirements.flatMap(({ parts }) => parts.map(({ department, documentId, sheetId }) =>
    partKey(`${department}-printing`, documentId, sheetId))));
  const isRetired = item => retiredParts.has(partKey(item.sourceId, item.spreadsheetId, item.sheetId));
  // An edited import keeps its original physical keys. Only the current projection
  // is live. Keep retired rows for matching the historical packing journal.
  const replaced = new Set(current.sheets.map(s => partKey(s.sourceId,s.spreadsheetId,s.sheetId)));
  const archived = item => !replaced.has(partKey(item.sourceId,item.spreadsheetId,item.sheetId));
  const historicalSupplies = excludeLocalRetiredPositions((saved.supplies || []).filter(order => archived(order) && !isRetired(order)), removals);
  const activeHistory = new Set(historicalSupplies);
  const retiredHistory = (saved.supplies || []).filter(order => archived(order) && !activeHistory.has(order));
  return {
    localSupplies: scope.meta("productionSupplies"),
    savedRevision,
    historicalCount: historicalSupplies.length,
    hasAssemblyArchive: Boolean(saved._assemblyStages),
    packingPositionLinks,
    retiredHistory,
    value: {
      ...saved,
      ...current,
      supplies: [...historicalSupplies, ...current.supplies],
      sheets: [...(saved.sheets || []).filter(sheet => archived(sheet) && !isRetired(sheet)), ...current.sheets],
      events: saved.events || [],
      cutEvents: saved.cutEvents || [],
      ...(previous && { archivedSnapshotAt: new Date(previous.at).toISOString(),
        quality: saved.quality || current.quality, issues: saved.issues || current.issues }),
    },
  };
}

export async function localProductionReport(bindings, store, baseline, { fetcher, includeArea = true, includeRevision = false } = {}) {
  const { stockPlanRevision, ...stockPlans } = includeArea
    ? await readLocalStockPlans(store, bindings.RITM_LOCAL_STOCK_SEED, { includeConfirmedLists: includeRevision }).catch(() => ({})) : {};
  const source = { ...baseline.value };
  for (const [key, plan] of Object.entries(stockPlans)) source[key] = { ...source[key], ...plan };
  const missingStocks = ["stockRoll", "stockBox"].filter(key => !stockPlans[key]);
  if (includeRevision) {
    for (const key of missingStocks) {
      source[key] = { status: "unavailable", orders: [], reason: "Не удалось подтвердить актуальный состав запасов." };
    }
  }
  const [measured, assemblyEvents] = await Promise.all([
    includeArea ? recoverLocalPrintingArea(source, null, bindings, fetcher) : source, localReportAssemblyEvents(bindings, store),
  ]);
  const production = await readLocalPrintingState(measured, bindings.RITM_LOCAL_PRINTING_STATE, { includeRevision });
  if (includeRevision) {
    production.productionRevision = reportRevision(baseline.savedRevision, stockPlanRevision, assemblyEvents.length,
      production.localPrinting.revision);
    const unavailable = [
      production.localPrinting.state !== "ready" && "факты печати и порезки",
      [stockPlans.stockRoll, stockPlans.stockBox].some(plan => !plan?.workspaceReady) && "полный состав запасов",
    ].filter(Boolean);
    if (unavailable.length) {
      production.stale = true;
      production.staleReason = `Не удалось подтвердить ${unavailable.join(" и ")}. Отчёт обновится после восстановления связи.`;
    } else if (production.localPrinting.revision === null) {
      production.stale = true;
      production.refreshInProgress = true;
      production.staleReason = "Данные печати изменились во время сверки. Обновляем отчёт.";
    }
  }
  const packing = { packingPositionLinks: baseline.packingPositionLinks };
  if (baseline.hasAssemblyArchive) {
    if (!baseline.retiredHistory.length) return overlayPrintingV2(production, assemblyEvents, packing);
    // Historical Assembly work still needs its original position identities.
    const report = overlayPrintingV2({
      ...production, supplies: [...production.supplies, ...baseline.retiredHistory],
    }, assemblyEvents, packing);
    return { ...report, supplies: report.supplies.slice(0, production.supplies.length) };
  }

  // Only new local positions have a known empty journal baseline.
  const local = overlayPrintingV2({ ...production, supplies: production.supplies.slice(baseline.historicalCount),
    _assemblyStages: { checkedAt: baseline.value.snapshotAt } }, assemblyEvents, packing);
  return { ...local, supplies: [...production.supplies.slice(0, baseline.historicalCount), ...local.supplies] };
}
