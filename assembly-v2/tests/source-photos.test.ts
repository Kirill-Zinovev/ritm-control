import test from "node:test";
import assert from "node:assert/strict";
import {openDatabase} from "../server/local-db";
import {bootstrap, fixture} from "./fixtures";
import {syncSourcePhotos} from "../server/source-photos";
import {catalogApi} from "../server/catalog-api";
import {api} from "../server/api";
import {catalogList} from "../server/catalog-store";
import {catalogPhotoUrl, fetchOfficeCatalogPhoto, productPhotoCandidates, sourcePhotoUrl} from "../src/catalog-client";
import {familyPhotoCandidates, familyPhotoMembers} from "../src/catalog-client";
import {emptyCatalogProduct, type ManagedDetail} from "../shared/catalog-editor";
import type {Snapshot} from "../shared/model";
import type {RitmSupply} from "../shared/ritm";
const image="https://mow-basket-cdn-18.geobasket.ru/vol15564/part1556466/1556466976/images/c516x688/1.webp?1794577342615";

test("catalog thumbnail previews use the confirmed local image and preserve legacy fallbacks elsewhere", () => {
  const photo = { importId: "import-1", id: "gallery-1", sourceUrl: image };
  const local = `/api/catalog/media?sha256=${"a".repeat(64)}`;
  assert.deepEqual(productPhotoCandidates({ ...photo, thumbnailUrl: local }), [local]);
  for (const thumbnailUrl of ["", image, `//elsewhere.invalid${local}`, `${local}&extra=1`]) {
    assert.deepEqual(productPhotoCandidates({ ...photo, thumbnailUrl }), []);
  }
  assert.deepEqual(productPhotoCandidates(photo), [
    image,
    catalogPhotoUrl(photo.importId, photo.id),
    sourcePhotoUrl(image),
    catalogPhotoUrl(photo.importId, photo.id, 1),
  ]);
  assert.deepEqual(productPhotoCandidates({ importId: "import-1", id: null, sourceUrl: local }), [local]);
  assert.deepEqual(productPhotoCandidates({ ...photo, exactSource: true, thumbnailUrl: local }), [sourcePhotoUrl(image), image]);
});

test("unified catalog prefers verified local photos and restricts fallback to the same shop", () => {
  const local = `/api/catalog/media?sha256=${"b".repeat(64)}`;
  const wb = { ...emptyCatalogProduct(), sku:"TEST01.A0001", id:"wb", importId:"active", market:"WB", store:"1", photoId:null, photoUrl:null } as ManagedDetail;
  const ozon = { ...wb, id:"ozon", sku:"TEST01.A0001(OZ)", market:"OZON", photoUrl:image } as ManagedDetail;
  const wrongShop = { ...ozon, id:"other-shop", store:"2" };
  const family = { baseSku:wb.sku, importId:"active", members:[wb,ozon,wrongShop], conflicts:[] };
  const members = familyPhotoMembers(wb,family);
  assert.deepEqual(members.map(card=>card.id),["wb","ozon"]);
  assert.deepEqual(familyPhotoCandidates(members,[local,local,"https://wrong.test/photo"]),[local,sourcePhotoUrl(image),image]);
  assert.deepEqual(familyPhotoMembers(wb,{...family,members:[wrongShop]}),[]);
});

test("office image intake reads only the confirmed source and checks the content before upload", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf7sAAAAASUVORK5CYII=", "base64");
  const calls: string[] = [];
  const successful: typeof fetch = async (input, options) => {
    calls.push(String(input));
    if (input === "/api/access") return Response.json({ officePhotoLinks: true });
    assert.equal(options?.redirect, "error");
    return new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } });
  };
  const file = await fetchOfficeCatalogPhoto(image, successful);
  assert.ok(file);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.deepEqual(calls, ["/api/access", sourcePhotoUrl(image)]);
  const cloud: typeof fetch = async input => {
    assert.equal(input, "/api/access");
    return Response.json({ role: "manager" });
  };
  assert.equal(await fetchOfficeCatalogPhoto(image, cloud), null);
  assert.equal(await fetchOfficeCatalogPhoto("https://example.com/image.png", successful), null);
  const unavailable: typeof fetch = async input => input === "/api/access"
    ? Response.json({ officePhotoLinks: true }) : new Response(null, { status: 404 });
  await assert.rejects(() => fetchOfficeCatalogPhoto(image, unavailable), /Проверьте ссылку или загрузите фото файлом/);
  const mislabeled: typeof fetch = async input => input === "/api/access"
    ? Response.json({ officePhotoLinks: true }) : new Response("Unavailable image", { headers: { "content-type": "image/png" } });
  await assert.rejects(() => fetchOfficeCatalogPhoto(image, mislabeled), /PNG, JPG или WebP/);
});

