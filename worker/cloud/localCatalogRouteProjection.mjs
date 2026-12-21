export const localCatalogRouteKind = "local-catalog-route";
export const localSupplySizeKind = "local-supply-size";

const positionKey = (supplyId, rowId) => JSON.stringify([supplyId, rowId]);

export function projectLocalCatalogRoutes(orders, operations) {
  const active = new Map(orders.map(order => [
    positionKey(order.printingSupplyId, order.printingPositionId), order,
  ]));
  for (const { kind, value } of operations.values()) {
    if(kind==="local-shipment-amendment"){
      const changes=new Map(value.edits.map(edit=>[JSON.stringify([edit.sourceId,edit.uid,edit.article]),edit]));
      for(const [id,o] of active){
        if(o.assemblyShipmentId!==value.shipmentId)continue;
        const change=changes.get(JSON.stringify([o.sourceId,o.uid,o.article]));
        if(!change)continue;
        active.set(id,{...o,...change,remainingPrint:change.quantity,
          plannedArea:o.plannedArea/o.quantity*change.quantity});
      }
      continue;
    }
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
    active.set(after, {...target,...(old.urgent!==undefined&&{urgent:old.urgent})});
  }
  return [...active.values()];
}
