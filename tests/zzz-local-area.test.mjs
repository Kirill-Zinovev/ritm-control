import assert from "node:assert/strict";
import test from "node:test";
import { recoverLocalPrintingArea } from "../worker/cloud/localPrintingArea.js";
import { readD1PrintingWork } from "../worker/cloud/printingD1Work.js";
import { readLocalStockLists } from "../worker/cloud/localStocks.js";
import { cloudApi } from "../worker/cloud/runtime.js";
import { CloudStore } from "../worker/cloud/store.js";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const order = { sourceId: "box-printing", spreadsheetId: "box-file", sheetId: 8, sheetName: "WB Москва",
  shop: "1", uid: "8::position", rawUid: "position", row: 9, article: "TEST-A", quantity: 40,
  sheetsInProduct: 6, plannedArea: 0, areaKnown: false };
const line = { ...order, sourceId: "roll-printing", spreadsheetId: "roll-file" };
const box = {sheetId: 8, spreadsheetId: "box-file", article: "TEST-A", quantity: 20, sheets: 4, area: null};
const roll = {...box, spreadsheetId: "roll-file", uid: "position", area: 0, areaMissing: true};
const source = {supplies: [order, line], events: [roll], cutEvents: [{...roll, quantity: 2}],
  boxPrinting: {events: [box], cutEvents: [{...box, quantity: 5}]}};
const card = {article: "TEST-A", store: "1", primary: true, sheetsPerUnit: "6", size: "22 × 16"};
const read = (snapshot, entries, report = null) => recoverLocalPrintingArea(snapshot, report, {}, undefined, async () => entries);
const near = (actual, expected) => { assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-10); };

test("an existing report picks up later dimensions for both departments, using completed pieces and sheets per item", async () => {
  assert.equal((await read(source, [{...card, size:""}])).boxPrinting.events[0].area, null);
  const report = await read(source, [card]);
  near(report.boxPrinting.events[0].area, 4.224);
  near(report.boxPrinting.cutEvents[0].area, 1.056);
  near(report.events[0].area, 4.224);
  near(report.cutEvents[0].area, .4224);
  near(report.supplies[0].plannedArea, 8.448);
  assert.equal(source.boxPrinting.events[0].area, null);
  const work = {boxPrint: [box], boxCut: [], rollCut: [roll], rollPrint: [], state: "ready"};
  near((await read(source, [card], work)).boxPrint[0].area, 4.224);
});

test("dimensions are scoped by market/store, per-position facts, and unambiguous catalog identity", async () => {
  for (const entries of [[{...card, sheetsPerUnit:"3"}], [{...card, store:"2"}], [card,card],
    [{...card, size:"22×16×11"}], [{...card, size:"0x16"}]]) {
    assert.equal((await read(source, entries)).boxPrinting.events[0].area, null);
  }
  const ambiguous = {...source, supplies:[order,{...order,uid:"other"},line]};
  assert.equal((await read(ambiguous, [card])).boxPrinting.events[0].area, null);
  const protectedEvents = [{...box,area:9}, {...box,area:0}, {...box,width:.40},
    {...box,sheetsPerKit:3}, {...box,spreadsheetId:"another-file"}, {...box,correction:true}];
  assert.deepEqual((await read({...source,boxPrinting:{events:protectedEvents}}, [card])).boxPrinting.events, protectedEvents);
  const wrong = [{...roll,uid:"other-position"}, {...roll,areaMissing:false}];
  assert.deepEqual((await read({...source,events:wrong}, [card])).events, wrong);
  const manual = {...order, areaKnown:true, plannedArea:999, widthM:.22, heightM:.16};
  assert.equal((await read({...source, supplies:[manual]}, [card])).boxPrinting.events[0].area, null);
});

test("unavailable catalog leaves an unknown area and preserves recorded facts", async () => {
  const result = await recoverLocalPrintingArea(source, null, {}, undefined, async () => {throw new Error("offline");});
  assert.equal(result.boxPrinting.events[0].area, null);
  assert.equal(result.events[0].area, 0);
});