test("owner-confirmed article image survives source sync, covers catalog aliases and future supplies without changing work",async t=>{
 const db=await openDatabase();t.after(()=>db.sqlite.close());const f=await bootstrap(db),before=await db.snapshot(f.supply.id) as Snapshot;
 const photo="https://mow-basket-cdn-57.geobasket.ru/vol15037/part1503791/1503791815/images/c516x688/1.webp?1794903089517";
 const payload={sku:f.a.sku,url:photo},key=crypto.randomUUID();
 const denied=await api(new Request("https://assembly.test/api/command",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"photo.assign",payload,key})}),db,"collector","collector");
 assert.equal(denied.status,403);
 await f.cmd("photo.assign",payload,key);await f.cmd("photo.assign",payload,key);
 await syncSourcePhotos(db.store,{shipmentId:"RITM-ROLL-1",positions:[{positionId:f.a.externalId,sku:f.a.sku,photoUrl:image}]} as RitmSupply,99);
 const after=await db.snapshot(f.supply.id) as Snapshot;assert.equal(after.positions[0].photoUrl,photo);
 assert.deepEqual(after.works,before.works);assert.deepEqual(after.cartons,before.cartons);assert.equal(after.positions[0].plan,before.positions[0].plan);
 const e={id:JSON.stringify(["OZON","1",f.a.sku+"(OZ)"]),sku:f.a.sku+"(OZ)",aliases:[f.a.sku+"(OZ)",f.a.sku],market:"OZON",store:"1",kind:"",photoId:null};
 db.sqlite.prepare("insert into av2_catalog_imports values(?,?,?,?,?)").run("photo-test","{}","active",new Date().toISOString(),"test");
 db.sqlite.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)").run("photo-test-entry","photo-test",e.id,e.market,e.store,e.sku,e.sku,"",0,JSON.stringify(e));
 db.sqlite.prepare("update av2_meta set active_catalog_id=? where id=1").run("photo-test");
 assert.equal((await catalogList(db.store,new URL("https://assembly.test/api/catalog"))).items[0].photoUrl,photo);
 const future=await f.cmd("supply.import",{...fixture,externalId:"TEST-PHOTO-FUTURE",positions:[{...fixture.positions[0],externalId:"TEST-PHOTO-FUTURE|first"}]});
 assert.equal((await db.snapshot(String(future.supplyId)) as Snapshot).positions[0].photoUrl,photo);
 assert.equal(db.sqlite.prepare("select count(*) n from av2_photo_overrides").get()!.n,1);
 await assert.rejects(f.cmd("photo.assign",{sku:f.a.sku,url:"https://127.0.0.1/private"}),/ссылк/);
 await assert.rejects(f.cmd("photo.assign",{sku:"NONEXISTENT",url:photo}),/не найден/);
});
test("a signed source image is independent of catalog binding and never changes production work or stock",async t=>{
 const db=await openDatabase();t.after(()=>db.sqlite.close());const f=await bootstrap(db);
 const before=await db.snapshot(f.supply.id) as Snapshot,revision=await db.revision();
 const source={shipmentId:"RITM-ROLL-1",positions:[{positionId:f.a.externalId,sku:f.a.sku,photoUrl:image}]} as RitmSupply;
 await syncSourcePhotos(db.store,source,10);
 let after=await db.snapshot(f.supply.id) as Snapshot;
 assert.equal(after.positions[0].photoUrl,image);assert.equal(after.positions[0].catalog,null);
 assert.equal(await db.revision(),revision+1);
 assert.deepEqual(after.works,before.works);assert.deepEqual(after.cartons,before.cartons);
 assert.deepEqual(after.positions.map(p=>p.plan),before.positions.map(p=>p.plan));
 await syncSourcePhotos(db.store,source,11);assert.equal(await db.revision(),revision+1);
 await syncSourcePhotos(db.store,{...source,positions:[{...source.positions[0],photoUrl:image.replace("/1.webp","/2.webp")}]},12);
 assert.equal(await db.revision(),revision+2);
 await syncSourcePhotos(db.store,source,9);assert.equal((await db.snapshot(f.supply.id) as Snapshot).positions[0].photoUrl,image.replace("/1.webp","/2.webp"));
 await syncSourcePhotos(db.store,{...source,positions:[{...source.positions[0],photoUrl:"https://example.com/private"}]},13);
 assert.equal(await db.revision(),revision+2);
 after=await db.snapshot(f.supply.id) as Snapshot;assert.equal(after.positions[0].catalog,null);
});
test("approved source images reuse the existing bounded proxy; arbitrary hosts are rejected before a network request",async t=>{
 const db=await openDatabase();t.after(()=>db.sqlite.close());let fetches=0;
 const remote=(async()=>{fetches++;return new Response(new Uint8Array([1,2,3]),{headers:{"content-type":"image/webp"}});}) as typeof fetch;
 const url="https://assembly.test/api/catalog/photo?source=";
 const ok=await catalogApi(new Request(url+encodeURIComponent(image)),db.store,db,"owner",undefined,remote);
 assert.equal(ok.status,200);assert.equal(fetches,1);
 const no=await catalogApi(new Request(url+encodeURIComponent("https://127.0.0.1/secrets")),db.store,db,"owner",undefined,remote);
 assert.equal(no.status,409);assert.equal(fetches,1);
});
