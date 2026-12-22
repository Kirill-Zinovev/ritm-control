import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createReturnsCatalog } from "../runtime/returns-catalog.mjs";
import { staffMedia } from "../runtime/staff-media.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCKQAAAAASUVORK5CYII=","base64");
const source = "https://basket-27.wbbasket.ru/vol123/part12340/1234056/images/big/1.webp";
const other = "https://basket-27.wbbasket.ru/vol125/part12500/1250056/images/big/1.webp";
const cookie = "__Host-ritm-print-d1=fixture-only";
const origin = "https://zzz:8673";
const rowId = "123::ritm-01234567-89ab-cdef-abcd-0123456789ab-42:15";

async function fixture(t,{cache=true,fetchSource,role="manager",department="box",cards=[]}={}) {
  const root = await mkdtemp(path.join(os.tmpdir(),"ritm-staff-photo-test-"));
  const files = [], dirs = [];
  let media;
  t.after(async () => {
    media?.close();
    for (const file of files.reverse()) await unlink(file);
    for (const dir of dirs.reverse()) await rmdir(dir);
    await rmdir(root);
  });
  async function dir(name) {
    const target = path.join(root,name);
    await mkdir(target); dirs.push(target);
  }
  async function put(name,bytes) {
    const file = path.join(root,name);
    await writeFile(file,bytes); files.push(file); return file;
  }
  await dir("r2-bulk");
  await put("r2-bulk/r2-verification.json",JSON.stringify({verified:[
    {key:"catalog/images/"+hash(other),sha256:hash(png)}
  ]}));
  let cachedFile;
  if (cache) {
    await dir("photo-cache"); await dir("photo-cache/files");
    cachedFile = await put("photo-cache/files/"+hash(png),png);
    await put("photo-cache/index.json",JSON.stringify({format:1,images:[
      {id:hash(source),sha256:hash(png),bytes:png.length}
    ]}));
  }
  const filenames={assembly:path.join(root,"assembly.sqlite"),printing:path.join(root,"printing.sqlite")};
  const a = new DatabaseSync(filenames.assembly), p = new DatabaseSync(filenames.printing);
  files.push(filenames.assembly,filenames.printing);
  try {
    a.exec(`CREATE TABLE av2_catalog_imports(id TEXT,state TEXT);
      INSERT INTO av2_catalog_imports VALUES('current','active');
      CREATE TABLE av2_catalog_products(updated_at TEXT);
      CREATE TABLE av2_catalog_media(sha256 TEXT);
      CREATE TABLE av2_catalog_photos(import_id TEXT,photo_id TEXT,data TEXT);
      CREATE TABLE av2_photo_overrides(sku TEXT,url TEXT,updated_at TEXT);
      CREATE TABLE av2_source_photos(position_id TEXT,sku TEXT,url TEXT);
      CREATE TABLE av2_resolved_catalog_entries(market TEXT,store TEXT,sku TEXT,import_id TEXT,data TEXT);`);
    p.exec(`CREATE TABLE printing_supplies(id TEXT,name TEXT,market TEXT,department TEXT,kind TEXT);
      INSERT INTO printing_supplies VALUES('spb','OZON СПБ 2-й магазин','OZON','box','supply');
      CREATE TABLE printing_positions(supply_id TEXT,row_id TEXT,payload TEXT);`);
    const card = (market,store,sku,aliases,photoUrl) => a.prepare("INSERT INTO av2_resolved_catalog_entries VALUES(?,?,?,'current',?)")
      .run(market,store,sku,JSON.stringify({aliases,photoUrl}));
    card("OZON","2","MATCH(OZ)",["MATCH"],source);
    card("OZON","1","MATCH(OZ)",["MATCH"],other);
    card("OZON","1","GI0001.A0018(OZ)",[],source);
    card("WB","1","GI0001.A0018",[],other);
    card("WB","2","WB_ONLY",[],other);
    card("OZON","1","OTHER_STORE",[],other);
    card("OZON","2","CORRECTED(OZ)",["CORRECTED"],"");
    card("OZON","2","SHARED",[],"");
    card("WB","1","SHARED",[],"");
    for (const entry of cards) a.prepare("INSERT INTO av2_resolved_catalog_entries VALUES(?,?,?,?,?)")
      .run(entry.market,entry.store,entry.sku,entry.importId,JSON.stringify(entry));
    for (const sku of ["CORRECTED","SHARED"]) a.prepare("INSERT INTO av2_photo_overrides VALUES(?,?,?)").run(sku,source,"today");
    p.prepare("INSERT INTO printing_positions VALUES('spb',?,?)").run(rowId,JSON.stringify({article:"NATIVE",photo:""}));
    const external = "RITM-SUPPLY-01234567-89ab-cdef-abcd-0123456789ab|box:123|uid:ritm-01234567-89ab-cdef-abcd-0123456789ab-42|NATIVE";
    a.prepare("INSERT INTO av2_source_photos VALUES(?,?,?)").run(external,"NATIVE",source);
  } finally { a.close(); p.close(); }
  media = await staffMedia({stageRoot:root,filenames,key:Buffer.alloc(32,3),fetchSource,
    getBucket:async()=>({get:async key=>[`catalog/images/${hash(other)}`, `catalog/media/${hash(png)}`].includes(key)
      ? {size:png.length,arrayBuffer:async()=>png} : null}),
    fetchWorker:async app=>Response.json(app === "main" ? {authorized:true,role:"manager"} :
      app === "assembly" ? {role} : {department})});
  async function rows(articles,supply="spb") {
    const request = new Request(origin+"/api/printing-workspace?supply="+supply,{headers:{cookie}});
    const rows = articles.map(article=>({article,id:rowId,photo:""}));
    return (await (await media.decorate("printing",request,Response.json({rows}))).json()).rows;
  }
  const image = (url,identity=cookie,method="GET") => media.image("printing",new Request(new URL(url,origin),{method,headers:{cookie:identity}}));
  return {media,rows,image,cachedFile,filenames};
}

