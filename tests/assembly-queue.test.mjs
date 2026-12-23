import test from "node:test";
import assert from "node:assert/strict";
import {assemblyQueueRows} from "../worker/cloud/localStocks.js";
test("warehouse batches keep identity and scope across departments and exclude office",()=>{
 const order={rawUid:"abc-124",article:"MI0008.A0002",quantity:126,catalogMarket:"WB",shop:"2"};
 const list={batchId:"b",name:"Заявка",department:"roll",destination:"warehouse",id:"r",orders:[order]};
 const facts=new Map([["r:abc-124",{department:"roll",article:order.article,printed:126,cut:0,plan:126}]]);
 const [row]=assemblyQueueRows([list,{...list,destination:"office"}],facts);
 assert.deepEqual([row.legacy,row.market,row.store,row.printed,row.cut],[true,"WB","2",126,0]);
 const [next]=assemblyQueueRows([{...list,department:"box",assemblyQueue:true}],facts);
 assert.equal(row.id,next.id);assert.equal(next.legacy,false);assert.equal(next.printed,null);
 assert.throws(()=>assemblyQueueRows([list,list],facts));
});
test("individual warehouse rows can return from the Assembly archive with their original identity", () => {
  const reopened = {rawUid:"one-123", article:"MT0012.A0528", quantity:306, catalogMarket:"OZON", shop:"1", assemblyQueue:true};
  const archived = {rawUid:"two-123", article:"FD0003.A0066", quantity:297, catalogMarket:"OZON", shop:"2", archived:true, closedAt:"2026-12-22"};
  const list = {id:"roll:6",batchId:"six",department:"roll",destination:"warehouse",name:"Заявка №6",orders:[reopened, archived]};
  const facts = new Map([
    ["roll:6:one-123",{department:"roll",article:reopened.article,plan:306,printed:177,cut:177}],
    ["roll:6:two-123",{department:"roll",article:archived.article,plan:297,printed:297,cut:297}],
  ]);
  const [active, old] = assemblyQueueRows([list], facts);
  assert.deepEqual([active.id,active.batch,active.store,active.plan,active.printed,active.cut,active.legacy],
    ["six:one-123","six","1",306,177,177,false]);
  assert.deepEqual([old.id,old.batch,old.store,old.legacy],["six:two-123","six","2",true]);
});
