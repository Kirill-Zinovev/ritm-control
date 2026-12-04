import assert from "node:assert/strict";
import test from "node:test";
import { ProductionSupplyService, routeAssemblyCatalogLines } from "../agent/productionSupplies.js";
import { planStockAddition } from "../agent/stockPlanning.js";
import { installLayoutWorkflow, importLayoutRegistry } from "../worker/cloud/layout-workflow.js";
import { projectLayoutMultiplicities } from "../worker/cloud/printing-workspace/layout-multiplicity.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const catalog = [
  { article:"AA.A01", primary:true, store:"1", machine:"2-GO", printExtension:"CBI", rollMultiplicity:"" },
  { article:"AA.A02", primary:true, store:"1", machine:"XEROX", printExtension:"X", sheetsPerUnit:"2", xeroxMultiplicity:"" },
];
const lines = catalog.map(({article}) => ({article,quantity:7}));
const awaitingLayout = (article,extension,department) => catalog.some(c=>c.article===article && c.printExtension===extension &&
  department === (extension === "X" ? "box" : "roll"));
const stock = (catalog, extra = {}) => planStockAddition({ destination:"warehouse", lines, catalog,
  existing:{roll:[],box:[]}, ...extra }).changes;

test("Локальная новая поставка и запасы сохраняют исходные штуки до макета, без подстановки кратности", async () => {
  const routed = routeAssemblyCatalogLines(lines, catalog, "OZON Москва", {awaitingLayout});
  const service = Object.create(ProductionSupplyService.prototype);
  service.routedLines = async () => routed;
  const confirmed = await service.confirmRouting({}, {routed}, {roll:new Map(), xerox:new Map()});
  assert.deepEqual(confirmed.map(row=>[row.department,row.quantity,row.layoutMultiplicityPending]),
    [["roll",7,true],["box",7,true]]);
  assert(confirmed.every(row => !row.rounding && !row.xeroxSheets && !row.rollMultiplicity && !row.xeroxMultiplicity));
  assert.deepEqual(stock(catalog,{awaitingLayout}).map(row=>[row.action,row.newQuantity,row.layoutMultiplicityPending]),
    [["insert",7,true],["insert",7,true]]);
  assert.deepEqual(stock(catalog).map(row=>row.action), ["skip","skip"]);
  const defaults = routeAssemblyCatalogLines(lines,catalog,"OZON Москва");
  assert(defaults[0].rollIssue);
  assert.equal(defaults[1].department,null);
  const ambiguous = catalog.map(row=>({...row,rollMultiplicity:"#N/A", sheetsPerUnit:""}));
  assert(stock(ambiguous,{awaitingLayout}).every(row=>row.action==="skip"));
  const existing = {roll:[{article:lines[0].article,row:5,quantity:10}],box:[]};
  assert.equal(stock(catalog,{awaitingLayout,existing})[0].action,"skip");
  const sized = catalog.map(row=>({...row,rollMultiplicity:"10",xeroxMultiplicity:"8"}));
  assert(routeAssemblyCatalogLines(lines,sized,"OZON Москва",{awaitingLayout}).every(row=>row.rounding && !row.layoutMultiplicityPending));
});

test("После проверки макета кратность попадает только в ещё не начатые совместимые строки без изменения плана", async t => {
  const db = new LocalD1(); t.after(()=>db.close());
  const env = { DB:db,RITM_LOCAL_D1_PRODUCTION:"true",RITM_LOCAL_LAYOUTS:"true" };
  await installLayoutWorkflow(db);
  await importLayoutRegistry(env,{rows:[
    {article:"AA.A01",extension:"CBI",rollMultiple:5,xeroxMultiple:20},
    {article:"AA.A02",extension:"X",rollMultiple:5,xeroxMultiple:4},
  ]},{actor:{id:"test",role:"manager"}});
  const row = {layoutMultiplicityPending:true,multiplicity:null,article:"AA.A01",extension:"CBI",plan:10,printed:0,cut:0,rolls:[]};
  const items = [row,{...row,plan:7},{...row,printed:1},{...row,rolls:[{assigned:10}]},{...row,layoutMultiplicityPending:false}];
  const result = await projectLayoutMultiplicities(env,{rows:items},"roll");
  assert.equal(result.rows[0].multiplicity,5);
  assert.equal(result.rows[0].layoutMultiplicityPending,false);
  assert.match(result.rows[1].layoutMultiplicityReason,/Менеджеру нужно подтвердить количество/);
  assert.equal(result.rows[1].plan,7);
  assert.equal(result.rows[1].multiplicity,null);
  assert.deepEqual(result.rows.slice(2),items.slice(2));
  const box = {...row,article:"AA.A02",extension:"X",machine:"XEROX",taken:0,sheetsInProduct:2,rolls:null,id:"row",rawUid:"uid",areaPerPiece:null};
  const boxes = {id:"list",rows:[box,{...box,plan:7},{...box,taken:1},{...box,cut:1}]};
  const projected = await projectLayoutMultiplicities(env,boxes,"box",true);
  assert.deepEqual([projected.rows[0].multiplicity,projected.rows[0].plan],[4,10]);
  assert.match(projected.rows[0].fingerprint,/^[0-9a-f]{64}$/);
  assert.equal(projected.rows[1].layoutMultiplicityPending,true);
  assert.equal(projected.rows[2],boxes.rows[2]);
  assert.equal(projected.rows[3],boxes.rows[3]);
  assert.equal(await projectLayoutMultiplicities({},boxes,"box"),boxes);
});