test("local photos retain exact supply, marketplace, store and unambiguous aliases",async t => {
  const {rows,media,image} = await fixture(t);
  assert.deepEqual(media.cacheInfo,{urls:1,files:1});
  const [match,wrongMarket,wrongStore,corrected,ambiguous,native] =
    await rows(["MATCH","WB_ONLY","OTHER_STORE","CORRECTED","SHARED","NATIVE"]);
  for (const row of [match,corrected,native]) assert.ok(row.photo.includes("/images/"+hash(source)+"/"));
  for (const row of [wrongMarket,wrongStore,ambiguous]) assert.equal(row.photo,"");
  assert.deepEqual(Buffer.from(await (await image(match.photo)).arrayBuffer()),png);
  const request = new Request(origin+"/api/printing-workspace",{headers:{cookie}});
  const unresolved = await media.decorate("printing",request,Response.json({rows:[{article:"MATCH",market:"OZON",photo:""}]}));
  assert.equal((await unresolved.json()).rows[0].photo,"");
});

test("stock history uses the saved catalog scope and signs only matching photos", async t => {
  const { media } = await fixture(t);
  const request = new Request("https://zzz:8671/api/stocks/history", {
    headers: { cookie: "__Host-ritm_owner_session=fixture-only" },
  });
  const workspace = {
    active: [{ article: "MATCH", catalogStore: "2", quantity: 400 }],
    ready: [{ article: "WB_ONLY", catalogStore: "2", quantity: 250 }],
    checking: [{ article: "OTHER_STORE", catalogStore: "2" }],
    completed: [{ article: "MATCH(OZ)", catalogMarket: "OZON", catalogStore: "1" }],
    entries: [{ article: "MATCH" }, { article: "MISSING", photoUrl: source }],
  };
  const result = await (await media.decorate("main", request, Response.json(workspace))).json();
  assert.match(result.active[0].photoUrl, new RegExp(`/images/${hash(source)}/`));
  assert.equal(result.active[0].quantity, 400);
  assert.match(result.ready[0].photoUrl, new RegExp(`/images/${hash(other)}/`));
  assert.match(result.completed[0].photoUrl, new RegExp(`/images/${hash(other)}/`));
  assert.equal(result.checking[0].photoUrl, "");
  assert.deepEqual(result.entries.map(row => row.photoUrl), ["", ""]);
  const photoRequest = new Request(new URL(result.active[0].photoUrl, request.url), { headers: request.headers });
  assert.deepEqual(Buffer.from(await (await media.image("main", photoRequest)).arrayBuffer()), png);
});

