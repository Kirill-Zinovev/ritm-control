export const localCatalogRouteKind = "local-catalog-route";

const positionKey = (supplyId, rowId) => JSON.stringify([supplyId, rowId]);

export function projectLocalCatalogRoutes(orders, operations) {
  const active = new Map(orders.map(order => [
    positionKey(order.printingSupplyId, order.printingPositionId), order,
  ]));
  for (const { kind, value } of operations.values()) {
    if (kind !== localCatalogRouteKind || value?.status !== "applied") continue;
    const source = value.intent.source;
    const target = value.projection.targetOrder;
    const before = positionKey(source.supplyId, source.rowId);
    const after = positionKey(target.printingSupplyId, target.printingPositionId);
    const old = active.get(before);
    if (!old || old.article !== target.article || old.quantity !== (source.plan ?? target.quantity) ||
        old.assemblyShipmentId !== target.assemblyShipmentId || active.has(after)) continue;
    active.delete(before);
    active.set(after, target);
  }
  return [...active.values()];
}
