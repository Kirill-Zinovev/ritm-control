import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { staffMedia } from "../runtime/staff-media.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCKQAAAAASUVORK5CYII=","base64");
const source = "https://basket-27.wbbasket.ru/vol123/part12340/1234056/images/big/1.webp";
const other = "https://basket-27.wbbasket.ru/vol125/part12500/1250056/images/big/1.webp";
const cookie = "__Host-ritm-print-d1=fixture-only";
const origin = "https://zzz:8673";
const rowId = "123::ritm-01234567-89ab-cdef-abcd-0123456789ab-42:15";

async function fixture(t,{cache=true}={}) {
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
    p.exec(`CREATE TABLE printing_supplies(id TEXT,name TEXT,market TEXT,department TEXT);
      INSERT INTO printing_supplies VALUES('spb','OZON СПБ 2-й магазин','OZON','box');
      CREATE TABLE printing_positions(supply_id TEXT,row_id TEXT,payload TEXT);`);
    const card = (market,store,sku,aliases,photoUrl) => a.prepare("INSERT INTO av2_resolved_catalog_entries VALUES(?,?,?,'current',?)")
      .run(market,store,sku,JSON.stringify({aliases,photoUrl}));
    card("OZON","2","MATCH(OZ)",["MATCH"],source);
    card("OZON","1","MATCH(OZ)",["MATCH"],other);
    card("WB","2","WB_ONLY",[],other);
    card("OZON","1","OTHER_STORE",[],other);
    card("OZON","2","CORRECTED(OZ)",["CORRECTED"],"");
    card("OZON","2","SHARED",[],"");
    card("WB","1","SHARED",[],"");
    for (const sku of ["CORRECTED","SHARED"]) a.prepare("INSERT INTO av2_photo_overrides VALUES(?,?,?)").run(sku,source,"today");
    p.prepare("INSERT INTO printing_positions VALUES('spb',?,?)").run(rowId,JSON.stringify({article:"NATIVE",photo:""}));
    const external = "RITM-SUPPLY-01234567-89ab-cdef-abcd-0123456789ab|box:123|uid:ritm-01234567-89ab-cdef-abcd-0123456789ab-42|NATIVE";
    a.prepare("INSERT INTO av2_source_photos VALUES(?,?,?)").run(external,"NATIVE",source);
  } finally { a.close(); p.close(); }
  media = await staffMedia({stageRoot:root,filenames,key:Buffer.alloc(32,3),
    getBucket:async()=>({get:async key=>key==="catalog/images/"+hash(other) ? {size:png.length,arrayBuffer:async()=>png} : null}),
    fetchWorker:async(app)=>Response.json(app === "main" ?
      {authorized:true,role:"manager"} : {department:"box"})});
  async function rows(articles,supply="spb") {
    const request = new Request(origin+"/api/printing-workspace?supply="+supply,{headers:{cookie}});
    const rows = articles.map(article=>({article,id:rowId,photo:""}));
    return (await (await media.decorate("printing",request,Response.json({rows}))).json()).rows;
  }
  const image = (url,identity=cookie,method="GET") => media.image("printing",new Request(new URL(url,origin),{method,headers:{cookie:identity}}));
  return {media,rows,image,cachedFile};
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

test("stock preview returns only session-bound local photos for available catalog images",async t => {
  const {media} = await fixture(t);
  const url = "https://zzz:8671/api/stocks/preview";
  const mainCookie = "__Host-ritm_session=fixture-only";
  const payload = {preview:{fingerprint:"unchanged",changes:[
    {article:"MATCH",photoUrl:source},
    {article:"MISSING",photoUrl:"https://images.example.test/missing.png"},
  ]}};
  const preview = new Request(url,{method:"POST",headers:{cookie:mainCookie}});
  const response = await media.decorate("main",preview,Response.json(payload));
  const value = await response.json();
  const [cached,missing] = value.preview.changes;
  assert.equal(value.preview.fingerprint,"unchanged");
  assert.match(cached.photoUrl,new RegExp("^/api/staff-media/images/" + hash(source) + "/[a-f0-9]{64}$"));
  assert.equal(missing.photoUrl,"");
  const image = await media.image("main",new Request(new URL(cached.photoUrl,url),{headers:{cookie:mainCookie}}));
  assert.equal(image.status,200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),png);
  const error = Response.json({message:"Check the draft"},{status:409});
  assert.equal(await media.decorate("main",preview,error),error);
  const save = new Request("https://zzz:8671/api/stocks",{method:"POST",headers:{cookie:mainCookie}});
  const saved = Response.json(payload);
  assert.equal(await media.decorate("main",save,saved),saved);
});