test("stock photos match Ozon cards whose only catalog key includes (OZ)", async t => {
  const { media } = await fixture(t);
  const request = new Request("https://zzz:8671/api/stocks/history", {
    headers: { cookie: "__Host-ritm_owner_session=fixture-only" },
  });
  const active = [
    { article: "GI0001.A0018", catalogStore: "1" },
    { article: "GI0001.A0018", catalogStore: "1", catalogMarket: "OZON" },
    { article: "GI0001.A0018 (OZ)", catalogStore: "1" },
    { article: "GI0001.A0018", catalogStore: "2" },
    { article: "GI0001.A0018", catalogStore: "1", catalogMarket: "WB" },
  ];
  const result = await (await media.decorate("main", request, Response.json({active}))).json();
  for (const row of result.active.slice(0, 3)) assert.match(row.photoUrl, new RegExp(`/images/${hash(source)}/`));
  assert.equal(result.active[3].photoUrl, "");
  assert.match(result.active[4].photoUrl, new RegExp(`/images/${hash(other)}/`));
});

test("Box matches either Ozon spelling within the confirmed marketplace and store", async t => {
  const { rows, filenames } = await fixture(t);
  const printer = new DatabaseSync(filenames.printing);
  try {
    printer.exec("INSERT INTO printing_supplies VALUES('ozon-1','OZON тест · Магазин 1','OZON','box','supply')");
  } finally { printer.close(); }
  for (const row of await rows(["GI0001.A0018(OZ)","GI0001.A0018 (OZ)","GI0001.A0018"], "ozon-1")) {
    assert.match(row.photo, new RegExp("/images/" + hash(source) + "/"));
  }
  const [wrongStore] = await rows(["GI0001.A0018"]);
  assert.equal(wrongStore.photo,"");
});

test("Box displays a current uploaded Ozon photo when an old card has the same article", async t => {
  const { rows, image, filenames } = await fixture(t);
  const a = new DatabaseSync(filenames.assembly);
  try {
    const uploaded = hash(png);
    a.prepare("INSERT INTO av2_catalog_media VALUES (?)").run(uploaded);
    const card = a.prepare("INSERT INTO av2_resolved_catalog_entries VALUES('OZON','2',?,'current',?)");
    const photoUrl = "/api/catalog/media?sha256=" + uploaded;
    card.run("YD0003.A0102",JSON.stringify({retiredIdentity:true,photoUrl}));
    card.run("YD0003.A0102(OZ)",JSON.stringify({aliases:["YD0003.A0102","YD0003.A0102(OZ)"],photoUrl}));
    card.run("OLD_ONLY",JSON.stringify({retiredIdentity:true,photoUrl}));
  } finally { a.close(); }
  const [active,retired] = await rows(["YD0003.A0102","OLD_ONLY"]);
  assert.match(active.photo, new RegExp("/media/" + hash(png) + "/"));
  assert.deepEqual(Buffer.from(await (await image(active.photo)).arrayBuffer()),png);
  assert.equal(retired.photo,"");
});

test("the local printing workspace hides links to imported sheet rows",async t => {
  const {media} = await fixture(t);
  const request = new Request(origin+"/api/printing-workspace",{headers:{cookie}});
  const row = {id:rowId,article:"MATCH",plan:10,fingerprint:"current",
    url:"https://docs.google.com/spreadsheets/d/source/edit#gid=1&range=4:4",
    layoutUrl:"https://example.invalid/layout"};
  const response = await media.decorate("printing",request,Response.json({rows:[row]}));
  const {url,...expected} = row;
  assert.deepEqual((await response.json()).rows,[expected]);
});

