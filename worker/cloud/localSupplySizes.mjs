import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { localSupplySizeKind } from "./localCatalogRouteProjection.mjs";
import { parsePrintingCatalogSheets, parsePrintingCatalogSize } from "./localPrintingArea.js";
import { reportGeometryReceipt } from "./localCatalogGeometryReport.mjs";

const startKey = "localSupplySizeUpdatesStartedAt";
const checkedKey = "localSupplySizeUpdatesCheckedAtV2";
const scanInterval = 120_000;
const article = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const machine = value => article(value).replace(/\s+/gu, " ");
const sku = (market, value) => market === "OZON" ? article(value).replace(/\(OZ\)$/u, "").trim() : article(value);
const integer = value => Number.isSafeInteger(value) && value > 0;
const close = (left, right) => Number.isFinite(left) && Math.abs(left - right) < 1e-9;

export function acceptCatalogGeometryRevision(scope, card) {
  if (!card) return true;
  const key = "localCatalogGeometryRevision:" + JSON.stringify([card.market, card.store, sku(card.market, card.article)]);
  const previous = scope.meta(key);
  if (Number.isSafeInteger(previous) && previous > card.editRevision) return false;
  if (previous !== card.editRevision) scope.meta(key, card.editRevision);
  return true;
}

function changedSize(row, cards, startedAt, now, confirmed, report) {
  const matches = cards.filter(entry => entry.store === row.catalogStore);
  if (matches.length !== 1) return null;
  const [entry] = matches;
  const editedAt = Date.parse(entry.sizeEditedAt);
  const catalogEdit = confirmed || (editedAt > startedAt && editedAt <= now);
  const fillMissing = row.fillMissing === true && (row.assigned === true || !catalogEdit);
  if (!catalogEdit && !fillMissing) return null;
  const routeMatches = machine(entry.machine) === machine(row.machine) &&
    article(entry.printExtension) === article(row.extension);
  if (!routeMatches && !report) return null;
  const size = parsePrintingCatalogSize(entry.size);
  const sheetsInProduct = parsePrintingCatalogSheets(entry.sheetsPerUnit);
  if (!size || sheetsInProduct === null) return null;
  const { widthM, heightM } = size;
  const areaPerPiece = widthM * heightM * sheetsInProduct;
  const plannedArea = areaPerPiece * row.plan;
  const validArea = Number.isFinite(plannedArea) && plannedArea > 0 && plannedArea <= Number.MAX_SAFE_INTEGER;
  const current = parsePrintingCatalogSize(row.size);
  const agrees = (before, after) => before == null || close(before, after);
  const matchesKnown = !fillMissing || (row.department === "roll" && row.areaPerPiece == null &&
    (!row.size || (close(current?.widthM, widthM) && close(current?.heightM, heightM))) &&
    agrees(row.widthM, widthM) && agrees(row.heightM, heightM) &&
    (row.sheetsInProduct == null || row.sheetsInProduct === sheetsInProduct));
  if (close(current?.widthM, widthM) && close(current?.heightM, heightM) &&
      row.sheetsInProduct === sheetsInProduct && close(row.areaPerPiece, areaPerPiece)) return null;
  if (report) {
    const job = { ...row, title: row.supplyName };
    if (row.started === true) {
      report.add("supply", job, "started", "work-exists");
      return null;
    }
    if (!routeMatches || row.geometryEligible === false || !validArea || !matchesKnown || !integer(row.plan) ||
        !Number.isSafeInteger(row.revision) || row.revision < 0) {
      report.add("supply", job, "blocked", !routeMatches ? "route-changed" : "position-unconfirmed");
      return null;
    }
  }
  if (!validArea || !matchesKnown) return null;
  return { widthM, heightM, sheetsInProduct, areaPerPiece, plannedArea, fillMissing,
    size: entry.size.trim().replace(/\s*[xх×]\s*/iu, " × ") };
}

function prepare(row, geometry) {
  const { supplyId, department, rowId, rawUid, article, plan, machine, extension, revision, catalogStore } = row;
  const { size, areaPerPiece, sheetsInProduct, widthM, heightM, plannedArea } = geometry;
  const id = crypto.randomUUID();
  return { id, status: "pending", dimensions: { widthM, heightM, sheetsInProduct, plannedArea },
    intent: { operationId: id, shipmentName: row.supplyName, market: row.market, kind: "supply", geometryOnly: true,
      ...(geometry.fillMissing && { fillMissing: true }),
      source: { supplyId, department, rowId, rawUid, article, plan, machine, extension, expectedRevision: revision, catalogStore },
      target: { supplyId, department, row: { id: rowId, rawUid, article, plan, machine, extension,
        store: catalogStore, size, areaPerPiece, sheetsInProduct } } } };
}

