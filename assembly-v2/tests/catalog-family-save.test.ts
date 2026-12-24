import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../server/local-db";
import { createDatabase } from "../server/database";
import { catalogFamilyDetails, catalogLabelTargets, searchReturnCatalog, searchReturnMarkets } from "../server/catalog-store";
import { labelsApi } from "../server/labels-api";
import { labelInputKey } from "../shared/product-label-fields";
import type { PrintableLabel } from "../shared/labels";
import { saveCard } from "../server/catalog-editor";
import { emptyCatalogProduct, type ManagedProduct } from "../shared/catalog-editor";
import type { PrintingCatalogChange } from "../server/printing-catalog-sync";
import { catalogRoutePreview, type CatalogRouteReviewServices } from "../server/catalog-route-review";
import { bootstrap } from "./fixtures";

const importId = "family-fixture";
const timestamp = "2026-12-24T00:00:00.000Z";
const baseSku = "FAMILY.001";

function card(market: "WB" | "OZON", patch: Partial<ManagedProduct> = {}): ManagedProduct {
  const sku = market === "WB" ? baseSku : baseSku + "(OZ)";
  return { ...emptyCatalogProduct(), market, sku, id: JSON.stringify([market, "1", sku]),
    aliases: [sku, baseSku].filter((value, i, all) => all.indexOf(value) === i),
    name: market === "WB" ? "Название WB" : "Название OZON",
    barcode: market === "WB" ? "0123456789012" : "OZN0123456789",
    kind: "Наклейки", machine: "2-GO", printExtension: "CBI", store: "1",
    catalogDepartment: "Рулонная печать", unitsPerBox: 100, capacitySource: "consistent",
    // Old cards can have a known capacity before a box type is selected.
    boxType: "", issues: ["Старое замечание"], sheetsPerUnit: "1", size: "20 × 30",
    workNorms: { packing: market === "WB" ? 111 : 222, cut: 333 },
    labelSha: (market === "WB" ? "a" : "b").repeat(64), editRevision: 7,
    ...patch };
}

async function setup(t: { after(callback: () => void): void }, cards = [card("WB"), card("OZON")]) {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare("insert into av2_catalog_imports(id,manifest,state,created_at,actor) values(?,?,?,?,?)")
    .run(importId, "{}", "active", timestamp, "fixture");
  db.sqlite.prepare("insert into av2_meta(id,revision,active_catalog_id) values(1,1,?) on conflict(id) do update set active_catalog_id=excluded.active_catalog_id").run(importId);
  await db.store.batch(cards.map(product => saveCard(product, "fixture", timestamp)));
  const read = async () => (await catalogFamilyDetails(db.store, baseSku, importId)).members;
  const raw = () => db.sqlite.prepare("select entry_id,data,revision from av2_catalog_products order by entry_id").all();
  const expected = async () => (await read()).map(member => ({ id: member.id, revision: member.editRevision ?? 0 }));
  const command = async (payload: Record<string, unknown>, key = crypto.randomUUID()) =>
    db.command("catalog.save-family", { importId, baseSku, expected: await expected(), members: [], ...payload }, key, "owner");
  return { db, read, raw, expected, command };
}