test("roll stock uses the current title for the saved marketplace and store", async t => {
  const { media, filenames } = await fixture(t);
  t.mock.timers.enable({ apis:["Date"] });
  const printDb = new DatabaseSync(filenames.printing);
  try {
    printDb.exec(`INSERT INTO printing_supplies VALUES('stock-8','Запасы склад · Заявка №8','OZON','roll','stock')`);
  } finally { printDb.close(); }
  const original = {article:"WT0029.A0037",catalogStore:"1",name:"Описание из заявки",size:"100 × 30",plan:10,printed:10};
  const input = [original,{...original,catalogStore:""},{...original,article:"RETIRED"}];
  const request = new Request(origin + "/api/printing-workspace?supply=stock-8",{headers:{cookie}});
  const rows = async () => (await (await media.decorate("printing",request,Response.json({rows:input}))).json()).rows;
  const assemblyDb = new DatabaseSync(filenames.assembly);
  let revision;
  try {
    const insertCard = assemblyDb.prepare("INSERT INTO av2_resolved_catalog_entries VALUES(?,?,?,'current',?)");
    function card(market, store, sku, name, aliases = [], retiredIdentity = false) {
      insertCard.run(market,store,sku,JSON.stringify({name,aliases,retiredIdentity}));
    }
    card("OZON","1","WT0029.A0037(OZ)","Название Ozon",["WT0029.A0037"]);
    card("WB","1","WT0029.A0037","Название WB");
    card("OZON","2","WT0029.A0037(OZ)","Другой магазин",["WT0029.A0037"]);
    card("OZON","1","RETIRED","Архивная карточка",[],true);
    assert.deepEqual(await rows(),[{...original,name:"Название Ozon"},...input.slice(1)]);
    revision = media.catalogTitleRevision();
    assemblyDb.prepare("UPDATE av2_resolved_catalog_entries SET data=json_set(data,'$.name',?) WHERE market='OZON' AND store='1' AND sku=?")
      .run("Обновлённое название Ozon","WT0029.A0037(OZ)");
    assemblyDb.prepare("INSERT INTO av2_catalog_products VALUES(?)").run(new Date().toISOString());
  } finally { assemblyDb.close(); }
  t.mock.timers.tick(5001);
  assert.notEqual(media.catalogTitleRevision(),revision);
  assert.deepEqual(await rows(),[{...original,name:"Обновлённое название Ozon"},...input.slice(1)]);
});

test("layout images are available to validated Printing departments only", async t => {
  const main = new Request("https://zzz:8671/api/layout-workflow?view=photo");
  const printing = new Request(origin + "/api/printing-layouts?view=photo", { headers: { cookie } });
  for (const department of ["box", "roll", "cutter"]) {
    const { media } = await fixture(t, { department });
    const response = await media.layoutPhoto(main, "WB_ONLY", printing);
    assert.equal(response.status, 200, department);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    assert.equal((await media.layoutPhoto(main, "WB_ONLY")).status, 404);
  }
  for (const department of [null, "unknown"]) {
    const { media } = await fixture(t, { department });
    assert.equal((await media.layoutPhoto(main, "WB_ONLY", printing)).status, 404);
  }
});

