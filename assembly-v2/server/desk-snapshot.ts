import type { DeskDetails, DeskSnapshotReply, Snapshot } from "../shared/model";
import type { SqlStore } from "./database";
import { readWorkspaceSnapshot } from "./snapshot";

type DeskCache = {
  scopes: Map<string, Snapshot[]>;
  roster?: { revision: number; supplies: NonNullable<Snapshot["sourceSupplies"]> };
};
const caches = new WeakMap<object, DeskCache>();
const scopeLimit = 64;
const revisionsPerScope = 3;

function cacheFor(store: SqlStore) {
  const identity = store.cacheIdentity ?? store;
  let cache = caches.get(identity);
  if (!cache) {
    cache = { scopes: new Map() };
    caches.set(identity, cache);
  }
  return cache;
}

function remember(cache: DeskCache, key: string, snapshot: Snapshot) {
  const previous = cache.scopes.get(key) ?? [];
  cache.scopes.delete(key);
  cache.scopes.set(key, [snapshot, ...previous.filter(s => s.revision !== snapshot.revision)]
    .sort((a,b) => b.revision-a.revision).slice(0,revisionsPerScope));
  if (cache.scopes.size > scopeLimit) cache.scopes.delete(cache.scopes.keys().next().value!);
  if (snapshot.sourceSupplies && (!cache.roster || cache.roster.revision <= snapshot.revision))
    cache.roster = {revision:snapshot.revision,supplies:snapshot.sourceSupplies};
}

// Every reuse is checked against the database revision on the primary session.
// A response delta is valid only for the exact requested source and detail mode.
export async function readDeskSnapshot(store: SqlStore, supplyId: string | null, details: DeskDetails, knownRevision?: number): Promise<DeskSnapshotReply> {
  const cache = cacheFor(store);
  const key = JSON.stringify([supplyId,details]);
  const versions = cache.scopes.get(key) ?? [];
  const revision = Number((await store.all<{revision:number}>("select revision from av2_meta where id=1"))[0]?.revision ?? 0);
  let snapshot = supplyId ? versions.find(s => s.revision === revision) : undefined;
  if (!snapshot) {
    const roster = cache.roster?.revision === revision ? cache.roster : undefined;
    snapshot = await readWorkspaceSnapshot(store,supplyId,true,true,0,details,roster);
    if (snapshot.selectedSupplyId) remember(cache,JSON.stringify([snapshot.selectedSupplyId,details]),snapshot);
  } else {
    remember(cache,key,snapshot);
  }
  if (!supplyId || snapshot.selectedSupplyId !== supplyId || knownRevision === undefined)
    return {snapshot};
  if (snapshot.revision === knownRevision && versions.some(s => s.revision === knownRevision))
    return {unchanged:true,revision:snapshot.revision,selectedSupplyId:supplyId,deskDetails:details};
  const base = versions.find(s => s.revision === knownRevision);
  if (!base) return {snapshot};
  const original = new Map(base.positions.map(p => [p.id,JSON.stringify(p)]));
  return {
    snapshot:{...snapshot,positions:snapshot.positions.filter(p => original.get(p.id) !== JSON.stringify(p))},
    baseRevision:base.revision,
    positionOrder:snapshot.positions.map(p => p.id),
  };
}