test("unified save edits common fields atomically while preserving market identities, labels, raw legacy fields, conflicting norms and completed work", async t => {
  const wb = card("WB", { printExtension: undefined, sheetCountSourceError: true });
  const ozon = card("OZON", { workNorms: { cut: 222, packing: 111 } });
  const { db, read, raw, command } = await setup(t, [wb, ozon]);
  db.sqlite.prepare("insert into av2_print_extensions(sku,extension) values(?,?)").run(baseSku, "CBI");
  const f = await bootstrap(db);
  db.sqlite.prepare("update av2_positions set sku=?,catalog_import_id=?,catalog_entry_id=? where id=?")
    .run(ozon.sku, importId, ozon.id, f.a.id);
  await f.cmd("work.save", { positionId:f.a.id, employeeId:f.employee.id, operation:"packing", qty:10 });
  await f.cmd("allocation.add", { positionId:f.a.id, qty:10, newCarton:true });
  const work = db.sqlite.prepare("select * from av2_work").all();
  const allocations = db.sqlite.prepare("select * from av2_allocations").all();
  const cartons = db.sqlite.prepare("select * from av2_cartons").all();
  const before = await read();
  const expectedBefore = before.map(member => ({ id: member.id, revision: member.editRevision ?? 0 }));
  const response = await command({ common: { name: "Общее название", workNorms: { assembly: 444 } },
    expected: expectedBefore, members: before.map(product => ({ id:product.id, revision:product.editRevision, product })) });
  assert.equal(response.updatedCards, 2);
  assert.deepEqual(new Set(response.entryIds as string[]), new Set([wb.id, ozon.id]));
  const updated = await read();
  for (const product of updated) {
    const initial = before.find(member => member.id === product.id)!;
    assert.equal(product.name, "Общее название");
    for (const key of ["barcode","labelSha","aliases","sku","store","market","capacitySource","issues","boxType","unitsPerBox","sheetCountSourceError"] as const)
      assert.deepEqual(product[key], initial[key], key);
    assert.deepEqual(product.workNorms, { ...initial.workNorms, assembly: 444 });
    assert.equal(product.editRevision, 8);
  }
  assert.equal(JSON.parse(String(raw().find(row => row.entry_id === wb.id)!.data)).printExtension, undefined);
  assert.deepEqual(db.sqlite.prepare("select * from av2_work").all(), work);
  assert.deepEqual(db.sqlite.prepare("select * from av2_allocations").all(), allocations);
  assert.deepEqual(db.sqlite.prepare("select * from av2_cartons").all(), cartons);
  assert.equal(db.sqlite.prepare("select catalog_entry_id from av2_positions where id=?").get(f.a.id)!.catalog_entry_id, ozon.id);
  assert.equal(db.sqlite.prepare("select name from av2_positions where id=?").get(f.a.id)!.name, "Общее название");
  assert.equal(db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()!.n,2);
  const stored = raw();
  await assert.rejects(command({ common: { name:"Устаревшее окно" }, expected: expectedBefore }), /Связанные карточки изменились/);
  assert.deepEqual(raw(), stored);
  // A failure in the later card must not commit the first card.
  await assert.rejects(command({ common: { name: "Не должно сохраниться" }, members: [{
    id:wb.id, revision:8, product:{ ...updated.find(member => member.id === wb.id)!, barcode:"bad" },
  }] }), /штрихкод/iu);
  assert.deepEqual(raw(), stored);
});

test("family save preserves conflicts unless explicitly resolved; market-specific edit and every changed Printing geometry delivered", async t => {
  const { db, read, expected, command } = await setup(t);
  const members = await read();
  const wb = members.find(member => member.market === "WB")!;
  const result = await command({ common: {}, members: [{ id:wb.id, revision:7, product:{ ...wb, barcode:"9876543210123" } }] });
  assert.equal(result.updatedCards,1);
  const after = await read();
  assert.equal(after.find(member => member.market === "WB")!.name, wb.name);
  assert.equal(after.find(member => member.market === "OZON")!.name, "Название OZON");
  assert.equal(after.find(member => member.market === "OZON")!.editRevision,7);
  const sent: PrintingCatalogChange[] = [];
  const engine = createDatabase(db.store, async change => {
    if (change) sent.push(change);
    return { status: "applied" };
  });
  const response = await engine.command("catalog.save-family", {
    importId, baseSku, expected:await expected(), members:[], common:{ size: "30 × 40" },
  }, crypto.randomUUID(), "owner");
  assert.deepEqual(new Set(sent.map(change => change.market)), new Set(["WB", "OZON"]));
  assert.equal(response.printingCatalogSync,"applied");
  assert.equal((response.printingCatalogResults as unknown[]).length,2);
  const final = await read();
  assert.ok(final.every(member => member.size === "30 × 40"));
});

