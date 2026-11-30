import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const hex = /^[a-f0-9]{64}$/;
const catalogOrigin = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const mediaRoute = /^\/api\/staff-media\/(images|media)\/([a-f0-9]{64})\/([a-f0-9]{64})$/;
const localHeader = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const hash = data => createHash("sha256").update(data).digest("hex");
const signedSessions = { main:["__Host-ritm_owner_session","__Host-ritm_session"],printing:["__Host-ritm-print-d1"] };

function photoType(bytes) {
  if (bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP") return "image/webp";
  if (bytes.toString("ascii",4,8) === "ftyp" && /^(avif|avis)$/.test(bytes.toString("ascii",8,12))) return "image/avif";
  return null;
}

function scopeFromName(name) {
  const text = typeof name === "string" ? name : "";
  const market = /(?:^|\s)ozon(?:\s|$)/iu.test(text) ? "OZON" : /(?:^|\s)wb(?:\s|$)/iu.test(text) ? "WB" : "";
  const stores = [...text.matchAll(/(?:магазин\s*([12])(?!\d)|(?<!\d)([12])\s*(?:[-‑–]\s*)?(?:й|ый)?\s*магазин)/giu)];
  const numbers = new Set(stores.map(m => m[1] || m[2]));
  return { market,store:numbers.size === 1 ? [...numbers][0] : "" };
}

function sessionKey(app, req) {
  const entries = (req.headers.get("cookie") || "").split(/;\s*/);
  const allowed = signedSessions[app] || [];
  return entries.filter(e => allowed.some(name => e.startsWith(name + "="))).sort().join(";");
}

export async function staffMedia({ stageRoot, filenames, key, getBucket, fetchWorker }) {
  const proof = JSON.parse(await readFile(path.join(stageRoot,"r2-bulk","r2-verification.json"),"utf8"));
  const records = new Map(), bytesIndex = new Map();
  for (const entry of proof.verified) {
    const match = /^catalog\/(images|media)\/([a-f0-9]{64})$/.exec(entry.key);
    if (!match || !hex.test(entry.sha256)) continue;
    const item = { namespace:match[1], id:match[2], sha:entry.sha256 };
    records.set(item.namespace + "/" + item.id,item);
    bytesIndex.set(item.sha,item);
  }
  const db = new DatabaseSync(filenames.assembly,{readOnly:true});
  let printDb;
  try { printDb = new DatabaseSync(filenames.printing,{readOnly:true}); }
  catch (e) { db.close(); throw e; }
  const indexed = new Map(), gallery = new Map();
  let updated = -Infinity, revision = null;
  const record = (namespace,id) => records.get(namespace + "/" + id);
  function lookupUrl(raw) {
    if (typeof raw !== "string" || !raw || raw.length > 3000) return null;
    let u;
    try { u = new URL(raw,catalogOrigin); } catch { return null; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    if (/^(?:basket-\d+\.wbbasket\.ru|mow-basket-cdn-\d+\.geobasket\.ru)$/.test(u.hostname) &&
        /^\/vol\d+\/part\d+\/\d+\/images\//.test(u.pathname)) return record("images",hash(raw)) || null;
    if (u.origin !== catalogOrigin || u.pathname !== "/api/catalog/media") return null;
    return record("media",u.searchParams.get("sha256")) || null;
  }

  function photos(value) {
    const urls = value?.urls || [];
    return [value?.primary, ...(Array.isArray(urls) ? urls : [])];
  }
  const catalogKey = (market,store,sku) => JSON.stringify([market,store,sku.trim().toUpperCase()]);
  function refresh() {
    if (Date.now() - updated < 5000) return;
    const meta = db.prepare(`SELECT
      (SELECT group_concat(id) FROM av2_catalog_imports WHERE state='active') active,
      (SELECT max(updated_at) FROM av2_catalog_products) edits,
      (SELECT count(*) FROM av2_catalog_media) uploaded`).get();
    const next = JSON.stringify(meta);
    updated = Date.now();
    if (next === revision) return;
    // Uploaded assets are content-addressed and validated again before delivery.
    for (const {sha256} of db.prepare("SELECT sha256 FROM av2_catalog_media").iterate()) {
      if (hex.test(sha256) && !record("media",sha256)) {
        const item = {namespace:"media",id:sha256,sha:sha256};
        records.set("media/" + sha256,item);
        bytesIndex.set(sha256,item);
      }
    }
    indexed.clear(); gallery.clear();
    const photoIds = new Set();
    for (const row of db.prepare(`SELECT p.import_id,p.photo_id,p.data FROM av2_catalog_photos p
      JOIN av2_catalog_imports i ON i.id=p.import_id WHERE i.state='active'`).iterate()) {
      const pid = JSON.stringify([row.import_id,row.photo_id]);
      const candidates = photos(JSON.parse(row.data)).map(lookupUrl);
      if (candidates.some(Boolean)) { gallery.set(pid,candidates); photoIds.add(row.photo_id); }
    }
    for (const row of db.prepare(`SELECT e.market,e.store,e.sku,e.import_id,e.data FROM av2_resolved_catalog_entries e
      JOIN av2_catalog_imports i ON i.id=e.import_id WHERE i.state='active'`).iterate()) {
      if (!row.sku || !row.store || !row.market) continue;
      const data = JSON.parse(row.data);
      const candidate = [data.photoUrl,...photos(data.photo)].map(lookupUrl).find(Boolean) ||
        (photoIds.has(data.photoId) && gallery.get(JSON.stringify([row.import_id,data.photoId]))?.find(Boolean));
      const ck = catalogKey(row.market,String(row.store),row.sku);
      // Multiple distinct cards with the same SKU/store must never suggest another card's image.
      if (indexed.has(ck)) indexed.set(ck,null);
      else indexed.set(ck,candidate || null);
    }
    revision = next;
  }
  const sign = (app, session, item) => createHmac("sha256",key)
    .update(JSON.stringify(["staff-photo-v1",app,session,item.namespace,item.id])).digest("hex");
  async function allowed(app,req) {
    const endpoint = {main:"/api/runtime",assembly:"/api/access",printing:"/api/printing-access"}[app];
    if (!endpoint || !req.headers.get("cookie")) return false;
    const res = await fetchWorker(app,new Request(new URL(endpoint,req.url),{
      headers:{"cookie":req.headers.get("cookie")}}));
    if (!res.ok) { await res.body?.cancel(); return false; }
    const state = await res.json();
    return app === "printing" ? ["box","roll","cutter"].includes(state.department) :
      app === "main" ? state.authorized && ["owner","manager"].includes(state.role) :
      ["collector","owner","manager"].includes(state.role);
  }
  async function serve(item,req) {
    if (!item) return new Response(null,{status:404,headers:localHeader});
    const bucket = await getBucket();
    const obj = await bucket.get("catalog/" + item.namespace + "/" + item.id);
    if (!obj || obj.size < 1 || obj.size > 8 * 1024 * 1024) {
      await obj?.body?.cancel(); return new Response(null,{status:404,headers:localHeader});
    }
    const bytes = Buffer.from(await obj.arrayBuffer());
    const type = photoType(bytes);
    if (!type || hash(bytes) !== item.sha) return new Response(null,{status:404,headers:localHeader});
    return new Response(req.method === "HEAD" ? null : bytes,{headers:{...localHeader,"content-type":type,"content-length":String(bytes.length)}});
  }
  async function image(app,req) {
    const u = new URL(req.url);
    const route = mediaRoute.exec(u.pathname);
    const assemblyMedia = app === "assembly" && ["/api/catalog/photo","/api/catalog/media"].includes(u.pathname);
    if (!route && !assemblyMedia) return null;
    if (!["GET","HEAD"].includes(req.method)) return route ? new Response(null,{status:405}) : null;
    if (!await allowed(app,req)) return new Response(null,{status:401,headers:localHeader});
    refresh();
    if (route) {
      const item = record(route[1],route[2]);
      const session = sessionKey(app,req);
      if (!item || !session || u.search || !timingSafeEqual(Buffer.from(route[3],"hex"),Buffer.from(sign(app,session,item),"hex")))
        return new Response(null,{status:404,headers:localHeader});
      return serve(item,req);
    }
    if (u.pathname === "/api/catalog/media") {
      const digest = u.searchParams.get("sha256");
      const item = bytesIndex.get(digest);
      // The editor may have just uploaded this content-addressed object between
      // index refreshes. The native GET reads the same local bucket directly.
      return !item && hex.test(digest || "") ? null : serve(item,req);
    }
    const source = u.searchParams.get("source");
    if (source) return serve(lookupUrl(source),req);
    const index = Number(u.searchParams.get("index") || 0);
    const list = gallery.get(JSON.stringify([u.searchParams.get("import"),u.searchParams.get("id")]));
    // The native gallery reserves index zero for primary, then indexes the urls array directly.
    return serve(Number.isInteger(index) && index >= 0 && index < 300 && list?.[index === 0 ? 0 : index + 1],req);
  }
  function rewriteable(app,u,method) {
    if (method !== "GET") return false;
    if (app === "main") return /^\/api\/(?:printing|production|production-jobs|warehouse)(?:\/|$)/.test(u.pathname);
    if (app === "printing") return ["/api/printing-workspace","/api/printing-cutter"].includes(u.pathname);
    return app === "assembly" && /^\/api\/(?:state|positions|warehouse|work-history|cartons|shipments)(?:\/|$)/.test(u.pathname);
  }
  async function decorate(app,req,response) {
    const url = new URL(req.url);
    if (!response.ok || !rewriteable(app,url,req.method) || !response.headers.get("content-type")?.includes("application/json")) return response;
    refresh();
    const value = await response.json();
    const session = sessionKey(app,req);
    const identifier = url.searchParams.get("supply");
    const supply = app === "printing" && identifier ? printDb.prepare("SELECT market,name FROM printing_supplies WHERE id=?").get(identifier) : null;
    const initial = scopeFromName(supply?.name);
    if (supply?.market) initial.market = supply.market;
    const assemblySupplies = new Map();
    if (app === "assembly" && Array.isArray(value.supplies))
      for (const s of value.supplies) assemblySupplies.set(s.id,s);
    // Printing's catalog decorator can replace an original row image with an
    // uncached CDN URL. Retain the image attached to that exact native row.
    const supplyIds = new Set();
    if (supply) supplyIds.add(identifier);
    if (app === "main" && Array.isArray(value.supplies))
      for (const row of value.supplies) if (row.printingSupplyId) supplyIds.add(row.printingSupplyId);
    const originals = new Map();
    if (supplyIds.size) {
      const stmt = printDb.prepare(`SELECT supply_id,row_id,json_extract(payload,'$.article') sku,
          json_extract(payload,'$.photo') photo FROM printing_positions
          WHERE supply_id IN (SELECT value FROM json_each(?))`);
      for (const r of stmt.iterate(JSON.stringify([...supplyIds]))) {
        const item = lookupUrl(r.photo);
        if (item && r.sku) originals.set(JSON.stringify([r.supply_id,r.row_id,r.sku]),item);
      }
    }
    function walk(row,ctx) {
      if (!row || typeof row !== "object") return;
      if (Array.isArray(row)) { for (const item of row) walk(item,ctx); return; }
      const base = assemblySupplies.get(row.supplyId);
      const named = scopeFromName(row.sheetName || row.supplyName || base?.title);
      const market = String(row.market || base?.market || named.market || ctx.market || "").toUpperCase();
      const store = String(row.catalogStore || row.shop || row.store || base?.store || named.store || ctx.store || "");
      const sku = row.article || row.sku;
      for (const field of ["photoUrl","photo"]) {
        if (!(field in row) || (row[field] != null && typeof row[field] !== "string")) continue;
        const item = lookupUrl(row[field]) ||
          (typeof sku === "string" && ["WB","OZON"].includes(market) && /^[12]$/.test(store) && indexed.get(catalogKey(market,store,sku))) ||
          originals.get(JSON.stringify([row.printingSupplyId || identifier,row.printingPositionId || row.id,sku])) ||
          (app === "assembly" && gallery.get(JSON.stringify([row.photoCatalogImportId || row.catalogImportId,row.catalog?.photoId || row.photoId]))?.find(Boolean));
        row[field] = !item ? "" : app === "assembly" ? "/api/catalog/media?sha256=" + item.sha :
          session ? "/api/staff-media/" + item.namespace + "/" + item.id + "/" + sign(app,session,item) : "";
        if (app === "assembly" && !item) {
          if (Object.hasOwn(row,"photoId")) row.photoId = null;
          if (row.catalog && typeof row.catalog === "object" && Object.hasOwn(row.catalog,"photoId")) row.catalog.photoId = null;
        }
      }
      for (const child of Object.values(row)) if (child && typeof child === "object") walk(child,{market,store});
    }
    walk(value,initial);
    const headers = new Headers(response.headers);
    for (const name of ["content-length","content-encoding","etag"]) headers.delete(name);
    return Response.json(value,{status:response.status,headers});
  }
  return { image, decorate, close() { printDb.close(); db.close(); } };
}