test("layout images use catalog aliases and uniquely linked corrections", async t => {
  const { media } = await fixture(t);
  const main = new Request("https://zzz:8671/api/layout-workflow?view=photo");
  const printing = new Request(origin + "/api/printing-layouts?view=photo", { headers: { cookie } });
  for (const article of ["MATCH", "CORRECTED", "CORRECTED(OZ)"]) {
    const response = await media.layoutPhoto(main, article, printing);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  for (const article of ["SHARED", "MISSING"]) {
    assert.equal((await media.layoutPhoto(main, article, printing)).status, 404);
  }
});

test("returns reuse authenticated catalog photos and keep unknown articles photo-free", async t => {
  const { media, filenames } = await fixture(t);
  const db = new DatabaseSync(filenames.assembly);
  try {
    db.prepare(`INSERT INTO av2_resolved_catalog_entries VALUES ('WB','1','WI0001.A0001','current',?)`)
      .run(JSON.stringify({ name: "Наклейки", aliases: [], photoUrl: source }));
    db.prepare(`INSERT INTO av2_resolved_catalog_entries VALUES ('OZON','1','WI0001.A0001(OZ)','current',?)`)
      .run(JSON.stringify({ name: "Альтернативное название", aliases: ["WI0001.A0001"], photoUrl: other }));
    db.prepare(`INSERT INTO av2_resolved_catalog_entries VALUES ('WB','1','WI0002.A0002','current',?)`)
      .run(JSON.stringify({ name: "Карточка перемещена", aliases: [], retiredIdentity: true, photoUrl: source }));
    const assemblyDb = { prepare: sql => ({ bind: (...args) => ({
      all: () => ({ results: db.prepare(sql).all(...args) }),
    }) }) };
    const catalog = createReturnsCatalog({ assemblyDb, media });
    const known = await catalog.lookup(" wi0001.a0001 ");
    assert.deepEqual(known, { name: "Наклейки", photoUrl: "/api/returns/photo/WI0001.A0001" });
    assert.deepEqual(await catalog.lookup("WI0002.A0002"), {});
    assert.deepEqual(await catalog.lookup("WI0003.A0003"), {});
    const url = "https://zzz:8671" + known.photoUrl;
    assert.equal((await catalog.photo("WI0001.A0001", new Request(url))).status, 404);
    const request = new Request(url, { headers: { cookie: "__Host-ritm_session=fixture-only" } });
    const photo = await catalog.photo("WI0001.A0001", request);
    assert.equal(photo.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
    assert.equal((await catalog.photo("%ff", request)).status, 404);
  } finally { db.close(); }
});

test("an already open layout can read a photo added later to its catalog card", async t => {
  const { media, filenames } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const main = new Request("https://zzz:8671/api/layout-workflow?view=photo");
  const printing = new Request(origin + "/api/printing-layouts?view=photo", { headers: { cookie } });
  assert.equal((await media.layoutPhoto(main, "ADDED_LATER", printing)).status, 404);

  const assembly = new DatabaseSync(filenames.assembly);
  try {
    const photoId = hash(png);
    assembly.prepare("INSERT INTO av2_catalog_media VALUES (?)").run(photoId);
    assembly.prepare("INSERT INTO av2_catalog_products VALUES (?)").run(new Date().toISOString());
    assembly.prepare("INSERT INTO av2_resolved_catalog_entries VALUES ('WB','1','ADDED_LATER','current',?)")
      .run(JSON.stringify({ photoUrl: "/api/catalog/media?sha256=" + photoId }));
  } finally { assembly.close(); }
  t.mock.timers.tick(5001);

  const response = await media.layoutPhoto(main, "ADDED_LATER", printing);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
});

test("cached image verifies bytes, source parameter, session and HEAD",async t => {
  const {rows,image,cachedFile} = await fixture(t);
  const [row] = await rows(["MATCH"]);
  const head=await image(row.photo,cookie,"HEAD");
  assert.equal(head.status,200); assert.equal(head.headers.get("content-type"),"image/png");
  assert.equal(head.headers.get("content-length"),String(png.length)); assert.equal(await head.text(),"");
  assert.equal((await image(row.photo,"")).status,401);
  assert.equal((await image(row.photo,"__Host-ritm-print-d1=different")).status,404);
  assert.equal((await image(row.photo+"?unexpected=1")).status,404);
  await writeFile(cachedFile,Buffer.alloc(png.length)); assert.equal((await image(row.photo)).status,404);
});

test("an older stage without supplemental cache can still serve original R2 photos",async t => {
  const {media,image} = await fixture(t,{cache:false});
  assert.deepEqual(media.cacheInfo,{urls:0,files:0});
  const request = new Request(origin+"/api/printing-workspace",{headers:{cookie}});
  const result = await media.decorate("printing",request,Response.json({rows:[{article:"MATCH",market:"OZON",store:"1",photo:""}]}));
  const [row]=(await result.json()).rows;
  assert.ok(row.photo.includes("/images/"+hash(other)+"/"));
  assert.deepEqual(Buffer.from(await (await image(row.photo)).arrayBuffer()),png);
});

test("the catalog uses an authenticated local thumbnail and preserves its original edit fields",async t => {
  const {media} = await fixture(t);
  const origin = "https://zzz:8672";
  const headers = {cookie:"__Host-av2-manager-link=fixture-only"};
  const get = route => new Request(origin+route,{headers});
  const known = {importId:"current",sku:"MATCH",store:"2",market:"OZON",photoId:null,photoUrl:source};
  const absent = {importId:"current",sku:"UNKNOWN",photoUrl:"https://example.invalid/missing.jpg"};
  const result = await media.decorate("assembly",get("/api/catalog"),Response.json({items:[known,absent]}));
  const {items:[first,second]} = await result.json();
  const thumb = "/api/catalog/media?sha256="+hash(png);
  assert.deepEqual(first,{...known,thumbnailUrl:thumb});
  assert.deepEqual(second,{...absent,thumbnailUrl:""});
  const photo = await media.image("assembly",get(thumb));
  assert.equal(photo.status,200);
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()),png);
  assert.equal((await media.image("assembly",new Request(origin+thumb))).status,401);
  const detail = {...known,photo:{id:"original",primary:source,urls:[other]}};
  const found = await media.decorate("assembly",get("/api/catalog/entry?barcode=TEST"),Response.json({status:"found",entry:detail}));
  assert.deepEqual(await found.json(),{status:"found",entry:{...detail,thumbnailUrl:thumb}});
  const uploaded = { ...detail, photoUrl:"/api/catalog/media?sha256="+"9".repeat(64) };
  const afterUpload = await media.decorate("assembly",get("/api/catalog/entry"),Response.json(uploaded));
  assert.equal((await afterUpload.json()).thumbnailUrl,uploaded.photoUrl);
  const editor = Response.json(known);
  assert.equal(await media.decorate("assembly",get("/api/catalog/manage/products"),editor),editor);
});