test("new paired marketplace uses exact suffix, inherited known values, valid distinct barcode; draft or duplicate never replaces original", async t => {
  const wb = card("WB", { boxType:"M" });
  const { raw, read, command } = await setup(t, [wb]);
  const draft = { ...card("OZON"), barcode:"OZN9999999999", labelSha:null };
  await assert.rejects(command({ common:{}, members:[{ create:true, revision:0, product:{ ...draft, barcode:"" } }] }), /штрихкод/iu);
  assert.equal(raw().length,1);
  const response = await command({ common:{}, members:[{ create:true, revision:0, product:draft }] });
  assert.equal(response.updatedCards,1);
  const members = await read();
  assert.equal(members.length,2);
  const added = members.find(member => member.market === "OZON")!;
  assert.equal(added.name,wb.name);
  assert.equal(added.barcode,draft.barcode);
  assert.equal(added.sku,baseSku + "(OZ)");
  assert.equal(added.boxType,wb.boxType);
  assert.equal(added.workNorms?.packing,wb.workNorms?.packing);
  assert.equal(added.labelSha,null);
  assert.equal(members.find(member => member.market === "WB")!.editRevision,7);
  await assert.rejects(command({ common:{}, members:[{ create:true, revision:0, product:draft }] }), /уже есть карточка/iu);
  assert.equal(raw().length,2);
});

test("family with missing shop cannot be reassigned or partially saved", async t => {
  const old = card("WB", { store:"", id:JSON.stringify(["WB","",baseSku]) });
  const { raw, command } = await setup(t, [card("OZON"),old]);
  const before = raw();
  await assert.rejects(command({ common:{ name:"Новое название" } }), /Укажите магазин в исходной карточке/);
  assert.deepEqual(raw(),before);
  await assert.rejects(command({ common:{}, members:[{id:old.id,revision:7,product:{...old,store:"1"}}] }), /Нельзя менять исходную карточку/);
  assert.deepEqual(raw(),before);
});


test("every linked marketplace needs its own current route confirmation; one invalid confirmation rolls back the entire family", async t => {
  const { db, read, raw, expected } = await setup(t);
  const routeRequests: string[] = [];
  const services: CatalogRouteReviewServices = { fetcher: { async fetch(request) {
    const body = await request.json() as { market:string };
    routeRequests.push(body.market);
    return Response.json({status:"ready",rows:[]});
  } } };
  const draft = { machine:"XEROX", printExtension:"X", rollMultiplicity:"", xeroxMultiplicity:"10", sheetsPerUnit:"1" };
  const members = await read();
  const confirmations = await Promise.all(members.map(async product => {
    const preview = await catalogRoutePreview(db.store, { id:product.id, expectedRevision:7, draft }, "owner", services);
    const {token} = await preview.json() as {token:string};
    return { id:product.id, revision:7, product:{ ...product, ...draft }, routeConfirmation:{token,choices:[]} };
  }));
  assert.notEqual(confirmations[0].routeConfirmation.token, confirmations[1].routeConfirmation.token);
  const engine = createDatabase(db.store, undefined, services);
  const payload = { importId, baseSku, expected:await expected(), common:draft, members:confirmations };
  const old = raw();
  await assert.rejects(engine.command("catalog.save-family", {
    ...payload, members:[confirmations[0],{...confirmations[1], routeConfirmation:confirmations[0].routeConfirmation}],
  },crypto.randomUUID(),"owner"),/Список заданий изменился/);
  assert.deepEqual(raw(),old);
  assert.equal(db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()!.n,0);
  const result = await engine.command("catalog.save-family",payload,crypto.randomUUID(),"owner");
  assert.equal(result.updatedCards,2);
  assert.ok((await read()).every(product => product.machine==="XEROX" && product.printExtension==="X"));
  const events = db.sqlite.prepare("select evidence from av2_quality_repairs where kind='catalog.edit' order by entity_id").all();
  assert.equal(events.length,2);
  assert.ok(events.every(event => String(event.evidence).includes('token')));
  assert.deepEqual(new Set(routeRequests),new Set(["WB","OZON"]));
});