test("a local monthly journal can contain unmeasured roll work without losing its other records", async () => {
  const id = "RITM_LOCAL_D1_ROLL_PRINTING";
  const event = {id:"receipt-1:0",receiptId:"receipt-1",at:"2026-11-26T11:00:00Z",supplyId:id + ":8",
    supplyName:"WB Москва",article:order.article,department:"roll",operation:"cut",employee:"Тест",
    pieces:20,area:null,sheets:null,rowId:"8::position:9"};
  const other = {...event,id:"receipt-2:0",receiptId:"receipt-2",area:2};
  const corrected = {...event,id:"receipt-3:0",receiptId:"receipt-3",correction:true};
  const fetcher = async () => Response.json({schemaVersion:1,work:[event,other,corrected],through:3,
    next:"3:" + Number.MAX_SAFE_INTEGER,complete:true});
  const store = {now:() => Date.parse("2026-11-30"),snapshot:async () => null,acquire:async () => ({}),
    release:async () => {},saveSnapshot:async () => {}};
  const report = await readD1PrintingWork({RITM_PRINTING_D1_WORK_KEY:"9".repeat(64)},store,"2026-11",fetcher,{local:true});
  assert.equal(report.state,"ready");
  assert.equal(report.corrections,1);
  assert.deepEqual(report.rollCut.map(row => row.area),[null,2]);
  const supplies = [{...line, spreadsheetId:id},{...line, article:"UNRELATED"}];
  const result = await recoverLocalPrintingArea({supplies},report,{},undefined,async (_bindings,market,articles) => {
    assert.equal(market,"WB");
    assert.deepEqual(articles,[order.article]);
    return [card];
  });
  near(result.rollCut[0].area,4.224);
  assert.equal(result.rollCut[1].area,2);
  assert.equal(result.rollCut.length,2);
});

test("the normal monthly HTTP report refreshes an existing roll receipt after the catalog gains a size", async t => {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const store = new CloudStore(db);
  const spreadsheetId = "RITM_LOCAL_D1_ROLL_PRINTING";
  const lease = await store.acquire("test-import");
  await store.saveSnapshot("printing", {supplies:[{...line, spreadsheetId}]}, lease);
  await store.release(lease);
  const env = {...bindings, DB:db, RITM_LOCAL_D1_PRODUCTION:"true", RITM_OWNER_USER_IDS:"test-owner",
    RITM_PRINTING_D1_WORK_KEY:"9".repeat(64), RITM_ASSEMBLY_V2_FEED_SECRET:"a".repeat(64),
    RITM_ASSEMBLY_V2_TARGET_URL:"https://assembly-v2.zinovevkirill234.chatgpt.site"};
  const receipt = {id:"receipt:0", receiptId:"receipt", at:"2026-11-26T11:00:00Z", department:"roll",
    operation:"cut", employee:"Тест", supplyId:spreadsheetId + ":8", supplyName:line.sheetName,
    article:line.article, pieces:20, area:null, sheets:null, rowId:"8::position:9"};
  const { lists } = await readLocalStockLists(store, "roll");
  const warehouse = lists.find(list => list.destination === "warehouse");
  const stockReceipt = { ...receipt, id: "stock:0", receiptId: "stock", supplyId: warehouse.id,
    supplyName: warehouse.name, area: 0.6, rollId: "physical-stock-roll" };
  let size = "", catalogQueries = 0, nativeQueries = 0;
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/reporting/printing-work") {
      nativeQueries++;
      return Response.json({schemaVersion:1, work:[receipt,stockReceipt], next:"2:0", through:2, complete:true});
    }
    assert.equal(path, "/api/ritm/production-catalog");
    assert.deepEqual(JSON.parse(init.body), {market:"WB", articles:[line.article], includeProductDetails:true});
    catalogQueries++;
    return Response.json({ok:true, productDetailsVersion:1, entries:[{...card, size}]});
  };
  async function openMonthly() {
    const request = new Request("https://zzz.test:8571/api/printing?view=work&month=2026-11", {
      headers:{"oai-authenticated-user-id":"test-owner"},
    });
    const response = await cloudApi(request, env, undefined, {fetcher});
    const report = await response.json();
    assert.equal(response.status, 200, JSON.stringify(report));
    assert.equal(report.state, "ready");
    assert.equal(report.rollCut.length, 2);
    assert.equal(report.rollCut[0].site, "Рулонная печать");
    assert.equal(report.rollCut[1].site, "Запасы · рулонная печать");
    assert.equal(report.rollCut[1].nativeRollId, "physical-stock-roll");
    return report.rollCut[0];
  }
  const before = await openMonthly();
  assert.equal(before.area, null);
  size = card.size;
  const after = await openMonthly();
  assert.equal(after.id, before.id);
  near(after.area, 4.224);
  assert.equal(catalogQueries, 2);
  assert.equal(nativeQueries, 1);
});

