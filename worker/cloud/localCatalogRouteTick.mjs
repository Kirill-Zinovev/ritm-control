import { deliverLayoutChanges } from "./layoutCatalogMoves.js";
import { collectRouteDifferences } from "./catalogSupplySweep.mjs";
import { CloudError } from "./access.js";
import { readAssemblyCatalogRoutePage, readAssemblyCatalogRouteProof, setAssemblyCatalogRouteHold } from "./assembly-v2-catalog-routing.mjs";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { machineDepartment } from "../../agent/productionSupplies.js";
import { catalogRouteSource, planLocalCatalogRoute } from "./localCatalogRoutePlan.mjs";
import { localCatalogRouteKind, projectLocalCatalogRoutes } from "./localCatalogRouteProjection.mjs";
import { localProductionSource } from "./localProduction.js";
import { followLayoutCatalogChanges } from "./localLayoutWorkflow.js";
import { runLocalStockRoutes } from "./localStocks.js";
import { acceptCatalogGeometryRevision, runLocalSupplySizes } from "./localSupplySizes.mjs";
import { parsePrintingCatalogSheets, parsePrintingCatalogSize } from "./localPrintingArea.js";
import { createLocalCatalogGeometryReport } from "./localCatalogGeometryReport.mjs";

const startKey = "localCatalogRouteStartedAt";
const cursorKey = "localCatalogRouteCursor";
const key = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const articleKey = value => key(value).replace(/\(OZ\)$/iu, "").trim();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function validLocalCatalogRouteReplay(input) {
  if (!input || Object.keys(input).length !== 6) return false;
  const { auditId, previousCursor, shipmentId, sourceSupplyId, sourceRowId, expectedPlan } = input;
  return typeof auditId === "string" && uuid.test(auditId) &&
    typeof previousCursor === "string" && /^v1:[1-9]\d{0,15}:[a-f0-9-]{36}$/i.test(previousCursor) &&
    typeof shipmentId === "string" && shipmentId.startsWith("RITM-SUPPLY-") && uuid.test(shipmentId.slice(12)) &&
    typeof sourceSupplyId === "string" && /^RITM_LOCAL_D1_(?:BOX|ROLL)_PRINTING:[1-9]\d{0,15}$/.test(sourceSupplyId) &&
    typeof sourceRowId === "string" && /^[a-z0-9_:.()-]{1,250}$/i.test(sourceRowId) &&
    Number.isSafeInteger(expectedPlan) && expectedPlan > 0;
}

const replayBlocked = reason => ({ status: "blocked", reason });
const replayReceipt = (status, { id, intent }) => ({ status, operationId: id,
  targetSupplyId: intent.target.supplyId, targetRowId: intent.target.row.id });

function exactReplayTarget(replay, operation) {
  return operation?.changeId === replay.auditId && operation.assembly?.shipmentId === replay.shipmentId &&
    operation.intent?.source.supplyId === replay.sourceSupplyId && operation.intent.source.rowId === replay.sourceRowId &&
    operation.intent.source.plan === replay.expectedPlan;
}