test("edited barcode or common label fields never print stale image; original media is retained and replacement clears review", async t => {
  const wb = card("WB", { packaging:"П.17х22" });
  const ozon = card("OZON", { packaging:"П.17х22" });
  const { db, read, raw, command } = await setup(t,[wb,ozon]);
  const insert = db.sqlite.prepare("insert into av2_catalog_media(sha256,mime_type,bytes,created_at) values(?,?,?,?)");
  for (const sha of [wb.labelSha!,ozon.labelSha!,"c".repeat(64),"d".repeat(64)]) insert.run(sha,"image/png",42,timestamp);
  async function label(id:string) {
    const params = new URLSearchParams({ entry:id, catalogImport:importId });
    const response = await labelsApi(new Request("https://assembly.test/api/labels?"+params),db.store,undefined,"owner","owner");
    assert.equal(response.status,200);
    return (await response.json() as {items:PrintableLabel[]}).items[0];
  }
  assert.equal((await label(wb.id)).status,"found");
  assert.equal((await label(ozon.id)).status,"found");
  // A changed common name changes Ozon's label only. WB's identity and original bytes remain.
  await command({common:{name:"Новое название"}});
  assert.equal((await label(wb.id)).status,"found");
  assert.equal((await label(ozon.id)).status,"barcode_only");
  const staleOzon = (await read()).find(member => member.id===ozon.id)!;
  assert.equal(staleOzon.labelNeedsRefresh,true);
  assert.equal((await label(ozon.id)).imageUrl,undefined);
  assert.equal(staleOzon.labelSha,ozon.labelSha);
  const target = await catalogLabelTargets(db.store,importId,[ozon.id]);
  assert.equal(target[0].needsLabel,1);
  // A regenerated label can replace the stale attachment through the existing batch API.
  const replacement = "c".repeat(64);
  const attached = await db.command("catalog.attachLabels",{
    importId,entries:[{id:ozon.id,sha256:replacement,inputKey:labelInputKey(staleOzon),revision:staleOzon.editRevision}],
  },crypto.randomUUID(),"owner");
  assert.deepEqual(attached.attached,[ozon.id]);
  assert.equal((await label(ozon.id)).imageUrl, "/api/catalog/media?sha256="+replacement);
  assert.equal((await read()).find(member=>member.id===ozon.id)?.labelNeedsRefresh,undefined);
  // A per-market barcode update makes only that market's label stale.
  const currentWb = (await read()).find(member => member.id===wb.id)!;
  await command({common:{},members:[{id:wb.id,revision:currentWb.editRevision,product:{...currentWb,barcode:"1234567890123"}}]});
  assert.equal((await label(wb.id)).status,"barcode_only");
  assert.equal((await label(ozon.id)).status,"found");
  const staleWb = (await read()).find(member=>member.id===wb.id)!;
  assert.equal(staleWb.labelSha,wb.labelSha);
  assert.equal(staleWb.labelNeedsRefresh,true);
  assert.equal(JSON.parse(String(raw().find(row=>row.entry_id===wb.id)!.data)).labelSha,wb.labelSha);
  // An individual new label upload preserves the other market and clears the review flag.
  await command({common:{},members:[{id:wb.id,revision:staleWb.editRevision,product:{...staleWb,labelSha:"d".repeat(64)}}]});
  assert.equal((await label(wb.id)).imageUrl,"/api/catalog/media?sha256="+"d".repeat(64));
  assert.equal((await read()).find(member=>member.id===wb.id)?.labelNeedsRefresh,undefined);
  const audits = db.sqlite.prepare("select * from av2_quality_repairs where kind='catalog.edit'").all();
  assert.ok(audits.some(row => String(row.before).includes(wb.labelSha!)));
  assert.equal(db.sqlite.prepare("select count(*) n from av2_catalog_media").get()!.n,4);
});


