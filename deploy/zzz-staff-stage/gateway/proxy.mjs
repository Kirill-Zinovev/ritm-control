import { invalidate, observe, subscribe } from "./signals.mjs";
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const cookieNames = {
  main: ["__Host-ritm_session", "__Host-ritm_owner_session"],
  assembly: ["__Host-av2-workplace", "__Host-av2-manager", "__Host-av2-manager-link"],
  printing: ["__Host-ritm-print-d1"],
  layouts: ["__Host-ritm_layout_designer"],
};
const requestHeaders = ["accept", "content-type", "origin", "range", "if-none-match", "if-modified-since", "sec-fetch-site"];
const responseHeaders = ["content-type", "content-disposition", "content-range", "accept-ranges", "last-modified", "retry-after"];
const printApis = new Set(["/api/printing-access", "/api/printing-workspace", "/api/printing-write", "/api/printing-cutter", "/api/printing-cutter/work", "/api/printing-fbs-fbo", "/api/printing-layouts"]);
const layoutAuthViews = new Set(["employee-session", "employee-sign-in", "employee-sign-out"]);
const internalMain = /^\/api\/(?:assembly-v2|cloud|bridge|agent|machine-layout-photos)(?:\/|$)|^\/api\/(?:printing-workspace-(?:feed|write)|layout-workflow-internal)$/;
const internalAssembly = /^\/api\/(?:ritm|backup|legacy|assembly-v2)(?:\/|$)|^\/api\/access\/link(?:\/|$)/;
const policy = "default-src 'self'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; frame-src 'self' blob:; base-uri 'self'; form-action 'self'";
const drainTimeoutMs = 30_000;

export function versionedClientAssets(release, clientFolder = "client") {
  const prefix = clientFolder + "/";
  const assets = new Map();
  for (const { path, sha256 } of release?.files ?? []) {
    if (!path.startsWith(prefix) || !/^[a-f0-9]{64}$/u.test(sha256)) continue;
    const url = "/" + path.slice(prefix.length);
    if (/^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/u.test(url)) assets.set(url, sha256);
  }
  return assets;
}

function supportsGzip(value) {
  const codings = new Map(value.toLowerCase().split(",").map(entry => {
    const [encoding, options] = entry.trim().split(";");
    const quality = !options ? 1 : Number(/^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/u.exec(options)?.[1] ?? 0);
    return [encoding.trim(), quality];
  }));
  return (codings.get("gzip") ?? codings.get("*") ?? 0) > 0;
}