async function printingRequest(bindings, action, input) {
  const response = await bindings.RITM_LOCAL_PRINTING_STATE.fetch("https://printing.internal/" + action, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  if (!response.ok) throw new CloudError("local_route_printing_unavailable", "Печать пока не подтвердила состояние задания.", 503);
  const value = await response.json();
  if (value.ok !== true) throw new CloudError("local_route_printing_unavailable", "Печать пока не подтвердила состояние задания.", 503);
  return value;
}

function departmentChanged(change) {
  const before = machineDepartment(change.before.machine), after = machineDepartment(change.after.machine);
  return before && after && before !== after;
}

function previousReceipt(scope, change, from) {
  return [...scope.operations.values()].find(record => {
    const source = record.value?.intent?.source;
    return record.kind === localCatalogRouteKind && record.value.changeId === change.id &&
      source?.supplyId === from.supplyId && source.rowId === from.rowId;
  })?.value;
}

async function confirm(scope, store, operation, result) {
  if (result?.operationId !== operation.id || result.targetRowId !== operation.intent.target.row.id ||
      !["applied", "already-applied"].includes(result.status)) {
    throw new CloudError("local_route_receipt_invalid", "Печать вернула другой идентификатор переноса.", 503);
  }
  const confirmed = { ...operation, status: "applied", retireHold: true, updatedAt: new Date(store.now()).toISOString() };
  scope.putOperation(localCatalogRouteKind, confirmed);
  const target = operation.intent.target;
  if (target.department === "box" && target.row.extension === "X" && operation.assembly) {
    const { shipmentId } = operation.assembly;
    scope.putOperation("layout-intake", {
      id: "move-" + operation.id, sourceKind: "supply", sourceId: shipmentId, sourceName: operation.intent.shipmentName,
      movedArticle: target.row.article, status: "pending",
    });
  }
  scope.meta("localProductionRevision", Math.max(store.now(), (scope.meta("localProductionRevision") || 0) + 1));
  await scope.checkpoint();
  return confirmed;
}

function holdInput(operation, action, fields = {}) {
  const { shipmentId, externalId } = operation.assembly;
  return { shipmentId, externalId, moveId: operation.id, action, ...fields };
}

function isHoldConflict(error) {
  return error?.code === "zzz_catalog_route_hold_conflict";
}

function printedMove(result) {
  return ["applied", "already-applied"].includes(result.status);
}

function checkResult(operation, result) {
  if (result?.operationId !== operation.id || typeof result.status !== "string") {
    throw new CloudError("local_route_receipt_invalid", "Печать не подтвердила состояние переноса.", 503);
  }
}

function heldForMove(hold, operation) {
  const { intent, assembly } = operation;
  const proof = hold?.proof;
  return hold?.moveId === operation.id && hold.state === "held" && proof?.ready === false &&
    proof.supplyId === assembly.shipmentId && proof.positionId === assembly.externalId &&
    proof.market === intent.market && proof.store === assembly.store && proof.plan === intent.source.plan &&
    articleKey(proof.sku) === articleKey(intent.source.article);
}

export async function runLocalCatalogRouteTick(bindings, store, options = {}) {
  if (!options.replay && !options.dryRun) await deliverLayoutChanges(bindings, options.fetcher);
  const supplies = await runSupplyCatalogRoutes(bindings, store, options);
  if (options.replay || options.dryRun) return supplies;
  const routeOptions = { sendPrinting: printingRequest, ...options };
  const stocks = bindings.RITM_LOCAL_STOCK_ROUTING === "true" && await runLocalStockRoutes(bindings, store, {
    ...routeOptions, reviewOnly: bindings.RITM_LOCAL_CATALOG_ROUTE_REVIEW_ACTIVE === "true" });
  const sizes = bindings.RITM_LOCAL_SUPPLY_SIZE_SYNC === "true" && await runLocalSupplySizes(bindings, store, routeOptions);
  return { ...supplies, ...(stocks && { stockApplied: stocks.applied }), ...(sizes !== false && { supplySizeApplied: sizes }) };
}

export async function syncLocalCatalogGeometry(bindings, store, input, {
  fetcher = fetch, sendPrinting = printingRequest, readCatalog = readAssemblyProductionCatalog,
} = {}) {
  const report = createLocalCatalogGeometryReport();
  const { market, store: shop, article, size, sheetsPerUnit, machine, printExtension, editRevision } = input ?? {};
  if (!["OZON", "WB"].includes(market) || !["1", "2"].includes(shop) ||
      typeof article !== "string" || !article.trim() || article.length > 120 ||
      ![size, sheetsPerUnit, machine, printExtension].every(value => typeof value === "string" && value.length <= 160) ||
      !Number.isSafeInteger(editRevision) || editRevision < 1)
    throw new CloudError("local_catalog_geometry_invalid", "Не подтверждены реквизиты изменения справочника.", 400);
  const target = article.trim().normalize("NFC").toUpperCase();
  const found = await readCatalog(bindings, market, [target], fetcher,
    { includeProductDetails: true, includeSizeEdits: true });
  const exact = found.filter(row => row.store === shop && key(row.article) === target);
  if (exact.length !== 1)
    throw new CloudError("local_catalog_geometry_unconfirmed", "Не удалось сверить карточку для Печати.", 503);
  const [card] = exact;
  if (Number.isSafeInteger(card.editRevision) && card.editRevision > editRevision) return { ok: true, status: "superseded" };
  const sheets = parsePrintingCatalogSheets(card.sheetsPerUnit);
  const sameSheets = sheets === null ? card.sheetsPerUnit === sheetsPerUnit : sheets === parsePrintingCatalogSheets(sheetsPerUnit);
  if (card.editRevision !== editRevision || card.size !== size || !sameSheets ||
      key(card.machine) !== key(machine) || key(card.printExtension) !== key(printExtension))
    throw new CloudError("local_catalog_geometry_unconfirmed", "Справочник изменился при обновлении Печати.", 409);
  const catalogCard = { ...card, market };
  if (!parsePrintingCatalogSize(card.size) || sheets === null) {
    await store.withScope(scope => acceptCatalogGeometryRevision(scope, catalogCard), { waitMs: 1000 });
    return { ok: true, status: "incomplete" };
  }
  const options = { catalogCard, fetcher, sendPrinting, report };
  const suppliesUpdated = await runLocalSupplySizes(bindings, store, options);
  const stock = bindings.RITM_LOCAL_STOCK_ROUTING === "true" && report.hasTime()
    ? await runLocalStockRoutes(bindings, store, { ...options, reviewOnly: true }) : { applied: 0 };
  return { ok: true, status: "applied", suppliesUpdated, stockUpdated: stock.applied, report: report.finish() };
}

async function runSupplyCatalogRoutes(bindings, store, {
  fetcher = fetch, readPage = readAssemblyCatalogRoutePage, readProof = readAssemblyCatalogRouteProof,
  readCatalog = readAssemblyProductionCatalog, readSupplies = localProductionSource, sendPrinting = printingRequest,
  setHold = setAssemblyCatalogRouteHold, replay, dryRun = false,
} = {}) {
  return store.withScope(async scope => {
    const started = scope.meta(startKey);
    if (!started) {
      if (replay) return replayBlocked("route_not_initialized");
      scope.meta(startKey, store.now());
      await scope.checkpoint();
      return { ok: true, initialized: true, applied: 0 };
    }

    let applied = 0, blocked = 0;
    async function settle(operation, result, reason) {
      checkResult(operation, result);
      if (printedMove(result)) {
        const confirmed = await confirm(scope, store, operation, result);
        applied++;
        return confirmed;
      }
      if (result.status !== "cancelled") {
        throw new CloudError("local_route_cancel_unconfirmed", "Печать не подтвердила отмену переноса.", 503);
      }
      if (operation.assembly) {
        await setHold(bindings, holdInput(operation, "release"), fetcher);
      }
      scope.putOperation(localCatalogRouteKind, { ...operation, status: "blocked", reason });
      await scope.checkpoint();
      blocked++;
      return null;
    }

    async function cancel(operation, reason) {
      const { result } = await sendPrinting(bindings, "route-cancel", { intent: operation.intent });
      return settle(operation, result, reason);
    }

    const unresolved = new Map();
    for (const { kind, value } of scope.operations.values()) {
      if (kind !== localCatalogRouteKind) continue;
      if (replay) {
        if (!exactReplayTarget(replay, value)) continue;
        if (value.status === "applied") return replayReceipt("already-applied", value);
        if (value.status === "blocked") return replayBlocked(value.reason);
        if (value.status === "pending" && dryRun) return replayReceipt("ready", value);
      }
      if (value.status === "applied" && value.retireHold && value.assembly) {
        try {
          await setHold(bindings, holdInput(value, "release", { requireInactive: true }), fetcher);
          scope.putOperation(localCatalogRouteKind, { ...value, retireHold: false });
          await scope.checkpoint();
        } catch (error) {
          if (!isHoldConflict(error)) throw error;
        }
      }
      if (value.status !== "pending") continue;
      const { result } = await sendPrinting(bindings, "route-receipt", { intent: value.intent });
      if (result) {
        const confirmed = await settle(value, result, "cancelled");
        if (replay) return confirmed ? replayReceipt("already-applied", confirmed) : replayBlocked("cancelled");
      }
      else unresolved.set(value.id, value);
    }

    const cursor = replay?.previousCursor ?? scope.meta(cursorKey) ?? null;
    const page = await readPage(bindings, cursor, fetcher);
    const recent = page.changes.filter(change => Date.parse(change.createdAt) >= started &&
      (!replay || change.id === replay.auditId));
    if (!replay && !dryRun) await followLayoutCatalogChanges(bindings, recent.filter(change => !change.reapply), fetcher, readCatalog);
    const changes = recent.filter(change => change.routeConfirmation || departmentChanged(change));
    let swept;
    if (!replay && !dryRun && !changes.length && !page.hasMore && !unresolved.size &&
        bindings.RITM_LOCAL_CATALOG_ROUTE_REVIEW_ACTIVE === "true") {
      swept = await readSupplies(store);
      changes.push(...await collectRouteDifferences({production:swept,scope,bindings,readCatalog,fetcher}));
    }
    if (!changes.length) {
      for (const operation of unresolved.values()) await cancel(operation, "catalog_route_changed");
      if (replay) return replayBlocked("catalog_route_changed");
      if (page.nextCursor && page.nextCursor !== cursor) scope.meta(cursorKey, page.nextCursor);
      return { ok: true, applied, blocked, pending: page.hasMore };
    }
    const stockReviews = replay ? [] : changes.filter(change => change.routeConfirmation && ["OZON", "WB"].includes(change.after.market) &&
      (!change.reapply || change.routeConfirmation.choices.some(choice => choice.kind === "stock")));
    for (const change of stockReviews) {
      scope.putOperation("local-catalog-stock-review", { id: change.reapply ? change.id : change.after.id, after: change.after, changeId: change.id,
        ...(change.reapply && { reapply: true, before: change.before }),
        choices: change.routeConfirmation.choices.filter(choice => choice.kind === "stock") });
    }
    if (stockReviews.length) await scope.checkpoint();
    const supplyChanges = changes.filter(change => !change.routeConfirmation ||
      change.routeConfirmation.choices.some(choice => choice.kind === "supply"));
    const production = swept ?? (supplyChanges.length ? await readSupplies(store) : null);
    const registry = new Map((production?.scope.meta("productionSupplies") || []).map(supply => [supply.id,supply]));
    let orders = production?.snapshot.value.supplies ?? [];
    for (const change of supplyChanges) {
      const { market, article } = change.after;
      const selected = change.routeConfirmation && new Map(change.routeConfirmation.choices.filter(choice => choice.kind === "supply")
        .map(choice => [choice.id, choice]));
      const matching = orders.filter(order => (!change.reconcile ||
          (change.reconcile.supplyId === order.printingSupplyId && change.reconcile.rowId === order.printingPositionId)) &&
        articleKey(order.article) === articleKey(article) &&
        order.sourceId === machineDepartment(change.before.machine) + "-printing" &&
        (!replay || (order.assemblyShipmentId === replay.shipmentId && order.printingSupplyId === replay.sourceSupplyId &&
          order.printingPositionId === replay.sourceRowId && order.quantity === replay.expectedPlan)));
      if (!matching.length) continue;
      const catalogEntries = await readCatalog(bindings, market, [...new Set(matching.map(row => key(row.article)))], fetcher,
        { includePhotos: true, includeProductDetails: true });
      if (change.reconcile) {
        const exact = catalogEntries.filter(c => c.store===change.after.store && articleKey(c.article)===articleKey(article));
        if (exact.length!==1 || key(exact[0].machine)!==key(change.after.machine) ||
            key(exact[0].printExtension)!==key(change.after.printExtension)) continue;
      }
      for (const order of matching) {
        const shipment = registry.get(order.assemblyShipmentId);
        const from = catalogRouteSource(order, shipment);
        if (!from) continue;
        const choice = selected?.get(JSON.stringify(["supply", from.supplyId, from.rowId]));
        if (selected && !choice) continue;
        const previous = previousReceipt(scope, change, from);
        if (previous?.status === "applied" || previous?.status === "blocked") continue;
        const [printing, assemblyFact] = await Promise.all([
          sendPrinting(bindings, "route-probe", { source: { supplyId: from.supplyId, rowId: from.rowId } }),
          readProof(bindings, { shipmentId: shipment.id, externalId: from.assemblyPositionId }, fetcher, { allowReady: true }),
        ]);
        if (!assemblyFact) {
          if (replay) return replayBlocked("assembly_unconfirmed_or_started");
          blocked++;
          continue;
        }
        const plan = planLocalCatalogRoute({change,order,shipment,orders,catalogEntries,choice,
          printingFact:printing.source,assemblyFact,allowReady:true,preservePlan: Boolean(replay || change.reconcile || (!choice && !change.reapply && !change.routeConfirmation))});
        if (plan.status !== "ready") {
          if (replay) return replayBlocked(plan.reason);
          blocked++;
          continue;
        }
        const { intent, projection } = plan;
        const assembly = { shipmentId: shipment.id, externalId: from.assemblyPositionId, store: assemblyFact.store };
        if (previous && JSON.stringify(previous.intent) !== JSON.stringify(intent)) continue;
        const operation = previous ?? { id: intent.operationId, changeId: change.id, intent, projection, assembly,
          status: "pending", createdAt: new Date(store.now()).toISOString() };
        if (replay && dryRun) return replayReceipt("ready", operation);
        unresolved.delete(operation.id);
        scope.putOperation(localCatalogRouteKind, operation);
        await scope.checkpoint();
        let hold;
        try {
          hold = await setHold(bindings, holdInput(operation, "hold"), fetcher);
        } catch (error) {
          if (!isHoldConflict(error)) throw error;
        }
        let confirmed;
        if (heldForMove(hold, operation)) {
          await scope.checkpoint();
          const { result } = await sendPrinting(bindings, "route-apply", { intent });
          checkResult(operation, result);
          confirmed = printedMove(result) ? await settle(operation, result) : await cancel(operation, result.status);
        } else {
          confirmed = await cancel(operation, "assembly_hold_unconfirmed");
        }
        if (confirmed) orders = projectLocalCatalogRoutes(orders, new Map([[confirmed.id,{kind:localCatalogRouteKind,value:confirmed}]]));
        if (replay) return confirmed ? replayReceipt("applied", confirmed) : replayBlocked(previousReceipt(scope, change, from)?.reason ?? "move_unconfirmed");
      }
    }
    for (const operation of unresolved.values()) await cancel(operation, "catalog_route_changed");
    if (replay) return replayBlocked("position_unconfirmed");
    if (page.nextCursor && page.nextCursor !== cursor) scope.meta(cursorKey, page.nextCursor);
    return { ok: true, applied, blocked, pending: page.hasMore };
  }, { waitMs: 1000 });
}