test("the office editor previews the exact new WB URL without sending its session to the CDN",async t => {
  const uri = source + "?1796121155281";
  const calls = [];
  const {media} = await fixture(t,{fetchSource:async (url,options) => {
    calls.push({url,options});
    return new Response(png,{headers:{"content-type":"image/png"}});
  }});
  const base = "https://zzz:8672";
  const request = (source, cookie = "__Host-av2-manager-link=fixture-only") =>
    new Request(base+"/api/catalog/photo?"+new URLSearchParams({source}),{headers:{cookie}});
  const result = await media.image("assembly",request(uri));
  assert.equal(result.status,200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()),png);
  assert.equal(calls[0].url,uri);
  assert.equal(calls[0].options.redirect,"error");
  assert.equal(new Headers(calls[0].options.headers).has("cookie"),false);
  assert.equal((await media.image("assembly",request(uri,""))).status,401);
  assert.equal((await media.image("assembly",request("https://example.test/1.webp"))).status,404);
  assert.equal((await media.image("assembly",request(source))).status,200);
  assert.equal(calls.length,1);
  const access = await media.decorate("assembly",new Request(base+"/api/access"),Response.json({role:"manager"}));
  assert.deepEqual(await access.json(),{role:"manager",officePhotoLinks:true});
});

test("a collector cannot fetch uncached URLs and non-image responses never become previews",async t => {
  const uri = source + "?1796121155281";
  const request = new Request("https://zzz:8672/api/catalog/photo?"+new URLSearchParams({source:uri}),
    {headers:{cookie:"fixture=1"}});
  let downloads = 0;
  const fetchSource = async () => {
    downloads++;
    return new Response("html content",{headers:{"content-type":"image/webp"}});
  };
  const collector = await fixture(t,{fetchSource,role:"collector"});
  assert.equal((await collector.media.image("assembly",request)).status,404);
  assert.equal(downloads,0);
  const manager = await fixture(t,{fetchSource});
  assert.equal((await manager.media.image("assembly",request)).status,502);
  assert.equal(downloads,1);
});