function hasTag(value, tag) {
  return value.split(",").some(entry => entry.trim() === "*" || entry.trim().replace(/^W\//u, "") === tag);
}

function externalCookie(app, native) {
  return "__Host-zzz-stage-" + app + "-" + native.slice("__Host-".length);
}

function requestCookies(app, input = "") {
  const parts = input.split(/;\s*/);
  const allowed = [];
  for (const native of cookieNames[app]) {
    const prefix = externalCookie(app, native) + "=";
    const matches = parts.filter(part => part.startsWith(prefix));
    if (matches.length === 1) allowed.push(native + "=" + matches[0].slice(prefix.length));
  }
  return allowed.join("; ");
}

function responseCookies(app, headers) {
  const output = [];
  for (const line of headers.getSetCookie()) {
    const index = line.indexOf("=");
    const name = line.slice(0, index);
    if (cookieNames[app].includes(name) && !/;\s*domain=/i.test(line)) {
      output.push(externalCookie(app, name) + line.slice(index));
    }
  }
  return output;
}

async function readBody(req, limit) {
  let bytes = 0;
  const parts = [];
  if (Number(req.headers["content-length"]) > limit) throw new RangeError("body");
  for await (const part of req.iterator({destroyOnReturn: false})) {
    bytes += part.length;
    if (bytes > limit) throw new RangeError("body");
    parts.push(part);
  }
  return Buffer.concat(parts, bytes);
}

function error(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {"content-type":"application/json; charset=utf-8", "cache-control":"no-store"});
  res.end(JSON.stringify({ok:false, message}));
}

async function drainBody(body) {
  if (!body) return;
  await pipeline(Readable.fromWeb(body), new Writable({
    write(_chunk, _encoding, done) { done(); },
  }), { signal: AbortSignal.timeout(drainTimeoutMs) });
}

async function relayBody(body, res, gzip) {
  const relay = new PassThrough();
  const controller = new AbortController();
  let drainTimer;
  const onClose = () => {
    if (drainTimer) return;
    // Closing the browser must not close the separate loopback connection
    // while Workerd is still sending the response.
    relay.unpipe(res);
    relay.resume();
    drainTimer = setTimeout(() => controller.abort(), drainTimeoutMs);
    drainTimer.unref();
  };
  res.once("close", onClose);
  res.once("error", onClose);
  if (res.destroyed) onClose();
  else relay.pipe(res);
  try {
    const source = Readable.fromWeb(body);
    const options = { signal: controller.signal };
    if (gzip) await pipeline(source, createGzip(), relay, options);
    else await pipeline(source, relay, options);
  } finally {
    res.off("close", onClose);
    res.off("error", onClose);
    clearTimeout(drainTimer);
  }
}

const frontendPagePaths = {
  main: new Set(["/", "/index.html", "/returns", "/returns/"]),
  assembly: new Set(["/", "/index.html"]),
  printing: new Set(["/", "/index.html", "/box", "/roll", "/cutter", "/layouts", "/box/", "/roll/", "/cutter/", "/layouts/"]),
};
const frontendAssetPath = /^assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css|png|jpg|jpeg|webp|svg|woff2)$/u;
const frontendContentTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".woff2": "font/woff2",
};
const frontendDigestPattern = /^[a-f0-9]{64}$/u;
const frontendBundleLimit = 48 * 1024 * 1024;
const frontendRetainedLimit = 32;
const frontendRetainedBytes = 96 * 1024 * 1024;
const frontendDigest = bytes => createHash("sha256").update(bytes).digest("hex");
const isFrontendFile = file => file === "index.html" || frontendAssetPath.test(file);
const safeFrontendFile = file => typeof file === "string" && isFrontendFile(file);

async function readFrontendBundle(file) {
  const descriptor = await lstat(file);
  if (!descriptor.isFile() || descriptor.size < 1 || descriptor.size > frontendBundleLimit)
    throw new Error("Invalid staff frontend file size.");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== descriptor.size) throw new Error("Staff frontend changed while reading.");
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Incomplete staff frontend.");
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

function frontendSnapshot(files, version, sequence, earlier = new Map()) {
  const assets = new Map();
  for (const { path: file, sha256, body } of files) {
    if (!safeFrontendFile(file) || !frontendDigestPattern.test(sha256) || frontendDigest(body) !== sha256 ||
        assets.has("/" + file)) throw new Error("Invalid staff client entry.");
    assets.set("/" + file, { sha256, body, type: frontendContentTypes[path.extname(file)] });
  }
  const html = assets.get("/index.html")?.body.toString("utf8") ?? "";
  const entry = html.match(/<script\s[^>]*src="(\/assets\/[^"]+\.js)"/u)?.[1];
  const available = url => assets.has(url) || earlier.has(url);
  if (!entry || !available(entry) || [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)]
    .some(match => !available(match[1]))) throw new Error("Staff frontend entry references missing assets.");
  return { version, sequence, assets };
}

function signedFrontendData(bytes, publicKey, app, baseVersion) {
  const envelope = JSON.parse(bytes.toString("utf8"));
  if (typeof envelope.payload !== "string" || typeof envelope.signature !== "string" ||
      !verifySignature(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, "base64")))
    throw new Error("Invalid staff frontend signature.");
  const data = JSON.parse(envelope.payload);
  if (data.format !== 1 || data.app !== app || data.baseVersion !== baseVersion || !Number.isSafeInteger(data.sequence) ||
      data.sequence < 1 || !Array.isArray(data.files) || !data.files.length || data.files.length > 200)
    throw new Error("Incompatible staff frontend.");
  return data;
}

