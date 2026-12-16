import { createHmac, randomUUID } from "node:crypto";
import { missingPrintingSupplies, insertPrintingSupply, retirePrintingPositions, retirePrintingSupplies } from "./office-print-inbox.mjs";
import { pendingStockLists, syncPrintingStock, syncStockCreationDates, validateStockLists } from "./office-stock-inbox.mjs";

const mainRitm = "https://ritm-erp.zinovevkirill234.chatgpt.site";
const feedPath = "/api/printing-workspace-feed";
const maxNewPerDepartment = 12;

export function createPrintingSync({ dbFile, secret, activatedAt, origin = mainRitm, testing = false, fetcher = fetch,
  now = Date.now, writePrinting = write => write() }) {
  if (!Number.isSafeInteger(activatedAt) || activatedAt < 1 || !/^[a-f0-9]{64}$/.test(secret || "") || (origin !== mainRitm &&
      !(testing && /^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/.test(origin)))) {
    throw new Error("Связь с главным РИТМом не настроена.");
  }

  async function get(params) {
    const route = feedPath + "?" + new URLSearchParams({ ...params, since: String(activatedAt) });
    const at = String(now()), nonce = randomUUID();
    const signature = createHmac("sha256", secret).update(JSON.stringify([1, "GET", route, at, nonce])).digest("hex");
    const response = await fetcher(origin + route, {
      headers: {
        "Accept": "application/json",
        "X-Assembly-V2-At": at,
        "X-Assembly-V2-Nonce": nonce,
        "X-Assembly-V2-Signature": signature,
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 409) return null;
    if (!response.ok) throw new Error("Главный РИТМ вернул HTTP " + response.status);
    const data = await response.json();
    if (data?.stale !== false || !Number.isSafeInteger(data.sourceRevision) || data.sourceRevision < 1) {
      throw new Error("Главный РИТМ ещё не подтвердил актуальный состав.");
    }
    return data;
  }

  async function syncDepartment(department) {
    const list = await get({ department });
    if (!list) return { deferred: true, supplies: 0 };
    if (!Array.isArray(list.supplies)) throw new Error("Печатная лента вернула неверный список.");
    const retiredSupplyIds = Object.hasOwn(list, 'retiredSupplyIds') ? list.retiredSupplyIds : [];
    await writePrinting(() => retirePrintingSupplies({ dbFile, supplies: list.supplies, retiredSupplyIds, department }));
    if (list.retiredPositions !== undefined)
      await writePrinting(() => retirePrintingPositions({ dbFile, retiredPositions: list.retiredPositions, department }));
    const eligible = list.supplies.filter(supply => Date.parse(supply?.createdAt) >= activatedAt);
    const pending = missingPrintingSupplies({ dbFile, supplies: eligible, department });
    let supplies = 0, skipped = 0;
    for (const supply of pending.slice(0, maxNewPerDepartment)) {
      const detail = await get({ department, supply: supply.id, revision: String(list.sourceRevision) });
      if (!detail || detail.sourceRevision !== list.sourceRevision) return { deferred: true, supplies, skipped };
      if (detail.id !== supply.id || !detail.detailsAvailable || !Array.isArray(detail.rows) ||
          detail.rows.length !== supply.count) {
        skipped++;
        continue;
      }
      const result = await writePrinting(() => insertPrintingSupply({ dbFile, supply, rows: detail.rows, department }));
      if (result?.inserted) supplies++;
    }
    return { deferred: pending.length > maxNewPerDepartment || skipped > 0, supplies, skipped };
  }

  async function syncStocks(department) {
    const list = await get({ department, stock: '1' });
    if (!list) return { deferred: true, changed: 0 };
    const { stockMode } = list;
    validateStockLists(list.supplies, department, stockMode, list.sourceRevision);
    await writePrinting(() => syncStockCreationDates({ dbFile, supplies: list.supplies, department, stockMode }));
    let changed = 0;
    for (const supply of pendingStockLists({ dbFile, supplies: list.supplies, sourceRevision: list.sourceRevision, stockMode })) {
      const detail = await get({ department, stock: '1', supply: supply.id, revision: String(list.sourceRevision) });
      if (!detail || detail.sourceRevision !== list.sourceRevision) return { deferred: true, changed };
      if (detail.id !== supply.id || !detail.detailsAvailable || detail.stockMode !== stockMode ||
        (stockMode === 'local' && detail.stockRevision !== supply.stockRevision)) {
        throw new Error('Главный РИТМ не подтвердил состав запасов.');
      }
      const result = await writePrinting(() => syncPrintingStock({ dbFile, supply, rows: detail.rows, archivedUids: detail.archivedUids,
        department, sourceRevision: (stockMode === 'local' ? supply.stockRevision : undefined) ?? detail.sourceRevision,
        stockMode }));
      changed += result.changed;
    }
    return { deferred: false, changed };
  }

  return async function syncPrinting() {
    const [box, roll, boxStocks, rollStocks] = await Promise.allSettled([
      syncDepartment('box'), syncDepartment('roll'), syncStocks('box'), syncStocks('roll'),
    ]);
    return { box, roll, stocks: { box: boxStocks, roll: rollStocks } };
  };
}