test("one article stays in one shop for both newly created marketplace listings", async t => {
  const { read, raw, command } = await setup(t,[]);
  const wb = card("WB",{store:"2",boxType:"M",labelSha:null});
  const ozon = card("OZON",{boxType:"M",labelSha:null});
  const drafts = [wb,ozon].map(product=>({create:true,revision:0,product}));
  await assert.rejects(command({common:{name:"Новый товар"},members:drafts}),/одному магазину/);
  assert.equal(raw().length,0);
  const created = await command({common:{name:"Новый товар"},members:[
    drafts[0],{...drafts[1],product:{...ozon,store:"2"}},
  ]});
  assert.equal(created.updatedCards,2);
  assert.deepEqual((await read()).map(member=>member.store),["2","2"]);
});

test("existing article allows missing partner in its already established shop only", async t => {
  const wb = card("WB",{boxType:"M"});
  const { read, raw, command } = await setup(t,[wb]);
  const ozon = card("OZON",{labelSha:null,boxType:"M",store:"2"});
  await assert.rejects(command({common:{},members:[{create:true,revision:0,product:ozon}]}),/одному магазину/);
  assert.equal(raw().length,1);
  await command({common:{},members:[{create:true,revision:0,product:{...ozon,store:"1"}}]});
  assert.deepEqual((await read()).map(member=>member.store),["1","1"]);
});

test("legacy multiple-shop and missing-shop families retain their existing identities and allow no new listings without correction", async t => {
  const wb = card("WB");
  const ozon = card("OZON",{store:"2",id:JSON.stringify(["OZON","2",baseSku+"(OZ)"])});
  const { read,raw,command } = await setup(t,[wb,ozon]);
  const before = raw();
  await assert.rejects(command({common:{},members:[{create:true,revision:0,product:card("OZON",{labelSha:null,boxType:"M"})}]}),/разные или неизвестные магазины/);
  assert.deepEqual(raw(),before);
  await command({common:{name:"Общее название"}});
  const updated = await read();
  assert.ok(updated.every(member=>member.name==="Общее название"));
  assert.deepEqual(updated.map(member=>[member.id,member.store]).sort(),[[ozon.id,"2"],[wb.id,"1"]].sort());

  const old = card("WB",{store:"",id:JSON.stringify(["WB","",baseSku])});
  const other = await setup(t,[old]);
  await assert.rejects(other.command({common:{},members:[{create:true,revision:0,product:card("OZON",{labelSha:null,boxType:"M"})}]}),/разные или неизвестные магазины/);
  assert.equal(other.raw().length,1);
});


test("legacy barcode-handoff interactive creation also respects one shop and prevents a duplicate marketplace variant", async t => {
  const wb = card("WB",{boxType:"M"});
  const { db,raw,read } = await setup(t,[wb]);
  const ozon = card("OZON",{boxType:"M",labelSha:null,store:"2"});
  const save = (product:ManagedProduct, barcodeHandoff:boolean) => db.command("catalog.save",{
    importId,create:true,revision:0,product,barcodeHandoff,
  },crypto.randomUUID(),"owner");
  await assert.rejects(save(ozon,true),/одному магазину/);
  await assert.rejects(save(ozon,false),/одному магазину/);
  assert.equal(raw().length,1);
  await save({...ozon,store:"1"},true);
  assert.deepEqual((await read()).map(member=>member.store),["1","1"]);
  await assert.rejects(save({...ozon,store:"1",sku:baseSku},true),/уже есть карточка товара/);
  assert.equal(raw().length,2);
});

