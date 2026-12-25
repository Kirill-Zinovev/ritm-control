import type { DeskDetails, DeskSnapshotReply, Snapshot } from "../shared/model";
import { groupDirections } from "../shared/directions";

export function deskPlaceholder(current: Snapshot, id: string): Snapshot | null {
  const sources = current.sourceSupplies ?? current.supplies.flatMap(source => source.sources ?? [source]);
  const selected = sources.find(source => source.id === id);
  if (!selected) return null;
  const groups = groupDirections(sources,selected.sourceActive === false ? null : id)
    .filter(group => group.sourceActive !== false)
    .map(group => ({...group,sources:group.sources.filter(source => source.sourceActive !== false)}));
  const supplies = selected.sourceActive === false ? [...groups,{...selected,sources:[selected]}] : groups;
  return {...current,sourceSupplies:sources,supplies,selectedSupplyId:id,cartonScope:"supply",deskDetails:"positions",
    progress:{plan:0,packed:0},positions:[],works:[],cartons:[],dispatches:[],exports:[]};
}

export function applyDeskReply(reply: DeskSnapshotReply | Snapshot, base: Snapshot | undefined, requested: string|null, details: DeskDetails): Snapshot {
  if ("unchanged" in reply) {
    if (!base || base.revision !== reply.revision || base.selectedSupplyId !== requested ||
        reply.selectedSupplyId !== requested || reply.deskDetails !== details || base.deskDetails !== details)
      throw new Error("Устаревшая версия поставки.");
    return base;
  }
  if (!("snapshot" in reply)) return reply; // The previous worker continues to serve full snapshots during release.
  const {snapshot,baseRevision,positionOrder} = reply;
  if (snapshot.deskDetails !== details) throw new Error("Неверный состав рабочего места.");
  if (baseRevision === undefined && positionOrder === undefined) return snapshot;
  if (!base || baseRevision !== base.revision || !positionOrder || snapshot.selectedSupplyId !== requested ||
      base.selectedSupplyId !== requested || base.deskDetails !== details)
    throw new Error("Устаревшая версия поставки.");
  const positions = new Map(base.positions.map(position => [position.id,position]));
  for (const position of snapshot.positions) positions.set(position.id,position);
  if (new Set(positionOrder).size !== positionOrder.length || positionOrder.some(id => !positions.has(id)))
    throw new Error("Неполный состав поставки.");
  return {...snapshot,positions:positionOrder.map(id => positions.get(id)!)};
}
