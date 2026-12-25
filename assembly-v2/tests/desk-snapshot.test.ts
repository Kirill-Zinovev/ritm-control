import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../server/api";
import { openDatabase } from "../server/local-db";
import { bootstrap, fixture } from "./fixtures";
import { applyDeskReply, deskPlaceholder } from "../src/desk-preview";
import type { DeskSnapshotReply, Snapshot } from "../shared/model";

test("desk opens lightweight, returns position deltas after work, and loads cartons only on demand", async t => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const f = await bootstrap(db);
  const other = await f.cmd("supply.import",{...fixture,externalId:"other-desk-supply",title:"OZON Казань 1 магазин",destination:"Казань",positions:fixture.positions.map(p=>({...p,externalId:"kaz-"+p.externalId}))});
  const otherId = String(other.supplyId);
  const route = `https://assembly.test/api/state?directions=1&cartons=supply&desk=positions&supply=${f.supply.id}`;
  async function get(url:string,revision?:number) {
    const response = await api(new Request(url+(revision!==undefined?`&knownRevision=${revision}`:"")),db,"test-collector","collector");
    assert.equal(response.status,200);
    return await response.json() as DeskSnapshotReply;
  }
  const first = applyDeskReply(await get(route),undefined,f.supply.id,"positions");
  assert.equal(first.positions.length,3);
  assert.equal(first.deskDetails,"positions");
  assert.deepEqual([first.works,first.cartons,first.dispatches,first.exports],[[],[],[],[]]);
  assert.deepEqual(await get(route,first.revision),{unchanged:true,revision:first.revision,selectedSupplyId:f.supply.id,deskDetails:"positions"});
  const next = applyDeskReply(await get(route.replace(f.supply.id,otherId)),undefined,otherId,"positions");
  const placeholder = deskPlaceholder(first,otherId)!;
  assert.equal(placeholder.selectedSupplyId,otherId);
  assert.deepEqual(placeholder.positions,[]);
  assert.ok(next.positions.every(p=>p.supplyId===otherId));

  const key = crypto.randomUUID();
  await f.cmd("work.save",{positionId:next.positions[0].id,employeeId:f.employee.id,operation:"packing",qty:7},key);
  const unchanged = await get(route,first.revision);
  assert.ok("snapshot" in unchanged);
  assert.equal(unchanged.snapshot.positions.length,0);
  const refreshed = applyDeskReply(unchanged,first,f.supply.id,"positions");
  assert.equal(refreshed.positions[0],first.positions[0]);
  const changed = await get(route.replace(f.supply.id,otherId),next.revision);
  assert.ok("snapshot" in changed);
  assert.equal(changed.snapshot.positions.length,1);
  const updated = applyDeskReply(changed,next,otherId,"positions");
  assert.equal(updated.positions[0].packing,7);
  assert.equal(updated.positions[1],next.positions[1]);
  await f.cmd("work.save",{positionId:next.positions[0].id,employeeId:f.employee.id,operation:"packing",qty:7},key);
  assert.equal((await db.snapshot(otherId) as Snapshot).positions[0].packing,7);

  const box = await f.cmd("carton.create",{supplyId:otherId});
  await f.cmd("allocation.add",{positionId:next.positions[0].id,cartonId:box.cartonId,qty:5});
  const lightweight = applyDeskReply(await get(route.replace(f.supply.id,otherId),updated.revision),updated,otherId,"positions");
  assert.equal(lightweight.positions[0].boxed,5);
  assert.deepEqual(lightweight.cartons,[]);
  const cartons = applyDeskReply(await get(route.replace(f.supply.id,otherId).replace("desk=positions","desk=cartons")),undefined,otherId,"cartons");
  assert.equal(cartons.cartons.find(c=>c.id===box.cartonId)?.items[0].qty,5);
  assert.deepEqual(cartons.works,[]);
  assert.equal((await api(new Request(route.replace("desk=positions","desk=wrong")),db,"test-collector","collector")).status,400);
});
