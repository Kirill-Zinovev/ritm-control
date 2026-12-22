import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const hex = /^[a-f0-9]{64}$/;
const catalogOrigin = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const mediaRoute = /^\/api\/staff-media\/(images|media|wb)\/([a-f0-9]{64})\/([a-f0-9]{64})$/;
const localHeader = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const hash = data => createHash("sha256").update(data).digest("hex");
const maxPhotoBytes = 8 * 1024 * 1024;
const maxSourceBytes = 1_000_000;
const wbImageUrl = /^https:\/\/(?:basket-\d+\.wbbasket\.ru|mow-basket-cdn-\d+\.geobasket\.ru)\/vol\d+\/part\d+\/\d+\/images\/[A-Za-z0-9_-]+\/\d+\.(?:webp|jpg|jpeg|png|avif)(?:\?\d+)?$/;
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

function assemblyPositionId(department, rowId, sku) {
  const parts = /^(\d+)::(ritm-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})-\d+):\d+$/i.exec(rowId);
  if (!parts || !["box","roll"].includes(department) || typeof sku !== "string" || sku.includes("|")) return null;
  const sheet = department === "box" ? "box:" + parts[1] + "|" : "";
  return "RITM-SUPPLY-" + parts[3] + "|" + sheet + "uid:" + parts[2] + "|" + sku;
}