test("WB marketplace code and additional barcodes are editable without altering the primary label, Ozon card or history", async t => {
  const wb = card("WB", { wbExport: { id: "1903968300", barcodes: ["2058763927629"] } });
  const ozon = card("OZON");
  const { db, read, raw, command } = await setup(t, [wb, ozon]);
  const initial = await read();
  const originalOzon = raw().find(row => row.entry_id === ozon.id);
  const edit = async (wbExport: NonNullable<ManagedProduct['wbExport']>) => {
    const before = (await read()).find(member => member.market === 'WB')!;
    return command({ common: {}, members: [{ id: before.id, revision: before.editRevision,
      product: { ...before, wbExport } }] });
  };
  const result = await edit({ id: "1903968301", barcodes: ["2058763927630", "2058763927630"] });
  assert.equal(result.updatedCards, 1);
  const saved = (await read()).find(member => member.market === 'WB')!;
  assert.deepEqual(saved.wbExport, { id: "1903968301", barcodes: ["2058763927630"] });
  for (const key of ["id", "sku", "store", "barcode", "labelSha", "labelNeedsRefresh", "rows"] as const)
    assert.deepEqual(saved[key], initial.find(member => member.id === wb.id)![key], key);
  assert.deepEqual(raw().find(row => row.entry_id === ozon.id), originalOzon);
  const audit = db.sqlite.prepare("select before,after from av2_quality_repairs where kind='catalog.edit'").get()!;
  assert.deepEqual(JSON.parse(String(audit.before)).wbExport, wb.wbExport);
  assert.deepEqual(JSON.parse(String(audit.after)).wbExport, saved.wbExport);
  assert.deepEqual((await searchReturnMarkets(db.store, ["1903968301"], {})).items.map(item => item.market).sort(), ["OZON", "WB"]);
  assert.deepEqual((await searchReturnMarkets(db.store, ["2058763927630"], {})).items.map(item => item.id), [wb.id]);
  for (const old of ["1903968300", "2058763927629"])
    assert.equal((await searchReturnCatalog(db.store, old, {})).items.some(item => item.id === wb.id), false);

  await edit({ id: "", barcodes: [] });
  const cleared = (await read()).find(member => member.id === wb.id)!;
  assert.deepEqual(cleared.wbExport, { id: "", barcodes: [] });
  const oldReference = { "1903968301": { entryId: wb.id, barcodes: [wb.barcode] } };
  assert.equal((await searchReturnCatalog(db.store, "1903968301", oldReference)).items.some(item => item.id === wb.id), false);
  assert.equal((await searchReturnMarkets(db.store, ["1903968301"], oldReference)).items.some(item => item.id === wb.id), false);
  assert.deepEqual((await searchReturnCatalog(db.store, wb.barcode, {})).items.map(item => item.id), [wb.id]);
});

test("an additional barcode on a legacy WB card leaves the verified code fallback available", async t => {
  const wb = card("WB");
  const { db, read, command } = await setup(t, [wb, card("OZON")]);
  const legacy = { "1903968300": { entryId: wb.id, barcodes: [wb.barcode] } };
  await command({ common: {}, members: [{ id: wb.id, revision: 7, product: { ...wb, wbExport: { barcodes: ["2058763927629"] } } }] });
  assert.deepEqual((await read()).find(member => member.id === wb.id)?.wbExport, { barcodes: ["2058763927629"] });
  assert.equal((await searchReturnCatalog(db.store, "1903968300", legacy)).items[0]?.id, wb.id);
  assert.equal((await searchReturnMarkets(db.store, ["1903968300"], legacy)).items.length, 2);
});