test("monthly Box work uses current stock plans and requires the original row ID", async t => {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const store = new CloudStore(db);
  const documentId = "ritm-stock-19b5dc6a-5cd9-454d-9049-7fc9d1583add";
  const stock = { ...order, spreadsheetId:documentId, sheetId:2, sheetName:"Неотложный запас",
    stockDestination:"urgent", rawUid:"confirmed-box-row", uid:undefined, shop:"2" };
  const { lists } = await readLocalStockLists(store, "box");
  await store.withScope(scope => scope.meta("localStockState", { revision:store.now(), lists:[
    ...lists.map(list => ({ ...list, sheetId:Number(list.id.split(":").at(-1)), baselineConfirmed:true })),
    { id:documentId + ":2", documentId, sheetId:2, name:stock.sheetName, department:"box",
      destination:"urgent", batchId:documentId, orders:[stock] },
  ] }));

  const env = {...bindings, DB:db, RITM_LOCAL_D1_PRODUCTION:"true", RITM_OWNER_USER_IDS:"test-owner",
    RITM_PRINTING_D1_WORK_KEY:"9".repeat(64), RITM_ASSEMBLY_V2_FEED_SECRET:"a".repeat(64),
    RITM_ASSEMBLY_V2_TARGET_URL:"https://assembly-v2.zinovevkirill234.chatgpt.site"};
  const receipt = {id:"box-stock:0", receiptId:"box-stock", at:"2026-11-26T11:00:00Z", department:"box",
    operation:"print", employee:"Тест", supplyId:documentId + ":2", supplyName:stock.sheetName,
    article:stock.article, pieces:20, area:null, sheets:null, rowId:stock.rawUid};
  let size = "";
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/reporting/printing-work") {
      return Response.json({schemaVersion:1, next:"3:0", through:3, complete:true, work:[receipt,
        {...receipt, id:"other-stock:0", receiptId:"other-stock", rowId:"other-row"},
        {...receipt, id:"unknown-stock:0", receiptId:"unknown-stock", rowId:null},
      ]});
    }
    assert.equal(path, "/api/ritm/production-catalog");
    assert.deepEqual(JSON.parse(init.body), {market:"OZON", articles:[stock.article], includeProductDetails:true});
    return Response.json({ok:true, productDetailsVersion:1, entries:[{...card, store:"2", size}]});
  };
  async function readWork() {
    const response = await cloudApi(new Request("https://zzz.test:8571/api/printing?view=work&month=2026-11", {
      headers:{"oai-authenticated-user-id":"test-owner"},
    }), env, undefined, {fetcher});
    assert.equal(response.status, 200);
    return (await response.json()).boxPrint;
  }
  assert.deepEqual((await readWork()).map(row=>row.area), [null,null,null]);
  size = card.size;
  const report = await readWork();
  near(report[0].area, 4.224);
  assert.deepEqual(report.slice(1).map(row=>row.area), [null,null]);
  assert.equal(receipt.area,null);
});
