export const localCatalogRouteKind = "local-catalog-route";
export const localSupplySizeKind = "local-supply-size";

const positionKey = (supplyId, rowId) => JSON.stringify([supplyId, rowId]);

export function projectLocalCatalogRoutes(orders, operations) {
  const active = new Map(orders.map(order => [
    positionKey(order.printingSupplyId, order.printingPositionId), order,
  ]));
  for (const { kind, value } of operations.values()) {
    if (![localCatalogRouteKind, localSupplySizeKind].includes(kind) || value?.status !== "applied") continue;
    const source = value.intent.source;
    const before = positionKey(source.supplyId, source.rowId);
    if (kind === localSupplySizeKind) {
      const current = active.get(before);
      if (current?.article === source.article && current.rawUid === source.rawUid && current.quantity === source.plan &&
          current.machine === source.machine && current.extension === source.extension && current.shop === source.catalogStore) {
        active.set(before, { ...current, ...value.dimensions, areaKnown: true, areaIssue: null });
      }
      continue;
    }
    const target = value.projection.targetOrder;
    const after = positionKey(target.printingSupplyId, target.printingPositionId);
    const old = active.get(before);
    if (!old || old.article !== target.article || old.quantity !== (source.plan ?? target.quantity) ||
        old.assemblyShipmentId !== target.assemblyShipmentId || active.has(after)) continue;
    active.delete(before);
    active.set(after, target);
  }
  return [...active.values()];
}
