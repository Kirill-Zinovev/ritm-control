import test from "node:test";
import assert from "node:assert/strict";
import {
  directionTileTitle, extraSkylines, buildSupplyDirections, combineDirectionJobs, canEditShipment, resolveShipment,
  directionProgress,
  directionJobReady,
  orderStore,
} from "../src/supplyDirectionData";
import type { DirectionJob } from "../src/supplyDirectionData";
import type { LiveOrder } from "../src/livePrinting";
const order = (extra: Partial<LiveOrder> = {}): LiveOrder => ({
  uid: "u",
  row: 5,
  sheetId: 1,
  sheetName: "job",
  article: "SKU",
  quantity: 10,
  plannedArea: 1,
  shop: "1",
  shopCatalogStatus: "matched",
  packed: 10,
  ...extra,
});
const job = (
  id: string,
  name: string,
  orders: LiveOrder[] = [order()],
): DirectionJob => ({ id, name, orders, missingPositions: 0, lock: "open" });

test("city tiles separate marketplace and keep full names inside", () => {
  const names = ["Ozon Ярославль - 1 магазин - 25.11.26", "OZON Тюмень 1й магазин (02.12.26)",
    "OZON Саратов 2 магазин (04.12.2026)", "OZON Нижний-Новгород", "WB Калининград", "Ozon Владивосток"];
  const groups = buildSupplyDirections(names.map((name, i) => job(String(i), name)));
  assert.deepEqual(groups.map(g => g.city), extraSkylines);
  assert.deepEqual(groups.map(g => g.jobs[0].name), names);
  assert.equal(buildSupplyDirections([job("a", names[0]), job("b", "Ozon Ярославль 2 магазин"),
    job("c", "WB Ярославль")]).length, 2);
  assert.equal(directionTileTitle("OZON Иваново - 2-й магазин (04.12.2026)"), "Иваново");
  assert.equal(directionTileTitle("Ростов-на-Дону"), "Ростов-на-Дону");
});

test("urgent supplies precede the rest inside a direction and move the direction to the top", () => {
  const groups = buildSupplyDirections([
    job("a", "OZON Москва"),
    job("b", "OZON Казань"),
    job("c", "OZON Казань 🔥"),
    job("d", "OZON Казань 2 🔥"),
    job("e", "WB Москва"),
  ]);
  assert.deepEqual(groups.map(group => group.id), ["Ozon:Казань", "Ozon:Москва", "WB:Москва"]);
  assert.deepEqual(groups[0].jobs.map(item => item.id), ["c", "d", "b"]);
});

test("directions normalize known cities but preserve every original job, store and marketplace", () => {
  const jobs = [
    job("a", "OZON СПБ Xerox"),
    job("b", "OZON Санкт-Петербург 2-GO", [order({ shop: "2" })]),
    job("c", "WB СПБ"),
    job("d", "OZON НЕИЗВЕСТНО"),
    job("e", "OZON НЕИЗВЕСТНО"),
    job("f", "OZON Москва СПБ"),
  ];
  const groups = buildSupplyDirections([...jobs, jobs[0]]);
  assert.equal(groups.length, 5);
  assert.deepEqual(
    groups[0].jobs.map((j) => j.id),
    ["a", "b"],
  );
  assert.equal(groups[0].jobs.flatMap((j) => j.orders).length, 2);
  assert.equal(
    orderStore(order({ shopCatalogStatus: "ambiguous", shop: "1" })),
    "",
  );
});
test("progress caps each position and never masks missing facts or counts another stage", () => {
  const orders = [
    order({
      quantity: 10,
      packed: 15,
      assemblyMachineCut: 4,
      assemblyManualCut: 6,
    }),
    order({
      uid: "v",
      quantity: 30,
      packed: null,
      assemblyMachineCut: 0,
      assemblyManualCut: 30,
    }),
  ];
  assert.equal(directionProgress(orders, "packed").percent, null);
  assert.equal(directionProgress(orders, "packed").done, 10);
  assert.equal(directionProgress(orders, "assemblyMachineCut").done, 4);
  assert.equal(directionProgress(orders, "assemblyManualCut").percent, 90);
  assert.equal(directionJobReady(job("a", "OZON Москва", orders)), false);
  assert.equal(
    directionJobReady({ ...job("a", "OZON Москва"), missingPositions: 1 }),
    false,
  );
  assert.equal(directionJobReady(job("a", "OZON Москва")), true);
});