test("new WB identifiers reject cross-card collisions, invalid values and edits to Ozon without changing any record", async t => {
  const wb = card("WB", { wbExport: { id: "1903968300", barcodes: ["2058763927629"] } });
  const ozon = card("OZON");
  const other = card("WB", { id: JSON.stringify(["WB", "2", "OTHER.001"]), sku: "OTHER.001", store: "2", aliases: ["OTHER.001"],
    barcode: "1234567890123", wbExport: { id: "1999999999", barcodes: ["2234567890123"] } });
  const { read, raw, command } = await setup(t, [wb, ozon, other]);
  const snapshot = raw();
  const wbEdit = (wbExport: NonNullable<ManagedProduct['wbExport']>) => command({ common: {}, members: [{ id: wb.id,
    revision: 7, product: { ...wb, wbExport } }] });
  for (const id of [other.wbExport!.id!, other.barcode, other.wbExport!.barcodes[0]])
    await assert.rejects(wbEdit({ id, barcodes: [] }), /уже связан/);
  for (const barcode of [other.wbExport!.id!, other.barcode, other.wbExport!.barcodes[0]])
    await assert.rejects(wbEdit({ id: "1903968300", barcodes: [barcode] }), /уже связан/);
  await assert.rejects(wbEdit({ id: "not a code", barcodes: [] }), /Код WB/);
  await assert.rejects(wbEdit({ id: "1903968300", barcodes: ["ABC123"] }), /штрихкоды WB/);
  await assert.rejects(command({ common: {}, members: [{ id: ozon.id, revision: 7,
    product: { ...ozon, wbExport: { id: "1903968301", barcodes: [] } } }] }), /только к карточке WB/);
  assert.deepEqual(raw(), snapshot);
  await command({ common: { name: "Обновлённое название" }, members: [{ id: wb.id, revision: 7, product: wb }] });
  assert.deepEqual((await read()).find(member => member.id === wb.id)?.wbExport, wb.wbExport);
});

test("WB identifiers can be saved on a new card and collisions inside the same family transaction are rejected", async t => {
  const { read, raw, command } = await setup(t, []);
  const wb = card("WB", { boxType: "M", labelSha: null, wbExport: { id: "1903968301", barcodes: ["2058763927630"] } });
  const ozon = card("OZON", { boxType: "M", labelSha: null, barcode: "2058763927630" });
  const create = (product: ManagedProduct) => ({ create: true, revision: 0, product });
  await assert.rejects(command({ common: { name: "Новый товар" }, members: [create(wb), create(ozon)] }), /другой карточке товара/);
  assert.equal(raw().length, 0);
  const result = await command({ common: { name: "Новый товар" }, members: [create(wb), create({ ...ozon, barcode: "OZN9999999999" })] });
  assert.equal(result.updatedCards, 2);
  assert.deepEqual((await read()).find(member => member.market === "WB")?.wbExport, wb.wbExport);
});

test("concurrent commands for distinct WB products cannot both claim the same code", async t => {
  const first = card("WB");
  const second = card("WB", { id: JSON.stringify(["WB", "2", "OTHER.001"]), sku: "OTHER.001", store: "2", aliases: ["OTHER.001"], barcode: "1234567890123" });
  const { db } = await setup(t, [first, second]);
  const write = (product: ManagedProduct) => db.command("catalog.save-family", {
    importId, baseSku: product.sku, common: {}, expected: [{ id: product.id, revision: 7 }],
    members: [{ id: product.id, revision: 7, product: { ...product, wbExport: { id: "1903968301", barcodes: [] } } }],
  }, crypto.randomUUID(), "owner");
  const outcomes = await Promise.allSettled([write(first), write(second)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  const failed = outcomes.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.match(String(failed.reason), /уже связан/);
  assert.equal(db.sqlite.prepare("select count(*) n from av2_catalog_products where json_extract(data,'$.wbExport.id')=?").get("1903968301")!.n, 1);
});

test("a historical family with two WB shops cannot acquire duplicate identifiers in one command", async t => {
  const first = card("WB");
  const second = card("WB", { id: JSON.stringify(["WB", "2", baseSku]), store: "2", barcode: "1234567890123" });
  const { command, raw } = await setup(t, [first, second]);
  const snapshot = raw();
  const edit = (product: ManagedProduct) => ({ id: product.id, revision: 7,
    product: { ...product, wbExport: { id: "1903968301", barcodes: [] } } });
  await assert.rejects(command({ common: {}, members: [edit(first), edit(second)] }), /другой карточке товара/);
  assert.deepEqual(raw(), snapshot);
});
