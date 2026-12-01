import { CloudError } from "./access.js";
import { readAssemblyCatalogRoutePage, readAssemblyCatalogRouteProof, setAssemblyCatalogRouteHold } from "./assembly-v2-catalog-routing.mjs";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { machineDepartment } from "../../agent/productionSupplies.js";
import { catalogRouteSource, planLocalCatalogRoute } from "./localCatalogRoutePlan.mjs";
import { localCatalogRouteKind, projectLocalCatalogRoutes } from "./localCatalogRouteProjection.mjs";
import { localProductionSource } from "./localProduction.js";

const startKey = "localCatalogRouteStartedAt";
const cursorKey = "localCatalogRouteCursor";
const key = value => String(value ?? "").trim().normalize("NFC").toUpperCase();
const articleKey = value => key(value).replace(/\(OZ\)$/iu, "").trim();

async function printingRequest(bindings, action, input) {
  const response = await bindings.RITM_LOCAL_PRINTING_STATE.fetch("https://printing.internal/" + action, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  if (!response.ok) throw new CloudError("local_route_printing_unavailable", "Печать пока не подтвердила состояние задания.", 503);
  const value = await response.json();
  if (value.ok !== true) throw new CloudError("local_route_printing_unavailable", "Печать пока не подтвердила состояние задания.", 503);
  return value;
}

function routeChanged(change) {
  const before = machineDepartment(change.before.machine), after = machineDepartment(change.after.machine);
  return before && after && before !== after && key(change.before.printExtension) !== key(change.after.printExtension);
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

export async function runLocalCatalogRouteTick(bindings, store, {
  fetcher = fetch, readPage = readAssemblyCatalogRoutePage, readProof = readAssemblyCatalogRouteProof,
  readCatalog = readAssemblyProductionCatalog, readSupplies = localProductionSource, sendPrinting = printingRequest,
  setHold = setAssemblyCatalogRouteHold,
} = {}) {
  return store.withScope(async scope => {
    const started = scope.meta(startKey);
    if (!started) {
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
      if (result) await settle(value, result, "cancelled");
      else unresolved.set(value.id, value);
    }

    const cursor = scope.meta(cursorKey) ?? null;
    const page = await readPage(bindings, cursor, fetcher);
    const changes = page.changes.filter(change => Date.parse(change.createdAt) >= started && routeChanged(change));
    if (!changes.length) {
      for (const operation of unresolved.values()) await cancel(operation, "catalog_route_changed");
      if (page.nextCursor && page.nextCursor !== cursor) scope.meta(cursorKey, page.nextCursor);
      return { ok: true, applied, blocked, pending: page.hasMore };
    }
    const production = await readSupplies(store);
    const registry = new Map((production.scope.meta("productionSupplies") || []).map(supply => [supply.id,supply]));
    let orders = production.snapshot.value.supplies;
    for (const change of changes) {
      const { market, article } = change.after;
      const matching = orders.filter(order => articleKey(order.article) === articleKey(article) &&
        order.sourceId === machineDepartment(change.before.machine) + "-printing");
      if (!matching.length) continue;
      const catalogEntries = await readCatalog(bindings, market, [...new Set(matching.map(row => key(row.article)))], fetcher,
        { includePhotos: true, includeProductDetails: true });
      for (const order of matching) {
        const shipment = registry.get(order.assemblyShipmentId);
        const from = catalogRouteSource(order, shipment);
        if (!from) continue;
        const previous = previousReceipt(scope, change, from);
        if (previous?.status === "applied" || previous?.status === "blocked") continue;
        const [printing, assemblyFact] = await Promise.all([
          sendPrinting(bindings, "route-probe", { source: { supplyId: from.supplyId, rowId: from.rowId } }),
          readProof(bindings, { shipmentId: shipment.id, externalId: from.assemblyPositionId }, fetcher, { allowReady: true }),
        ]);
        if (!assemblyFact) { blocked++; continue; }
        const plan = planLocalCatalogRoute({change,order,shipment,orders,catalogEntries,
          printingFact:printing.source,assemblyFact,allowReady:true});
        if (plan.status !== "ready") { blocked++; continue; }
        const { intent, projection } = plan;
        const assembly = { shipmentId: shipment.id, externalId: from.assemblyPositionId, store: assemblyFact.store };
        if (previous && JSON.stringify(previous.intent) !== JSON.stringify(intent)) continue;
        const operation = previous ?? { id: intent.operationId, changeId: change.id, intent, projection, assembly,
          status: "pending", createdAt: new Date(store.now()).toISOString() };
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
      }
    }
    for (const operation of unresolved.values()) await cancel(operation, "catalog_route_changed");
    if (page.nextCursor && page.nextCursor !== cursor) scope.meta(cursorKey, page.nextCursor);
    return { ok: true, applied, blocked, pending: page.hasMore };
  }, { waitMs: 1000 });
}