function importedWbPhoto(data) {
  const name = data?.photoUrl, wbId = data?.wbExport?.id;
  if (data?.market !== "WB" || data.retiredIdentity || typeof wbId !== "string" ||
      !/^\d{3,20}$/.test(wbId) || typeof name !== "string" || name.length > 3000 ||
      !wbImageUrl.test(name) || /\/part\d+\/(\d+)\/images\//.exec(name)?.[1] !== wbId) return null;
  return { source:name, id:hash("catalog-wb-photo-v1:" + name) };
}

async function loadWbPhoto(source, fetchSource) {
  const response = await fetchSource(source,{
    redirect:"error", signal:AbortSignal.timeout(5000), headers:{accept:"image/webp,image/jpeg,image/png,image/avif"},
  });
  const type = response.headers.get("content-type")?.split(";")[0];
  if (!response.ok || !/^image\/(?:webp|jpeg|png|avif)$/.test(type || "") ||
      Number(response.headers.get("content-length")) > maxSourceBytes || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxSourceBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks,length);
  return photoType(bytes) === type ? {bytes,type} : null;
}

export async function staffMedia({ stageRoot, filenames, key, getBucket, fetchWorker, fetchSource = fetch }) {
  const proof = JSON.parse(await readFile(path.join(stageRoot,"r2-bulk","r2-verification.json"),"utf8"));
  const records = new Map(), bytesIndex = new Map();
  for (const entry of proof.verified) {
    const match = /^catalog\/(images|media)\/([a-f0-9]{64})$/.exec(entry.key);
    if (!match || !hex.test(entry.sha256)) continue;
    const item = { namespace:match[1], id:match[2], sha:entry.sha256 };
    records.set(item.namespace + "/" + item.id,item);
    bytesIndex.set(item.sha,item);
  }
  const photoCache = path.join(stageRoot,"photo-cache");
  let extra;
  try { extra = JSON.parse(await readFile(path.join(photoCache,"index.json"),"utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (extra) {
    if (extra.format !== 1 || !Array.isArray(extra.images) || extra.images.length > 100_000)
      throw new Error("Некорректный индекс локальных фото товаров.");
    for (const entry of extra.images) {
      if (typeof entry?.id !== "string" || typeof entry.sha256 !== "string" || !hex.test(entry.id) || !hex.test(entry.sha256) ||
          !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > maxPhotoBytes)
        throw new Error("Некорректная запись в индексе локальных фото товаров.");
      const id = "images/" + entry.id;
      const existing = records.get(id);
      if (existing?.fileBytes && (existing.sha !== entry.sha256 || existing.fileBytes !== entry.bytes))
        throw new Error("Один адрес фото привязан к двум разным файлам.");
      if (existing) continue;
      const item = {namespace:"images",id:entry.id,sha:entry.sha256,fileBytes:entry.bytes};
      records.set(id,item);
      if (!bytesIndex.has(item.sha)) bytesIndex.set(item.sha,item);
    }
  }
  const cacheFiles = [...records.values()].filter(item => item.fileBytes);
  const cacheInfo = Object.freeze({urls:cacheFiles.length,files:new Set(cacheFiles.map(item => item.sha)).size});
  const db = new DatabaseSync(filenames.assembly,{readOnly:true});
  let printDb;
  try { printDb = new DatabaseSync(filenames.printing,{readOnly:true}); }
  catch (e) { db.close(); throw e; }
  const indexed = new Map(), gallery = new Map(), importedPhotoUrls = new Map();
  const layoutPrimaryPhotos = new Map(), layoutAliasPhotos = new Map();
  const primaryTitles = new Map(), aliasTitles = new Map();
  // Stock requests keep their production facts. Resolve display fields on every read.
  const stockCards = new Map();
  function stockCard(row) {
    const sku = normalizeSku(row.article).replace(/\s*\(OZ\)$/u, "");
    const store = String(row.catalogStore ?? "").trim();
    if (!sku || !/^[12]?$/.test(store)) return;
    const find = market => stockCards.get(catalogKey(market,store,sku));
    if (row.catalogMarket) return find(String(row.catalogMarket).toUpperCase());
    // Historical stock orders use Ozon by default. Never substitute a different store.
    if (/\(OZ\)$/iu.test(row.article.trim())) return find("OZON");
    const ozon = find("OZON");
    return ozon === undefined ? find("WB") : ozon;
  }
  let updated = -Infinity, revision = null;
  let titleRevision = 0;
  const record = (namespace,id) => records.get(namespace + "/" + id);
  function lookupUrl(raw) {
    if (typeof raw !== "string" || !raw || raw.length > 3000) return null;
    let u;
    try { u = new URL(raw,catalogOrigin); } catch { return null; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    if (wbImageUrl.test(raw))
      return record("images",hash(raw)) || null;
    if (u.origin !== catalogOrigin || u.pathname !== "/api/catalog/media") return null;
    return record("media",u.searchParams.get("sha256")) || null;
  }

  function photos(value) {
    const urls = value?.urls || [];
    return [value?.primary, ...(Array.isArray(urls) ? urls : [])];
  }
  const normalizeSku = sku => sku.trim().normalize("NFC").toUpperCase();
  const catalogKey = (market,store,sku) => JSON.stringify([market,store,normalizeSku(sku)]);
  function catalogPhoto(market, store, article) {
    return catalogValue(indexed,market,store,article);
  }
  function catalogValue(index,market, store, article) {
    const sku = normalizeSku(article);
    if (market !== "OZON") return index.get(catalogKey(market,store,sku));
    const suffixed = sku.endsWith("(OZ)");
    const baseSku = sku.replace(/\s*\(OZ\)$/u, "");
    const taggedSku = baseSku + "(OZ)";
    const exact = index.get(catalogKey(market,store,suffixed ? taggedSku : baseSku));
    return exact === undefined ? index.get(catalogKey(market,store,suffixed ? baseSku : taggedSku)) : exact;
  }
  function indexLayoutPhoto({ sku, skus }, image) {
    if (!image) return;
    for (const article of skus) {
      const index = article === sku ? layoutPrimaryPhotos : layoutAliasPhotos;
      const prior = index.get(article);
      index.set(article, prior === false || prior && prior.sha !== image.sha ? false : image);
    }
  }
  function currentTitle(market,store,article) {
    if (!["OZON","WB"].includes(market) || !/^(?:[12])?$/.test(store) || typeof article !== "string" || !article.trim()) return;
    return catalogValue(primaryTitles,market,store,article) ?? catalogValue(aliasTitles,market,store,article);
  }
  function refresh(checkRevision = false) {
    if (!checkRevision && Date.now() - updated < 5000) return;
    const meta = db.prepare(`SELECT
      (SELECT group_concat(id) FROM av2_catalog_imports WHERE state='active') active,
      (SELECT max(updated_at) FROM av2_catalog_products) edits,
      (SELECT count(*) FROM av2_catalog_media) uploaded,
      (SELECT count(*) FROM av2_photo_overrides) overrides,
      (SELECT max(updated_at) FROM av2_photo_overrides) latestOverride`).get();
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
    stockCards.clear();
    indexed.clear(); gallery.clear(); layoutPrimaryPhotos.clear(); layoutAliasPhotos.clear();
    importedPhotoUrls.clear();
    primaryTitles.clear(); aliasTitles.clear();
    const photoIds = new Set();
    for (const row of db.prepare(`SELECT p.import_id,p.photo_id,p.data FROM av2_catalog_photos p
      JOIN av2_catalog_imports i ON i.id=p.import_id WHERE i.state='active'`).iterate()) {
      const pid = JSON.stringify([row.import_id,row.photo_id]);
      const candidates = photos(JSON.parse(row.data)).map(lookupUrl);
      if (candidates.some(Boolean)) { gallery.set(pid,candidates); photoIds.add(row.photo_id); }
    }
    const manual = new Map();
    for (const row of db.prepare("SELECT sku,url FROM av2_photo_overrides").iterate()) {
      const image = lookupUrl(row.url);
      if (image && row.sku) {
        const alias = normalizeSku(row.sku);
        manual.set(alias,manual.has(alias) ? null : {image,matches:0,card:null});
      }
    }
    for (const row of db.prepare(`SELECT e.market,e.store,e.sku,e.import_id,e.data FROM av2_resolved_catalog_entries e
      JOIN av2_catalog_imports i ON i.id=e.import_id WHERE i.state='active'`).iterate()) {
      if (!row.sku || !["OZON","WB"].includes(row.market)) continue;
      const data = JSON.parse(row.data);
      if (data.retiredIdentity) continue;
      const registeredPhoto = row.market === "WB" && importedWbPhoto(data);
      if (registeredPhoto) importedPhotoUrls.set(registeredPhoto.id, registeredPhoto.source);
      const candidate = [data.photoUrl,...photos(data.photo)].map(lookupUrl).find(Boolean) ||
        (photoIds.has(data.photoId) && gallery.get(JSON.stringify([row.import_id,data.photoId]))?.find(Boolean));
      const aliases = Array.isArray(data.aliases) ? data.aliases : [];
      const skus = new Set([row.sku,...aliases].filter(v => typeof v === "string" && v.trim()).map(normalizeSku));
      // If a supply omits its store, only an unambiguous card in its marketplace can supply a photo.
      const scopes = new Set(["",String(row.store || "")]);
      const card = {market:row.market,scopes,skus,sku:normalizeSku(row.sku),candidate};
      const title = typeof data.name === "string" ? data.name.trim() : "";
      // Match Assembly's effectiveCatalogData: a direct SKU override wins over
      // alias overrides, even when WB and Ozon share a base article.
      let overridePhoto;
      if (data.photoUrl == null) {
        const direct = manual.get(card.sku);
        const alternatives = new Set([...skus].map(sku => manual.get(sku)?.image).filter(Boolean));
        overridePhoto = direct?.image || (alternatives.size === 1 && alternatives.values().next().value);
      }
      const stock = { title, photo: overridePhoto || candidate ||
        (registeredPhoto && {namespace:"wb",id:registeredPhoto.id}) };
      const base = value => value.replace(/\s*\(OZ\)$/u, "");
      for (const alias of new Set([...skus].map(base))) for (const store of scopes) {
        const ck = catalogKey(row.market,store,alias);
        const primary = alias === base(card.sku);
        const old = stockCards.get(ck);
        if (!old || (primary && !old.primary)) stockCards.set(ck,{primary,stock});
        else if (old.primary === primary) old.stock = null;
      }
      indexLayoutPhoto(card,candidate);
      for (const sku of skus) {
        const override = manual.get(sku);
        // Legacy manual photo corrections have no marketplace or store. An explicit
        // card or alias across the entire directory must identify exactly one card.
        if (override) { override.matches++; override.card=card; }
      }
      for (const sku of skus) for (const store of scopes) {
        const ck = catalogKey(row.market,store,sku);
        indexed.set(ck,indexed.has(ck) ? false : candidate || null);
        const titles = sku === card.sku ? primaryTitles : aliasTitles;
        titles.set(ck,titles.has(ck) ? "" : title);
      }
    }
    for (const correction of manual.values()) {
      if (correction?.matches !== 1) continue;
      const {card,image} = correction;
      if (!card.candidate) indexLayoutPhoto(card,image);
      for (const alias of card.skus) for (const store of card.scopes) {
        const ck = catalogKey(card.market,store,alias);
        // Null is one matching card without a photo; false is an ambiguous key.
        if (indexed.get(ck) === null) indexed.set(ck,image);
      }
    }
    revision = next;
    titleRevision++;
  }
  function catalogTitleRevision() {
    try { refresh(); } catch { /* The last loaded Printing workspace remains usable. */ }
    return titleRevision;
  }
  const sign = (app, session, item) => createHmac("sha256",key)
    .update(JSON.stringify(["staff-photo-v1",app,session,item.namespace,item.id])).digest("hex");
  const signedPhotoUrl = (app, session, item) =>
    "/api/staff-media/" + item.namespace + "/" + item.id + "/" + sign(app,session,item);
  async function imageRole(app,req) {
    const endpoint = {main:"/api/runtime",assembly:"/api/access",printing:"/api/printing-access"}[app];
    if (!endpoint || !req.headers.get("cookie")) return null;
    const res = await fetchWorker(app,new Request(new URL(endpoint,req.url),{
      headers:{"cookie":req.headers.get("cookie")}}));
    if (!res.ok) { await res.body?.cancel(); return null; }
    const state = await res.json();
    if (app === "printing") return ["box","roll","cutter"].includes(state.department) ? state.department : null;
    if (app === "main") return state.authorized && ["owner","manager"].includes(state.role) ? state.role : null;
    return ["collector","owner","manager"].includes(state.role) ? state.role : null;
  }
  async function serve(item,req) {
    if (!item) return new Response(null,{status:404,headers:localHeader});
    let bytes;
    if (item.fileBytes) {
      let file;
      try {
        file = await open(path.join(photoCache,"files",item.sha),"r");
        const info = await file.stat();
        if (info.isFile() && info.size === item.fileBytes) bytes = await file.readFile();
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      finally { await file?.close(); }
    } else {
      const bucket = await getBucket();
      const obj = await bucket.get("catalog/" + item.namespace + "/" + item.id);
      if (obj && obj.size > 0 && obj.size <= maxPhotoBytes) bytes = Buffer.from(await obj.arrayBuffer());
      else await obj?.body?.cancel();
    }
    if (!bytes) return new Response(null,{status:404,headers:localHeader});
    const type = photoType(bytes);
    if (!type || hash(bytes) !== item.sha) return new Response(null,{status:404,headers:localHeader});
    return new Response(req.method === "HEAD" ? null : bytes,{headers:{...localHeader,"content-type":type,"content-length":String(bytes.length)}});
  }
  let activeDownloads = 0;
  const photoMemory = new Map(), pendingPhotos = new Map(), waitingDownloads = [];
  let activeImportedDownloads = 0;
  async function useImportedDownloadSlot() {
    if (activeImportedDownloads < 4) {
      activeImportedDownloads++;
      return true;
    }
    if (waitingDownloads.length >= 48) return false;
    await new Promise(resolve => waitingDownloads.push(resolve));
    return true;
  }
  async function downloadRegisteredPhoto(source) {
    if (!await useImportedDownloadSlot()) return {status:429};
    try {
      const photo = await loadWbPhoto(source,fetchSource).catch(() => null);
      return photo ? {status:200,photo} : {status:502};
    } finally {
      const next = waitingDownloads.shift();
      if (next) next();
      else activeImportedDownloads--;
    }
  }
  async function serveRegisteredPhoto(id,source,req) {
    let entry = photoMemory.get(id);
    photoMemory.delete(id);
    if (!entry || entry.until <= Date.now()) {
      if (!pendingPhotos.has(id)) pendingPhotos.set(id,downloadRegisteredPhoto(source));
      const download = pendingPhotos.get(id);
      const result = await download;
      if (pendingPhotos.get(id) === download) pendingPhotos.delete(id);
      entry = { ...result, until:Date.now() + (result.photo ? 600_000 : 60_000) };
    }
    if (entry.status !== 429) {
      photoMemory.set(id,entry);
      // loadWbPhoto caps each response to one megabyte.
      if (photoMemory.size > 64) photoMemory.delete(photoMemory.keys().next().value);
    }
    if (!entry.photo) return new Response(null,{status:entry.status,headers:localHeader});
    const {bytes,type} = entry.photo;
    return new Response(req.method === "HEAD" ? null : bytes,{headers:{...localHeader,
      "content-type":type,"content-length":String(bytes.length)}});
  }
  async function image(app,req) {
    const u = new URL(req.url);
    const route = mediaRoute.exec(u.pathname);
    const assemblyMedia = app === "assembly" && ["/api/catalog/photo","/api/catalog/media"].includes(u.pathname);
    if (!route && !assemblyMedia) return null;
    if (!["GET","HEAD"].includes(req.method)) return route ? new Response(null,{status:405}) : null;
    const role = await imageRole(app,req);
    if (!role) return new Response(null,{status:401,headers:localHeader});
    refresh();
    if (route) {
      const source = app === "main" && route[1] === "wb" && importedPhotoUrls.get(route[2]);
      const item = source ? {namespace:"wb",id:route[2]} : record(route[1],route[2]);
      const session = sessionKey(app,req);
      if (!item || !session || u.search || !timingSafeEqual(Buffer.from(route[3],"hex"),Buffer.from(sign(app,session,item),"hex")))
        return new Response(null,{status:404,headers:localHeader});
      return source ? serveRegisteredPhoto(item.id,source,req) : serve(item,req);
    }
    if (u.pathname === "/api/catalog/media") {
      const digest = u.searchParams.get("sha256");
      const item = bytesIndex.get(digest);
      const source = !item && importedPhotoUrls.get(digest);
      if (source) return serveRegisteredPhoto(digest,source,req);
      // The editor may have just uploaded this content-addressed object between
      // index refreshes. The native GET reads the same local bucket directly.
      return !item && hex.test(digest || "") ? null : serve(item,req);
    }
    const source = u.searchParams.get("source");
    if (source) {
      const cached = lookupUrl(source);
      if (cached) return serve(cached,req);
      if (req.method !== "GET" || !["owner","manager"].includes(role) || source.length > 3000 || !wbImageUrl.test(source))
        return new Response(null,{status:404,headers:localHeader});
      if (activeDownloads >= 4) return new Response(null,{status:429,headers:localHeader});
      activeDownloads++;
      try {
        const downloaded = await loadWbPhoto(source,fetchSource);
        if (downloaded) return new Response(downloaded.bytes,{headers:{...localHeader,"content-type":downloaded.type,
          "content-length":String(downloaded.bytes.length)}});
        return new Response(null,{status:502,headers:localHeader});
      } catch {
        return new Response(null,{status:502,headers:localHeader});
      } finally { activeDownloads--; }
    }
    const index = Number(u.searchParams.get("index") || 0);
    const list = gallery.get(JSON.stringify([u.searchParams.get("import"),u.searchParams.get("id")]));
    // The native gallery reserves index zero for primary, then indexes the urls array directly.
    return serve(Number.isInteger(index) && index >= 0 && index < 300 && list?.[index === 0 ? 0 : index + 1],req);
  }
  function rewriteable(app,u,method) {
    if (method === "POST") return app === "main" && u.pathname === "/api/stocks/preview";
    if (method !== "GET") return false;
    if (app === "main") return /^\/api\/(?:printing|production|production-jobs|warehouse)(?:\/|$)/.test(u.pathname);
    if (app === "printing") return ["/api/printing-workspace","/api/printing-cutter"].includes(u.pathname);
    return app === "assembly" && /^\/api\/(?:state|positions|warehouse|work-history|cartons|shipments)(?:\/|$)/.test(u.pathname);
  }
  function indexedCatalogPhoto(article) {
    if (typeof article !== "string" || !article.trim() || article.length > 140) return null;
    refresh();
    const sku = normalizeSku(article);
    return layoutPrimaryPhotos.get(sku) ?? layoutAliasPhotos.get(sku);
  }
  async function layoutPhoto(req, article, printingRequest, designer) {
    if (typeof article !== "string" || !article.trim() || article.length > 140)
      return new Response(null, { status: 404, headers: localHeader });
    const mainRole = designer || await imageRole("main", req);
    if (!mainRole && (!printingRequest || !await imageRole("printing", printingRequest)))
      return new Response(null, { status: 404, headers: localHeader });
    return serve(indexedCatalogPhoto(article), req);
  }
  function catalogThumbnail(entry) {
    if (!entry || typeof entry.sku !== "string" || typeof entry.importId !== "string") return;
    if (typeof entry.photoUrl === "string" && /^\/api\/catalog\/media\?sha256=[a-f0-9]{64}$/.test(entry.photoUrl)) {
      entry.thumbnailUrl = entry.photoUrl;
      return;
    }
    const item = [entry.photoUrl,...photos(entry.photo)].map(lookupUrl).find(Boolean) ||
      gallery.get(JSON.stringify([entry.importId,entry.photoId]))?.find(Boolean);
    const registered = !item && importedWbPhoto(entry);
    const id = item?.sha || (registered && importedPhotoUrls.has(registered.id) ? registered.id : null);
    // Keep the source value for the product editor, which saves it back.
    entry.thumbnailUrl = id ? "/api/catalog/media?sha256=" + id : "";
  }
  async function decorate(app,req,response) {
    const url = new URL(req.url);
    if (app === "assembly" && req.method === "GET" && url.pathname === "/api/access" && response.ok) {
      const info = await response.json();
      const headers = new Headers(response.headers);
      for (const name of ["content-length","content-encoding","etag"]) headers.delete(name);
      return Response.json({ ...info, officePhotoLinks:true },{ status:response.status,headers });
    }
    const isCatalog = app === "assembly" && req.method === "GET" && ["/api/catalog","/api/catalog/entry"].includes(url.pathname);
    const isStockHistory = app === "main" && req.method === "GET" && url.pathname === "/api/stocks/history";
    if (!response.ok || !(isCatalog || isStockHistory || rewriteable(app,url,req.method)) ||
        !response.headers.get("content-type")?.includes("application/json")) return response;
    try { refresh(isStockHistory); }
    catch (error) {
      if (isStockHistory) return response;
      throw error;
    }
    const value = await response.json();
    const headers = new Headers(response.headers);
    for (const name of ["content-length","content-encoding","etag"]) headers.delete(name);
    if (isCatalog) {
      if (Array.isArray(value?.items)) value.items.forEach(catalogThumbnail);
      else catalogThumbnail(value?.entry ?? value);
      return Response.json(value,{status:response.status,headers});
    }
    const session = sessionKey(app,req);
    if (isStockHistory) {
      for (const field of ["active","ready","checking","completed","entries"]) {
        if (!Array.isArray(value?.[field])) continue;
        for (const row of value[field]) {
          if (typeof row?.article !== "string") continue;
          const product = stockCard(row)?.stock;
          const item = product?.photo;
          row.productName = product?.title || "";
          row.photoUrl = item && session ? signedPhotoUrl(app,session,item) : "";
        }
      }
      return Response.json(value,{status:response.status,headers});
    }
    const printingRows = app === "printing" && url.pathname === "/api/printing-workspace" && Array.isArray(value?.rows) ? value.rows : [];
    for (const row of printingRows) delete row.url;
    const identifier = url.searchParams.get("supply");
    const supply = app === "printing" && identifier
      ? printDb.prepare("SELECT market,name,kind,department FROM printing_supplies WHERE id=?").get(identifier) : null;
    const initial = scopeFromName(supply?.name);
    if (supply?.market) initial.market = supply.market;
    if (supply && ["OZON","WB"].includes(supply.market)) {
      for (const row of printingRows) {
        const store = String(row.catalogStore || row.shop || row.store || initial.store);
        if (typeof row.article !== "string" || !row.article.trim() || !/^(?:[12])?$/.test(store)) continue;
        const title = currentTitle(supply.kind === "stock" && row.catalogMarket === "WB" ? "WB" : supply.market,store,row.article);
        if (title) row.name = title;
      }
    }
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
      const stmt = printDb.prepare(`SELECT p.supply_id,p.row_id,s.department,json_extract(p.payload,'$.article') sku,
          json_extract(p.payload,'$.photo') photo FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
          WHERE p.supply_id IN (SELECT value FROM json_each(?))`);
      const sourcePositions = new Map();
      for (const r of stmt.iterate(JSON.stringify([...supplyIds]))) {
        if (!r.sku) continue;
        const key = JSON.stringify([r.supply_id,r.row_id,r.sku]);
        const item = lookupUrl(r.photo);
        if (item) originals.set(key,item);
        else {
          const external = assemblyPositionId(r.department,r.row_id,r.sku);
          if (external) sourcePositions.set(external,key);
        }
      }
      if (sourcePositions.size) {
        const source = db.prepare(`SELECT position_id,sku,url FROM av2_source_photos
          WHERE position_id IN (SELECT value FROM json_each(?))`);
        for (const r of source.iterate(JSON.stringify([...sourcePositions.keys()]))) {
          const item = lookupUrl(r.url);
          if (item && r.position_id.endsWith("|" + r.sku)) originals.set(sourcePositions.get(r.position_id),item);
        }
      }
    }
    function walk(row,ctx) {
      if (!row || typeof row !== "object") return;
      if (Array.isArray(row)) { for (const item of row) walk(item,ctx); return; }
      const base = assemblySupplies.get(row.supplyId);
      const named = scopeFromName(row.sheetName || row.supplyName || base?.title);
      const stockWb = app === "printing" && (supply?.kind === "stock" || row.kind === "stock") && row.catalogMarket === "WB";
      const market = stockWb ? "WB" : String(row.market || base?.market || named.market || ctx.market || "").toUpperCase();
      const store = String(row.catalogStore || row.shop || row.store || base?.store || named.store || ctx.store || "");
      const sku = row.article || row.sku;
      if (app === "main" || (app === "printing" && url.pathname === "/api/printing-cutter")) {
        const title = currentTitle(market,store,sku);
        if (title && typeof row.productName === "string") row.productName = title;
        if (title && typeof row.name === "string" && row.article) row.name = title;
      }
      for (const field of ["photoUrl","photo"]) {
        if (!(field in row) || (row[field] != null && typeof row[field] !== "string")) continue;
        const item = (typeof sku === "string" && ["WB","OZON"].includes(market) && /^(?:[12])?$/.test(store) && catalogPhoto(market,store,sku)) ||
          originals.get(JSON.stringify([row.printingSupplyId || identifier,row.printingPositionId || row.id,sku])) ||
          lookupUrl(row[field]) ||
          (app === "assembly" && gallery.get(JSON.stringify([row.photoCatalogImportId || row.catalogImportId,row.catalog?.photoId || row.photoId]))?.find(Boolean));
        row[field] = !item ? "" : app === "assembly" ? "/api/catalog/media?sha256=" + item.sha :
          session ? signedPhotoUrl(app,session,item) : "";
        if (app === "assembly" && !item) {
          if (Object.hasOwn(row,"photoId")) row.photoId = null;
          if (row.catalog && typeof row.catalog === "object" && Object.hasOwn(row.catalog,"photoId")) row.catalog.photoId = null;
        }
      }
      for (const child of Object.values(row)) if (child && typeof child === "object") walk(child,{market,store});
    }
    walk(value,initial);
    return Response.json(value,{status:response.status,headers});
  }
  return { image, decorate, catalogTitleRevision, invalidateCatalog() { updated = -Infinity; revision = null; }, layoutPhoto, hasCatalogPhoto: article => Boolean(indexedCatalogPhoto(article)),
    cacheInfo, close() { printDb.close(); db.close(); } };
}
