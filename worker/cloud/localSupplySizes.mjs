import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { localSupplySizeKind } from "./localCatalogRouteProjection.mjs";
import { parsePrintingCatalogSize } from "./localPrintingArea.js";

const startKey = "localSupplySizeUpdatesStartedAt";
const checkedKey = "localSupplySizeUpdatesCheckedAt";
const scanInterval = 120_000;
const article = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const sku = (market, value) => market === "OZON" ? article(value).replace(/\(OZ\)$/u, "").trim() : article(value);
const machine = value => article(value).replace(/\s+/gu, " ");
const integer = value => Number.isSafeInteger(value) && value > 0;
const close = (left, right) => Number.isFinite(left) && Math.abs(left - right) < 1e-9;

function changedSize(row, cards, startedAt, now) {
  const matches = cards.filter(entry => entry.store === row.catalogStore &&
    sku(row.market, entry.article) === sku(row.market, row.article));
  if (matches.length !== 1) return null;
  const [entry] = matches;
  const editedAt = Date.parse(entry.sizeEditedAt);
  if (!(editedAt > startedAt && editedAt <= now) || machine(entry.machine) !== machine(row.machine) ||
      article(entry.printExtension) !== article(row.extension)) return null;
  const size = parsePrintingCatalogSize(entry.size);
  const sheetsInProduct = Number(entry.sheetsPerUnit);
  if (!size || !integer(sheetsInProduct)) return null;
  const { widthM, heightM } = size;
  const areaPerPiece = widthM * heightM * sheetsInProduct;
  const plannedArea = areaPerPiece * row.plan;
  if (!Number.isFinite(plannedArea) || plannedArea <= 0 || plannedArea > Number.MAX_SAFE_INTEGER) return null;
  const current = parsePrintingCatalogSize(row.size);
  if (close(current?.widthM, widthM) && close(current?.heightM, heightM) &&
      row.sheetsInProduct === sheetsInProduct && close(row.areaPerPiece, areaPerPiece)) return null;
  return { widthM, heightM, sheetsInProduct, areaPerPiece, plannedArea,
    size: entry.size.trim().replace(/\s*[xх×]\s*/iu, " × ") };
}

function prepare(row, geometry) {
  const { supplyId, department, rowId, rawUid, article, plan, machine, extension, revision, catalogStore } = row;
  const { size, areaPerPiece, sheetsInProduct, widthM, heightM, plannedArea } = geometry;
  const id = crypto.randomUUID();
  return { id, status: "pending", dimensions: { widthM, heightM, sheetsInProduct, plannedArea },
    intent: { operationId: id, shipmentName: row.supplyName, market: row.market, kind: "supply", geometryOnly: true,
      source: { supplyId, department, rowId, rawUid, article, plan, machine, extension, expectedRevision: revision, catalogStore },
      target: { supplyId, department, row: { id: rowId, rawUid, article, plan, machine, extension,
        store: catalogStore, size, areaPerPiece, sheetsInProduct } } } };
}

export async function runLocalSupplySizes(bindings, store, {
  fetcher = fetch, sendPrinting, readCatalog = readAssemblyProductionCatalog,
} = {}) {
  return store.withScope(async scope => {
    const now = store.now();
    const startedAt = scope.meta(startKey);
    if (!Number.isSafeInteger(startedAt)) {
      // Existing supply lines need an explicit repair. The scheduled job follows later edits.
      scope.meta(startKey, now);
      await scope.checkpoint();
      return 0;
    }
    let changed = 0;
    async function settle(operation, result) {
      if (result?.operationId !== operation.id || typeof result.status !== "string" ||
          result.status === "operation-conflict")
        throw new CloudError("local_supply_size_unconfirmed", "Печать не подтвердила обновление размера.", 503);
      const applied = ["applied", "already-applied"].includes(result.status);
      if (applied && result.targetRowId !== operation.intent.source.rowId)
        throw new CloudError("local_supply_size_unconfirmed", "Печать вернула другую строку поставки.", 503);
      scope.putOperation(localSupplySizeKind, { ...operation, status: applied ? "applied" : "blocked", outcome: result.status });
      if (applied) {
        scope.meta("localProductionRevision", Math.max(store.now(), (scope.meta("localProductionRevision") || 0) + 1));
        scope.log("printing", `Размер ${operation.intent.source.article} в поставке обновлён по справочнику.`, operation.id);
        changed++;
      }
      await scope.checkpoint();
    }
    for (const { kind, value } of scope.operations.values()) {
      if (kind !== localSupplySizeKind || value.status !== "pending") continue;
      const { result } = await sendPrinting(bindings, "route-cancel", { intent: value.intent });
      await settle(value, result);
    }
    if (now - (scope.meta(checkedKey) || 0) < scanInterval) return changed;
    const { rows } = await sendPrinting(bindings, "route-geometry-candidates", {});
    if (!Array.isArray(rows) || rows.length > 4_000)
      throw new CloudError("local_supply_size_unconfirmed", "Не удалось сверить состав поставок Печати.", 503);
    const candidates = rows.filter(row => row?.department === "roll" && ["OZON", "WB"].includes(row.market) &&
      ["1", "2"].includes(row.catalogStore) && typeof row.article === "string" && row.article.length > 0 &&
      row.article.length <= 120 && integer(row.plan) && Number.isSafeInteger(row.revision) && row.revision >= 0);
    for (const market of ["OZON", "WB"]) {
      const current = candidates.filter(row => row.market === market);
      const articles = [...new Set(current.map(row => article(row.article)))];
      for (let offset = 0; offset < articles.length; offset += 500) {
        const batch = articles.slice(offset, offset + 500);
        const wanted = new Set(batch);
        const cards = await readCatalog(bindings, market, batch, fetcher, { includeProductDetails: true, includeSizeEdits: true });
        const bySku = new Map();
        for (const entry of cards) {
          const key = sku(market, entry.article);
          if (!bySku.has(key)) bySku.set(key, []);
          bySku.get(key).push(entry);
        }
        for (const row of current) {
          if (!wanted.has(article(row.article))) continue;
          const geometry = changedSize(row, bySku.get(sku(market, row.article)) ?? [], startedAt, now);
          if (!geometry) continue;
          const operation = prepare(row, geometry);
          scope.putOperation(localSupplySizeKind, operation);
          await scope.checkpoint();
          const { result } = await sendPrinting(bindings, "route-apply", { intent: operation.intent });
          await settle(operation, result);
        }
      }
    }
    scope.meta(checkedKey, now);
    return changed;
  }, { waitMs: 1000 });
}