test("WB photos on current catalog cards load for returns collectors through the authenticated application", async t => {
  const product = (sku, photoUrl, wbId, retiredIdentity = false) => ({
    market:"WB", store:"1", sku, importId:"current", id:JSON.stringify(["WB","1",sku]),
    photoId:null, photoUrl, wbExport:{id:wbId}, ...(retiredIdentity && {retiredIdentity}),
  });
  const uncachedUrl = source + "?1796121155282";
  const article = product("WB_EXPORTED",uncachedUrl,"1234056");
  const cached = product("WB_ALREADY_CACHED",source,"1234056");
  const mismatch = product("WB_MISMATCH",source + "?1796121155283","1250056");
  const retired = product("WB_RETIRED",source + "?1796121155284","1234056",true);
  const unknown = product("WB_UNKNOWN",source + "?1796121155285","1234056");
  const calls = [];
  const {media} = await fixture(t,{
    role:"collector", cards:[article,cached,mismatch,retired],
    fetchSource:async (url,options) => {
      calls.push({url,options});
      return new Response(png,{headers:{"content-type":"image/png"}});
    },
  });
  const base = "https://zzz:8672";
  const authenticated = {cookie:"fixture=1"};
  const request = (route,headers=authenticated) => new Request(base+route,{headers});
  const response = await media.decorate("assembly",request("/api/catalog?q=WB_EXPORTED"),
    Response.json({items:[article,cached,mismatch,retired,unknown]}));
  const {items} = await response.json();
  const thumb = "/api/catalog/media?sha256=" + hash("catalog-wb-photo-v1:" + uncachedUrl);
  const cachedThumb = "/api/catalog/media?sha256=" + hash(png);
  assert.deepEqual(items.map(item=>item.thumbnailUrl),[thumb,cachedThumb,"","",""]);
  assert.equal(items[0].photoUrl,uncachedUrl);
  const detail = await media.decorate("assembly",request("/api/catalog/entry?sku=WB_EXPORTED"),
    Response.json({status:"found",entry:article}));
  assert.equal((await detail.json()).entry.thumbnailUrl,thumb);

  assert.equal((await media.image("assembly",request(thumb,{}))).status,401);
  assert.equal((await media.image("assembly",request("/api/catalog/photo?"+new URLSearchParams({source:uncachedUrl})))).status,404);
  const unregistered = "/api/catalog/media?sha256=" + hash("catalog-wb-photo-v1:" + unknown.photoUrl);
  const denied = await media.image("assembly",request(unregistered));
  assert.ok(denied === null || denied.status === 404);
  const oldPhoto = await media.image("assembly",request(cachedThumb));
  assert.equal(oldPhoto.status,200);
  assert.deepEqual(Buffer.from(await oldPhoto.arrayBuffer()),png);
  assert.equal(calls.length,0);

  for (let read = 0; read < 2; read++) {
    const photo = await media.image("assembly",request(thumb));
    assert.equal(photo.status,200);
    assert.equal(photo.headers.get("content-type"),"image/png");
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()),png);
  }
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,uncachedUrl);
  assert.equal(calls[0].options.redirect,"error");
  assert.equal(new Headers(calls[0].options.headers).has("cookie"),false);
});

test("the stock draft preview uses local photos without changing its fingerprint or write response",async t => {
  const {media} = await fixture(t);
  const headers = {cookie:"__Host-ritm_session=fixture-only"};
  const post = route => new Request("https://zzz:8671"+route,{method:"POST",headers});
  const draft = {preview:{fingerprint:"unchanged",changes:[
    {article:"MATCH",photoUrl:source},{article:"MISSING",photoUrl:"https://example.invalid/missing.jpg"},
  ]}};
  const result = await media.decorate("main",post("/api/stocks/preview"),Response.json(draft));
  const {preview} = await result.json();
  assert.equal(preview.fingerprint,"unchanged");
  assert.ok(preview.changes[0].photoUrl.startsWith("/api/staff-media/images/"+hash(source)+"/"));
  assert.equal(preview.changes[1].photoUrl,"");
  const saved = Response.json({ok:true,operation:{status:"verified"}});
  assert.equal(await media.decorate("main",post("/api/stocks"),saved),saved);
});