test("an incomplete city shows a rounded-down packing bound without declaring readiness", () => {
  const orders = [
    order({ quantity: 10, packed: null, packedConfirmed: 4 }),
    order({ uid: "b", quantity: 7, packed: 3 }),
  ];
  const progress = directionProgress(orders, "packed");
  assert.equal(progress.done, 7);
  assert.equal(progress.percent, null);
  assert.equal(progress.lowerPercent, 41);
  assert.equal(directionJobReady(job("a", "OZON Москва", orders)), false);
});

test("direction printing sums both departments and remains independent of assembly work", () => {
  const orders = [
    order({ sourceId: "roll-printing", quantity: 900, remainingPrint: 40, packed: 0, assemblyMachineCut: 0 }),
    order({ uid: "box", sourceId: "box-printing", quantity: 1040, printProgress: 1040, packed: 0, assemblyMachineCut: 0 }),
  ];
  const printed = directionProgress(orders, "printed");
  assert.equal(printed.plan, 1940);
  assert.equal(printed.done, 1900);
  assert.equal(printed.percent, 98);
  assert.equal(directionProgress(orders, "assemblyMachineCut").done, 0);
  assert.equal(directionJobReady(job("wb", "WB ДАЧА", orders)), false);
});

test("missing print facts stay unknown and a print run below plan cannot show 100 percent", () => {
  const orders = [
    order({ quantity: 1000, printProgress: 999 }),
    order({ uid: "unknown", quantity: 10, printProgress: null, packed: 10 }),
  ];
  const printed = directionProgress(orders, "printed");
  assert.equal(printed.done, 999);
  assert.equal(printed.known, 1);
  assert.equal(printed.percent, null);
  assert.equal(printed.lowerPercent, 98);
  assert.equal(directionProgress([orders[0]], "printed").percent, 99);
});

test("display combines both departments without merging different RITM shipments",()=>{
 const make=(id:string,sourceId:string,assemblyShipmentId:string)=>job(id,"OZON Москва (1 магазин)",[order({sourceId,assemblyShipmentId,shop:"1",shopCatalogStatus:"matched"})])
 const roll=make("1","roll-printing","RITM-SUPPLY-one"),box=make("2","box-printing","RITM-SUPPLY-one")
 assert.equal(combineDirectionJobs([box,roll])[0].orders.length,2)
 assert.equal(combineDirectionJobs([roll,make("3","box-printing","RITM-SUPPLY-two")]).length,2)
 assert.equal(combineDirectionJobs([make("4","roll-printing","RITM-ROLL-1"),make("5","box-printing","RITM-BOX-2")]).length,1)
})

test("an imported RITM-SUPPLY number is not sufficient for batch edits", () => {
  const id = "RITM-SUPPLY-moscow";
  const roll = order({sourceId:"roll-printing", assemblyShipmentId:id, spreadsheetId:"a"});
  const box = order({...roll,sourceId:"box-printing",spreadsheetId:"b"});
  const joined = job("roll-printing:a:1", "OZON Москва", [roll,box]);
  const active = {id, parts:[
    {department:"roll",sheetId:1,documentId:"a"},
    {department:"box",sheetId:1,documentId:"b"},
  ]};
  assert.equal(canEditShipment(joined),false);
  assert.equal(canEditShipment(joined,active),true);
  assert.equal(canEditShipment({...joined,missingPositions:1},active),false);
  assert.equal(canEditShipment({...joined,orders:[roll,{...box,spreadsheetId:"other"}]},active),false);
  assert.equal(canEditShipment({...joined,orders:[roll,{...box,assemblyShipmentId:"other"}]},active),false);
});

test("both physical links resolve to the joined card and ambiguous links never select a neighbour", () => {
  const joined = job("roll-printing:a:1", "WB Москва", [
    order({sourceId:"roll-printing",spreadsheetId:"a"}),
    order({sourceId:"box-printing",spreadsheetId:"b"}),
  ]);
  const other = job("box-printing:c:1", "WB Москва", [order({sourceId:"box-printing",spreadsheetId:"c"})]);
  assert.equal(resolveShipment([joined,other],"box-printing:b:1"),joined);
  assert.equal(resolveShipment([joined,other],"roll-printing:1"),joined);
  assert.equal(resolveShipment([joined,other],"box-printing:1"),undefined);
  assert.equal(resolveShipment([joined,other],"gone"),undefined);
});