function frontendFromSignedData(data, version, earlier) {
  return frontendSnapshot(data.files.map(({ path, sha256, content }) => ({
    path, sha256, body: Buffer.from(content, "base64"),
  })), version, data.sequence, earlier);
}

export async function createStaffFrontend({ app, release, clientRoot, publicKeyDer, publicationFile, cacheRoot,
  refreshMs = 2000, onInvalid = () => {} }) {
  if (!Object.hasOwn(frontendPagePaths, app)) throw new Error("Invalid frontend application.");
  const baseVersion = release.sha256;
  if (!frontendDigestPattern.test(baseVersion)) throw new Error("Staff frontend requires the installed application version.");
  const publicKey = createPublicKey({ key: Buffer.from(publicKeyDer, "base64"), format: "der", type: "spki" });
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Invalid staff frontend public key.");
  const prefix = app === "printing" ? "printing-app/client/" : "client/";
  const initialFiles = release.files.filter(item => item.path.startsWith(prefix) && isFrontendFile(item.path.slice(prefix.length)));
  const initial = frontendSnapshot(await Promise.all(initialFiles.map(async item => {
    const file = item.path.slice(prefix.length);
    return { path: file, sha256: item.sha256, body: await readFile(path.join(clientRoot, file)) };
  })), baseVersion, 0);
  const retained = new Map();
  let active;
  let retainedBytes = 0;
  let accepted = 0;
  let refreshing;
  let lastFileStamp;
  let stopped = false;

  function checkCandidate(candidate) {
    if (candidate.sequence <= active.sequence || accepted >= frontendRetainedLimit)
      throw new Error("Staff frontend is out of sequence or retention is full.");
    let incoming = 0;
    for (const [url, file] of candidate.assets) {
      if (url === "/index.html") continue;
      const previous = retained.get(url);
      if (previous && previous.sha256 !== file.sha256)
        throw new Error("Staff asset URL has already been used with different bytes.");
      if (!previous) incoming += file.body.length;
    }
    if (retainedBytes + incoming > frontendRetainedBytes) throw new Error("Staff frontend asset retention is full.");
  }

  function activate(snapshot) {
    for (const [url, file] of snapshot.assets) {
      if (url !== "/index.html" && !retained.has(url)) {
        retained.set(url, file);
        retainedBytes += file.body.length;
      }
    }
    active = snapshot;
  }
  activate(initial);

  await mkdir(cacheRoot, { recursive: true });
  const snapshots = [];
  for (const leaf of await readdir(cacheRoot)) {
    if (!/^[a-f0-9]{64}\.json$/u.test(leaf)) continue;
    try {
      const bytes = await readFrontendBundle(path.join(cacheRoot, leaf));
      const data = signedFrontendData(bytes, publicKey, app, baseVersion);
      const version = frontendDigest(bytes);
      if (leaf !== version + ".json") throw new Error("Invalid cached staff release digest.");
      snapshots.push({ data, version });
    } catch { onInvalid(); }
  }
  for (const { data, version } of snapshots.sort((a, b) => a.data.sequence - b.data.sequence)) {
    try {
      const snapshot = frontendFromSignedData(data, version, retained);
      checkCandidate(snapshot);
      activate(snapshot);
      accepted++;
    } catch { onInvalid(); }
  }

  async function poll() {
    if (!publicationFile) return;
    let descriptor;
    try { descriptor = await lstat(publicationFile); }
    catch (error) {
      if (error.code !== "ENOENT") onInvalid();
      return;
    }
    const stamp = [descriptor.ino, descriptor.size, descriptor.mtimeMs, descriptor.ctimeMs].join(":");
    if (stamp === lastFileStamp) return;
    try {
      const bytes = await readFrontendBundle(publicationFile);
      const version = frontendDigest(bytes);
      if (version === active.version) {
        lastFileStamp = stamp;
        return;
      }
      const data = signedFrontendData(bytes, publicKey, app, baseVersion);
      const candidate = frontendFromSignedData(data, version, retained);
      checkCandidate(candidate);
      const temporary = path.join(cacheRoot, "." + randomUUID() + ".tmp");
      try {
        await writeFile(temporary, bytes, { flag: "wx" });
        await rename(temporary, path.join(cacheRoot, candidate.version + ".json"));
      } finally { await unlink(temporary).catch(() => {}); }
      activate(candidate);
      accepted++;
      lastFileStamp = stamp;
    } catch (error) {
      if (error.code !== "EBUSY" && error.code !== "EPERM" && error.code !== "ENOENT") lastFileStamp = stamp;
      onInvalid();
    }
  }

  function refresh() {
    if (stopped) return;
    refreshing ??= poll().finally(() => { refreshing = undefined; });
    return refreshing;
  }
  const timer = refreshMs ? setInterval(() => { void refresh().catch(onInvalid); }, refreshMs) : undefined;
  timer?.unref();

  return {
    lookup(url, method) {
      if (method !== "GET" && method !== "HEAD") return null;
      const page = frontendPagePaths[app].has(url.pathname);
      const file = page ? active.assets.get("/index.html") : retained.get(url.pathname);
      if (!file) return null;
      return {
        version: page ? active.version : undefined, sha256: page ? undefined : file.sha256,
        response: new Response(method === "HEAD" ? null : file.body, {
          headers: { "content-type": file.type },
        }),
      };
    },
    refresh,
    async close() {
      stopped = true;
      if (timer) clearInterval(timer);
      await refreshing;
    },
  };
}