test("catalog save updates both print departments immediately within the exact WB store", async t => {
  const { media, filenames } = await fixture(t);
  const print = new DatabaseSync(filenames.printing);
  const db = new DatabaseSync(filenames.assembly);
  try {
    const insert = db.prepare("INSERT INTO av2_resolved_catalog_entries VALUES(?,?,?,'current',?)");
    for (const [market, store] of [["WB","1"],["WB","2"],["OZON","1"]])
      insert.run(market,store,"SK01",JSON.stringify({name:market + store,aliases:[]}));
    for (const department of ["roll","box"]) {
      print.prepare("INSERT INTO printing_supplies VALUES(?,?,'WB',?,'supply')").run("test-"+department,"WB",department);
      const request = new Request(origin + "/api/printing-workspace?supply=test-"+department,{headers:{cookie}});
      const rows = [{article:"SK01",catalogStore:"1",name:"old",plan:10}, {article:"SK01",catalogStore:"2",name:"old"}];
      const read = async () => (await (await media.decorate("printing",request,Response.json({rows}))).json()).rows;
      assert.equal((await read())[0].name,department === "roll" ? "WB1" : "roll");
      db.prepare("UPDATE av2_resolved_catalog_entries SET data=json_set(data,'$.name',?) WHERE market='WB' AND store='1' AND sku='SK01'").run(department);
      media.invalidateCatalog();
      assert.deepEqual(await read(), [{...rows[0],name:department},{...rows[1],name:"WB2"}]);
    }
  } finally { print.close(); db.close(); }
});

test("stock history resolves shared catalog corrections for old orders without changing production facts", async t => {
  const article = "MI0008.A0002";
  const { media, filenames } = await fixture(t,{cards:[
    {sku:article,market:"WB",store:"2",importId:"current",name:"Наклейки",photoUrl:null},
    {sku:article+"(OZ)",market:"OZON",store:"2",importId:"current",name:"Наклейки Ozon",aliases:[article]},
  ]});
  const db = new DatabaseSync(filenames.assembly);
  try {
    db.prepare("INSERT INTO av2_photo_overrides VALUES(?,?,?)").run(article,source,"today");
    const headers = {cookie:"__Host-ritm_session=fixture-only"};
    const req = new Request("https://zzz:8671/api/stocks/history",{headers});
    const task = {article,catalogStore:"2",quantity:126,print:"done",cut:"not_started",batchName:"Заявка №10"};
    const fields = ["active","ready","checking","entries","completed"];
    const read = async () => (await media.decorate("main",req,Response.json(Object.fromEntries(fields.map(k=>[k,[
      task,{...task,catalogMarket:"WB"},{...task,catalogStore:"1"}
    ]]))))).json();
    const data = await read();
    for (const field of fields) {
      const [old,wb,otherStore] = data[field];
      assert.deepEqual(old,{...task,photoUrl:old.photoUrl,productName:"Наклейки Ozon"});
      assert.ok(old.photoUrl.includes(hash(source)));
      assert.equal(wb.productName,"Наклейки");
      assert.equal(wb.photoUrl,old.photoUrl);
      assert.equal(otherStore.photoUrl,"");
      assert.equal(otherStore.productName,"");
    }
    db.prepare("UPDATE av2_resolved_catalog_entries SET data=json_set(data,'$.name',?) WHERE sku=?").run("Новое название",article);
    db.exec("INSERT INTO av2_catalog_products VALUES('edited')");
    assert.equal((await read()).active[1].productName,"Новое название");
  } finally { db.close(); }
});

test("stock loads registered WB photos outside the cache only for the signed main session", async t => {
  const article = "WB_STOCK";
  const {media} = await fixture(t,{cards:[
    {sku:article,market:"WB",store:"1",importId:"current",photoUrl:source+"?123",wbExport:{id:"1234056"},name:"Фото WB"},
  ],fetchSource:async url=>{
    assert.equal(url,source+"?123");
    return new Response(png,{headers:{"content-type":"image/png"}});
  }});
  const headers = {cookie:"__Host-ritm_session=fixture-only"};
  const req = new Request("https://zzz:8671/api/stocks/history",{headers});
  const {active:[row]} = await (await media.decorate("main",req,Response.json({active:[{article}]}))).json();
  assert.ok(row.photoUrl.startsWith("/api/staff-media/wb/"));
  const url = new URL(row.photoUrl,req.url);
  assert.equal((await media.image("main",new Request(url))).status,401);
  assert.equal((await media.image("main",new Request(url,{headers:{cookie:"__Host-ritm_session=different"}}))).status,404);
  assert.deepEqual(Buffer.from(await (await media.image("main",new Request(url,{headers}))).arrayBuffer()),png);
});