export async function runLocalSupplySizes(bindings, store, {
  fetcher = fetch, sendPrinting, readCatalog = readAssemblyProductionCatalog, catalogCard, report,
} = {}) {
  return store.withScope(async scope => {
    if (!acceptCatalogGeometryRevision(scope, catalogCard)) {
      report?.partial();
      return 0;
    }
    const now = store.now();
    let startedAt = scope.meta(startKey);
    if (!Number.isSafeInteger(startedAt)) {
      startedAt = now;
      scope.meta(startKey, startedAt);
      await scope.checkpoint();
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
      if (report && operation.catalogEditRevision === catalogCard.editRevision) {
        reportGeometryReceipt(report, "supply", { ...operation.intent.source, title: operation.intent.shipmentName }, result.status);
      }
    }
    for (const { kind, value } of scope.operations.values()) {
      if (kind !== localSupplySizeKind || value.status !== "pending") continue;
      if (catalogCard && (value.intent.market !== catalogCard.market ||
          value.intent.source.catalogStore !== catalogCard.store ||
          sku(catalogCard.market, value.intent.source.article) !== sku(catalogCard.market, catalogCard.article))) continue;
      if (report && !report.hasTime()) return changed;
      const { result } = await sendPrinting(bindings, "route-cancel", { intent: value.intent });
      await settle(value, result);
    }
    if (!catalogCard && now - (scope.meta(checkedKey) || 0) < scanInterval) return changed;
    if (report && !report.hasTime()) return changed;
    const filter = catalogCard && { market: catalogCard.market, store: catalogCard.store, article: catalogCard.article,
      ...(report && { includeStarted: true }) };
    const { rows } = await sendPrinting(bindings, "route-geometry-candidates", filter ? { filter } : {});
    if (!Array.isArray(rows) || rows.length > 4_000)
      throw new CloudError("local_supply_size_unconfirmed", "Не удалось сверить состав поставок Печати.", 503);
    const candidates = rows.filter(row => ["roll", "box"].includes(row?.department) && ["OZON", "WB"].includes(row.market) &&
      (!filter || filter.market === row.market && filter.store === row.catalogStore &&
        sku(row.market, row.article) === sku(row.market, filter.article)) && ["1", "2"].includes(row.catalogStore) && typeof row.article === "string" && row.article.length > 0 &&
      row.article.length <= 120 && (report || integer(row.plan) && Number.isSafeInteger(row.revision) && row.revision >= 0));
    for (const market of ["OZON", "WB"]) {
      const current = candidates.filter(row => row.market === market);
      const articles = [...new Set(current.map(row => article(row.article)))];
      for (let offset = 0; offset < articles.length; offset += 500) {
        const batch = articles.slice(offset, offset + 500);
        const wanted = new Set(batch);
        const cards = catalogCard
          ? batch.map(requested => ({ ...catalogCard, article: requested }))
          : await readCatalog(bindings, market, batch, fetcher, { includeProductDetails: true, includeSizeEdits: true });
        const bySku = new Map();
        for (const entry of cards) {
          const key = article(entry.article);
          if (!bySku.has(key)) bySku.set(key, []);
          bySku.get(key).push(entry);
        }
        for (const row of current) {
          if (!wanted.has(article(row.article))) continue;
          if (report && !report.hasTime()) return changed;
          const geometry = changedSize(row, bySku.get(article(row.article)) ?? [], startedAt, now, Boolean(catalogCard), report);
          if (!geometry) continue;
          const operation = prepare(row, geometry);
          if (report) operation.catalogEditRevision = catalogCard.editRevision;
          scope.putOperation(localSupplySizeKind, operation);
          await scope.checkpoint();
          const { result } = await sendPrinting(bindings, "route-apply", { intent: operation.intent });
          await settle(operation, result);
        }
      }
    }
    if (!catalogCard) scope.meta(checkedKey, now);
    return changed;
  }, { waitMs: 1000 });
}