export function staffHandler({app, origin, dispatch, versionedAssets = new Map(), staffFrontend}) {
  const expected = new URL(origin);
  if (!Object.hasOwn(cookieNames, app) || app === "layouts" || expected.protocol !== "https:" || origin !== expected.origin) throw new Error("Invalid stage endpoint");
  return async (req, res) => {
    try {
      const target = req.url || "";
      if (req.headers.host?.toLowerCase() !== expected.host || !target.startsWith("/") || target.startsWith("//") || /[\\\u0000-\u001f]/.test(target)) {
        return error(res, 421, "Откройте приложение по адресу проверочного стенда.");
      }
      const url = new URL(target, origin);
      const read = req.method === "GET" || req.method === "HEAD";
      if (url.origin !== origin || /%(?:2f|5c|25)/i.test(url.pathname)) return error(res, 400, "Некорректный путь.");
      if (!read && !["POST","PATCH","PUT","DELETE"].includes(req.method)) return error(res, 405, "Метод недоступен.");
      if (!read && (req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site")) return error(res, 403, "Откройте действие в этой вкладке РИТМа.");
      if (url.pathname === "/signin-with-chatgpt") return error(res, 403, "На ZZZ используйте штатную форму входа по PIN.");
      const assemblySync = app === "assembly" && req.method === "POST" && url.pathname === "/api/ritm/sync";
      const assemblyOperatorAction = assemblySync || (app === "assembly" && req.method === "GET" && url.pathname === "/api/ritm/status");
      if (url.pathname === "/api/ritm-events") {
        if (req.method !== "GET" || req.headers["sec-fetch-site"] !== "same-origin" ||
            (req.headers.origin && req.headers.origin !== origin)) return error(res,403,"Недоступно.");
        const cookie = requestCookies(app, req.headers.cookie);
        if (!cookie) return error(res,401,"Войдите в РИТМ.");
        const route = {main:"/api/runtime",assembly:"/api/access",printing:"/api/printing-access"}[app];
        const auth = await dispatch(app,new Request(new URL(route, origin),{headers:{cookie}}),req.socket.remoteAddress);
        const info = auth.ok ? await auth.json() : null;
        if (!auth.ok) await drainBody(auth.body);
        const valid = app === "main" ? info?.authorized && !info.mustChangePin :
          app === "assembly" ? ["collector","owner","manager"].includes(info?.role) : !!info?.department;
        if (!valid) return error(res,401,"Войдите в РИТМ.");
        return subscribe(res);
      }
      if (url.pathname.startsWith("/api/")) observe(app, url.pathname, req, res);
      const stageImage = read && /^\/api\/staff-media\/(?:images|media)\/[a-f0-9]{64}\/[a-f0-9]{64}$/.test(url.pathname);
      if (/^\/(?:_office\/|rehearsal-browser\.js$|ritm-r2-backup\.js$)/.test(url.pathname) ||
          (app === "main" && internalMain.test(url.pathname)) ||
          (app === "assembly" && internalAssembly.test(url.pathname) && !assemblyOperatorAction) ||
          (app === "printing" && url.pathname.startsWith("/api/") && !printApis.has(url.pathname) && !stageImage)) {
        return error(res, 404, "Этот адрес служебный.");
      }
      const headers = new Headers();
      for (const name of requestHeaders) if (typeof req.headers[name] === "string") headers.set(name, req.headers[name]);
      if (app === "main" && req.method === "GET" && url.pathname === "/api/ozon-planner-work" && typeof req.headers.authorization === "string")
        headers.set("authorization", req.headers.authorization);
      const returnsApi = app === "main" && url.pathname.startsWith("/api/returns/");
      if (returnsApi && typeof req.headers["x-ritm-return-device"] === "string")
        headers.set("x-ritm-return-device", req.headers["x-ritm-return-device"]);
      const frontend = read ? staffFrontend?.lookup(url, req.method) : null;
      const assetHash = read && !url.search && !headers.has("range") &&
        (frontend ? frontend.sha256 : versionedAssets.get(url.pathname));
      if (assetHash) {
        headers.delete("if-none-match");
        headers.delete("if-modified-since");
      }
      const designSession = app === "printing" && url.pathname === "/api/printing-layouts" &&
        url.searchParams.get("view") !== "status";
      const layoutAuth = designSession && layoutAuthViews.has(url.searchParams.get("view"));
      const scoped = designSession ? requestCookies("layouts", req.headers.cookie) : "";
      const cookies = layoutAuth || scoped ? scoped : requestCookies(designSession ? "main" : app, req.headers.cookie);
      if (cookies) headers.set("cookie",cookies);
      const layoutPrintingCookie = designSession && !layoutAuth
        ? requestCookies("printing", req.headers.cookie) : "";
      if (assemblyOperatorAction) {
        const access = await dispatch(app,new Request(new URL("/api/access",origin),{headers}),req.socket.remoteAddress);
        if (!access.ok) {
          error(res,401,"Войдите в РИТМ Сборку.");
          await drainBody(access.body);
          return;
        }
        if (!["collector","manager","owner"].includes((await access.json()).role)) return error(res,401,"Войдите в РИТМ Сборку.");
      }
      const max = assemblySync ? 128 : returnsApi ? 4096
        : layoutAuth || /\/api\/(?:auth|access|printing-access)(?:\/|$)/.test(url.pathname) ? 8192 : 16 * 1024 * 1024;
      const body = read ? undefined : await readBody(req,max);
      if (assemblySync) {
        let options;
        try { options = JSON.parse(body); } catch { return error(res,400,"Параметры обновления некорректны."); }
        if (!options || Object.keys(options).join(",") !== "force" || typeof options.force !== "boolean") return error(res,400,"Параметры обновления некорректны.");
      }
      const upstream = frontend?.response ?? await dispatch(app, new Request(url, {method:req.method,headers,body,redirect:"manual"}),
        req.socket.remoteAddress, layoutPrintingCookie);
      if (!read && upstream.ok && url.pathname.startsWith("/api/") &&
          !/^\/api\/(?:auth|access|printing-access|ritm\/sync)/.test(url.pathname)) {
        const topic = url.pathname.startsWith("/api/catalog") ? "catalog" :
          url.pathname === "/api/returns" ? "returns" : url.pathname === "/api/printing-layouts" ? "layouts" : app;
        invalidate(topic);
      }
      if (res.destroyed) { await drainBody(upstream.body); return; }
      const scanner = app === "main" && (/^\/returns\/scan\/?$/u.test(url.pathname) ||
        /^\/assets\/worker\.min-[A-Za-z0-9_-]+\.js$/u.test(url.pathname));
      const output = {"cache-control":"no-store", "referrer-policy":"same-origin", "x-content-type-options":"nosniff",
        "content-security-policy":scanner ? policy.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") : policy,
        "x-frame-options":"DENY"};
      for (const name of responseHeaders) if (upstream.headers.has(name)) output[name] = upstream.headers.get(name);
      if (frontend?.version) output["x-ritm-frontend"] = frontend.version;
      const location = upstream.headers.get("location");
      if (location) {
        const to = new URL(location,url);
        if (to.origin !== origin || to.username || to.password) {
          error(res, 502, "Переход ведёт за пределы стенда.");
          await drainBody(upstream.body);
          return;
        }
        output.location = to.pathname + to.search + to.hash;
      }
      const set = responseCookies(layoutAuth ? "layouts" : app, upstream.headers);
      if (set.length) output["set-cookie"] = set;
      const compressibleAsset = assetHash && upstream.status === 200 && !location &&
        !upstream.headers.has("set-cookie") && !upstream.headers.has("content-encoding") &&
        /^(?:text\/(?:css|javascript)|application\/javascript)(?:;|$)/iu.test(output["content-type"] ?? "");
      if (compressibleAsset) {
        const gzip = supportsGzip(req.headers["accept-encoding"] ?? "");
        const tag = `"${assetHash}-${gzip ? "gzip" : "identity"}"`;
        output["cache-control"] = "private, max-age=31536000, immutable";
        output.vary = "Accept-Encoding";
        output.etag = "W/" + tag;
        if (hasTag(req.headers["if-none-match"] ?? "", tag)) {
          res.writeHead(304,output); res.end();
          await drainBody(upstream.body);
          return;
        }
        if (gzip) output["content-encoding"] = "gzip";
      }
      if (req.method === "HEAD" || !upstream.body) {
        res.writeHead(upstream.status,output); res.end();
        await drainBody(upstream.body);
        return;
      }
      if (app === "main" && !url.pathname.startsWith("/api/") && output["content-type"]?.startsWith("text/html")) {
        const html = (await upstream.text())
          .replace(/<script\b[^>]*\bsrc=["']https:\/\/telegram\.org\/js\/telegram-web-app\.js["'][^>]*>\s*<\/script>/gi,"")
          .replace("</head>",'<style>.ritm-auth-footnote:has(a[href^="/signin-with-chatgpt"]){display:none}</style></head>');
        res.writeHead(upstream.status,output); res.end(html); return;
      }
      res.writeHead(upstream.status, output);
      await relayBody(upstream.body, res, output["content-encoding"] === "gzip");
    } catch (cause) {
      if (cause instanceof RangeError && cause.message === "body") {req.resume(); return error(res, 413, "Файл превышает допустимый размер.");}
      error(res, 503, "Приложение временно недоступно на проверочном сервере.");
    }
  };
}

export function returnsScannerHandler(options) {
  const handle = staffHandler({ ...options, app: "main" });
  const scannerPath = /^\/(?:returns\/scan\/?|api\/returns\/(?:connect|device|scan)|assets\/[A-Za-z0-9._-]+\.(?:js|css)|favicon-ritm\.svg|returns-ocr\/tessdata-best-int-v1\/(?:eng|rus)\.traineddata\.gz)$/u;
  return (req, res) => {
    const target = (req.url || "").split("?", 1)[0];
    if (!scannerPath.test(target)) return error(res, 404, "На этом адресе доступен сканер возвратов.");
    // The scanner origin never accepts a RITM desktop session.
    delete req.headers.cookie;
    return handle(req, res);
  };
}
