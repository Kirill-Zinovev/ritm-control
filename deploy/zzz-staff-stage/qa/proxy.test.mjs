import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { returnsScannerHandler, staffHandler, versionedClientAssets } from "../gateway/proxy.mjs";
import { forwardPrintingLayouts, printingLayoutBlock } from "../runtime/staff-runtime.mjs";

test("the Printing gate waives legacy layout status only for out-of-policy catalog rows", () => {
  const requiredExtensions = new Set(["CB", "CBI", "CP", "CPB", "D", "G", "X", "XPA"]);
  const options = { printed: 0, status: "designer", approved: new Set(), requiredExtensions };
  const stale = { article: "ZZ0001.A0001", layoutCheckPending: true, taken: 0 };
  for (const extension of ["U3", "MU", "UD", "DTF", "L"]) {
    assert.equal(printingLayoutBlock({ ...stale, extension }, options), null);
    assert.equal(printingLayoutBlock({ ...stale, extension }, { ...options, status: undefined }), null);
    assert.equal(printingLayoutBlock({ ...stale, extension, catalogMissing: true }, options).error, "layout_pending");
  }
  assert.equal(printingLayoutBlock({ ...stale, extension: " cbi " }, options).error, "layout_pending");
  assert.equal(printingLayoutBlock({ ...stale, extension: "U3" }, { ...options, requiredExtensions: null }).error, "layout_pending");
  assert.equal(printingLayoutBlock({ ...stale, extension: "U3", layoutMultiplicityPending: true }, options).error,
    "layout_print_format_pending");
  assert.equal(printingLayoutBlock({ ...stale, extension: "CBI", taken: 12 }, options), null);
});

test("X needs approval even on existing Box positions already taken or partially printed", () => {
  const row = { article: "WT0022.A6851", extension: " x ", layoutCheckPending: false };
  const options = { printed: 0, approved: new Set(), requiredExtensions: new Set(["X", "XPA"]) };
  assert.match(printingLayoutBlock(row, options).message, /Нужен макет/);
  const active = { ...row, taken: 10 };
  for (const status of [undefined, "designer", "review"]) {
    assert.equal(printingLayoutBlock(active, { ...options, printed: 3, status }).error, "layout_pending");
  }
  assert.equal(printingLayoutBlock(active, { ...options, status: "disabled" }).error, "layout_disabled");
  assert.equal(printingLayoutBlock(active, { ...options, status: "approved" }), null);
  options.approved.add(JSON.stringify([row.article, "XPA"]));
  assert.equal(printingLayoutBlock(row, options).error, "layout_pending");
  options.approved.add(JSON.stringify([row.article, "X"]));
  assert.equal(printingLayoutBlock(row, options), null);
});

test("an explicitly disabled layout blocks new printing while started work can finish", () => {
  const row = { article: "ZZ0001.A0001", extension: "U3", layoutCheckPending: false, taken: 0 };
  const options = { printed: 0, status: "disabled", approved: new Set(), requiredExtensions: new Set(["CBI"]) };
  assert.equal(printingLayoutBlock(row, options).error, "layout_disabled");
  assert.equal(printingLayoutBlock({ ...row, extension: "CBI" }, options).error, "layout_disabled");
  assert.equal(printingLayoutBlock({ ...row, taken: 1 }, options), null);
  assert.equal(printingLayoutBlock(row, { ...options, printed: 1 }), null);
  assert.equal(printingLayoutBlock({ ...row, rolls: [{ id: "started-roll" }] }, options), null);
  assert.equal(printingLayoutBlock(row, { ...options, status: "approved" }), null);
});

async function openGateway(t,app,port,dispatch,versionedAssets,createHandler = staffHandler) {
  const host = "zzz:" + port;
  const server = createServer(createHandler({app,origin:"https://" + host,dispatch,versionedAssets}));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return function call(url, method="GET", headers={}, data) {
    return new Promise((resolve,reject) => {
      const req=request({hostname:"127.0.0.1",port:server.address().port,path:url,method,
        headers:{host,...headers}}, res => {
        const parts = [];
        res.on("data",part => parts.push(part));
        res.on("end",() => {
          const bytes = Buffer.concat(parts);
          resolve({status:res.statusCode,headers:res.headers,body:bytes.toString("utf8"),bytes});
        });
      });
      req.on("error",reject); req.end(data);
    });
  };
}

test("the gateway compresses and caches only verified release scripts and styles", async t => {
  const asset = "/assets/index-k6H8h_aZ.js";
  const other = "/assets/unlisted-ABCD_123.js";
  const hash = "b".repeat(64);
  const body = "const menu = 'РИТМ';\n".repeat(200);
  const release = { files: [
    { path:"printing-app/client" + asset, sha256:hash },
    { path:"printing-app/client/assets/banner-beta2026.png", sha256:hash },
    { path:"client/assets/another-13sdfs5v.js", sha256:hash },
    { path:"printing-app/client/assets/broken-ABCD1234.css", sha256:"not-a-hash" },
  ] };
  const assets = versionedClientAssets(release, "printing-app/client");
  assert.deepEqual([...assets], [[asset,hash]]);
  const call = await openGateway(t,"printing",8673,async (_app,req) => {
    if (new URL(req.url).pathname === "/") return new Response("<html></html>", {headers:{"content-type":"text/html"}});
    const ranged = Boolean(req.headers.get("range"));
    return new Response(req.method !== "HEAD" ? body : null,
      {status:ranged ? 206 : 200,headers:{"content-type":"text/javascript; charset=utf-8"}});
  },assets);
  const zipped = await call(asset,"GET",{"accept-encoding":"br, gzip"});
  assert.equal(zipped.status,200);
  assert.match(zipped.headers["cache-control"],/immutable/);
  assert.equal(zipped.headers["content-encoding"],"gzip");
  assert.equal(zipped.headers.vary,"Accept-Encoding");
  assert.equal(gunzipSync(zipped.bytes).toString(),body);
  const unchanged = await call(asset,"GET",{"accept-encoding":"gzip","if-none-match":zipped.headers.etag});
  assert.equal(unchanged.status,304);
  assert.equal(unchanged.body,"");
  const identity = await call(asset,"GET",{"accept-encoding":"gzip;q=0,*;q=1","if-none-match":zipped.headers.etag});
  assert.equal(identity.status,200);
  assert.equal(identity.headers["content-encoding"],undefined);
  assert.notEqual(identity.headers.etag,zipped.headers.etag);
  assert.equal(identity.body,body);
  const head = await call(asset,"HEAD",{"accept-encoding":"gzip"});
  assert.equal(head.headers["content-encoding"],"gzip");
  assert.equal(head.headers.etag,zipped.headers.etag);
  assert.equal(head.bytes.length,0);
  for (const [path,headers] of [[other,{}],["/",{}],[asset + "?v=test",{}],[asset,{range:"bytes=0-9"}]]) {
    const plain = await call(path,"GET",{"accept-encoding":"gzip",...headers});
    assert.equal(plain.headers["cache-control"],"no-store");
    assert.equal(plain.headers["content-encoding"],undefined);
  }
});

test("cached or interrupted browser responses finish reading from Workerd", { timeout: 5000 }, async t => {
  const asset = "/assets/index-k6H8h_aZ.js";
  const hash = "b".repeat(64);
  for (const cached of [true, false]) {
    const closed = Promise.withResolvers();
    const finished = Promise.withResolvers();
    let first = true;
    const body = new ReadableStream({
      async pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(Buffer.alloc(64_000, 65));
          return;
        }
        await closed.promise;
        if (cached) controller.enqueue(Buffer.from("last chunk"));
        controller.close();
        finished.resolve("read");
      },
      cancel() { finished.resolve("cancelled"); },
    });
    const gateway = staffHandler({
      app: "main", origin: "https://zzz:8671", versionedAssets: new Map([[asset, hash]]),
      dispatch: async () => new Response(body, { headers: { "content-type": "application/javascript" } }),
    });
    const server = createServer((req, res) => {
      res.once("close", closed.resolve);
      return gateway(req, res);
    });
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await new Promise((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port: server.address().port, path: asset,
        headers: { host: "zzz:8671", ...(cached && { "if-none-match": `W/"${hash}-identity"` }) },
      }, res => {
        res.on("error", err => { if (cached) reject(err); });
        if (cached) {
          assert.equal(res.statusCode, 304);
          res.resume();
          res.once("end", resolve);
        } else {
          assert.equal(res.statusCode, 200);
          res.once("data", () => { res.destroy(); resolve(); });
        }
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(await finished.promise, "read");
  }
});

test("the rehearsal uses separate browser sessions and forwards only local application calls", async t => {
  const seen = [];
  const call = await openGateway(t,"printing",8673,async (app,req,ip) => {
    seen.push({app, headers:req.headers, ip});
    if (new URL(req.url).pathname === "/") return new Response("<html><body>РИТМ</body></html>", {headers:{"content-type":"text/html"}});
    return Response.json({configured:true}, {headers:{"set-cookie":"__Host-ritm-print-d1=test-fixture; Path=/; HttpOnly; Secure; SameSite=Strict"}});
  });
  const access=await call("/api/printing-access");
  assert.equal(access.status,200);
  assert.match(access.headers["set-cookie"][0],/^__Host-zzz-stage-printing-ritm-print-d1=test-fixture;/);
  const result=await call("/api/printing-workspace","GET",{cookie:"__Host-ritm-print-d1=other; __Host-zzz-stage-printing-ritm-print-d1=stage"});
  assert.equal(result.status,200);
  assert.equal(seen.at(-1).headers.get("cookie"),"__Host-ritm-print-d1=stage");
  assert.equal(seen.at(-1).ip,"127.0.0.1");
  const count=seen.length;
  assert.equal((await call("/api/printing-import","POST",{origin:"https://zzz:8673"})).status,404);
  assert.equal((await call("/api/printing-write","POST",{origin:"https://zzz:8573"})).status,403);
  assert.equal((await call("/","GET",{host:"zzz:8573"})).status,421);
  assert.equal(seen.length,count);
  assert.equal((await call("/")).body,"<html><body>РИТМ</body></html>");
});

test("the local Main page keeps the PIN login without a stage banner", async t => {
  const page = '<html><head><script src="https://telegram.org/js/telegram-web-app.js"></script></head><body>Вход в РИТМ</body></html>';
  const call = await openGateway(t,"main",8671,async () =>
    new Response(page,{headers:{"content-type":"text/html"}}));
  const result = await call("/");
  assert.equal(result.status,200);
  assert.match(result.body,/<body>Вход в РИТМ<\/body>/);
  assert.match(result.body,/ritm-auth-footnote/);
  assert.doesNotMatch(result.body,/telegram-web-app\.js|копия данных/);
  assert.match(result.headers["content-security-policy"],/frame-ancestors 'none'/);
});

test("the ZZZ scanner forwards only its device header and permits WebAssembly on scanner resources", async t => {
  const seen = [];
  const call = await openGateway(t,"main",8671,async (_app,req) => {
    seen.push(req);
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return Response.json({ ok: true });
    return new Response("scanner", { headers: { "content-type": "text/plain" } });
  });
  const device = "mock-device-token";
  await call("/api/returns/device", "GET", { "x-ritm-return-device": device });
  assert.equal(seen.at(-1).headers.get("x-ritm-return-device"), device);
  for (const route of ["/returns/scan", "/assets/worker.min-32WLk7pY.js"]) {
    const result = await call(route, "GET", { "x-ritm-return-device": device });
    assert.match(result.headers["content-security-policy"], /'wasm-unsafe-eval'/);
    assert.equal(seen.at(-1).headers.get("x-ritm-return-device"), null);
  }
  assert.doesNotMatch((await call("/")).headers["content-security-policy"], /'wasm-unsafe-eval'/);
  assert.equal((await call("/api/returns/connect", "POST", { origin: "https://unrelated.invalid" }, "{}")).status, 403);
  assert.equal((await call("/api/returns/connect", "POST", { origin: "https://zzz:8671" }, "x".repeat(4097))).status, 413);
});

test("the separate scanner origin exposes no Main session, journal or catalog photo", async t => {
  const seen = [];
  const call = await openGateway(t,"main",8671,async (_app,req) => {
    seen.push(req);
    return Response.json({ ok: true });
  }, undefined, returnsScannerHandler);
  const cookie = "__Host-zzz-stage-main-ritm_session=example";
  for (const route of ["/", "/api/runtime", "/api/returns/journal", "/api/returns/certificate", "/api/returns/photo/KS0006.A6844"]) {
    assert.equal((await call(route, "GET", { cookie })).status, 404);
  }
  assert.equal((await call("/returns/scan", "GET", { cookie })).status, 200);
  assert.equal(seen.at(-1).headers.get("cookie"), null);
  assert.equal((await call("/returns-ocr/tessdata-best-int-v1/rus.traineddata.gz")).status, 200);
  assert.equal((await call("/api/returns/connect", "POST", { origin: "https://zzz:8671" }, "{}")).status, 200);
});

test("the Box FBS/FBO tab forwards authenticated requests through the real gateway", async t => {
  const calls = [];
  const call = await openGateway(t,"printing",8673,async (_app,req) => {
    calls.push([req.method,new URL(req.url).pathname+new URL(req.url).search,
      req.headers.get("cookie"),req.method === "GET" ? null : await req.json()]);
    return Response.json({configured:true});
  });
  const path = "/api/printing-fbs-fbo";
  const cookie = "__Host-zzz-stage-printing-ritm-print-d1=fixture";
  const day = path+"?date=2026-12-02";
  const payload = {date:"2026-12-02",employeeId:"fixture",expectedRevision:1};
  const body = JSON.stringify(payload);
  const options = {origin:"https://zzz:8673",cookie,"content-type":"application/json","content-length":Buffer.byteLength(body)};
  assert.equal((await call(day,"GET",{cookie})).status,200);
  for (const method of ["POST","DELETE"]) {
    assert.equal((await call(path,method,options,body)).status,200);
    assert.equal((await call(path,method,{...options,origin:"https://zzz:8671"},body)).status,403);
  }
  assert.equal((await call("/api/reporting/printing-work?report=fbs-fbo","GET",{cookie})).status,404);
  assert.deepEqual(calls,[["GET",day,"__Host-ritm-print-d1=fixture",null],
    ["POST",path,"__Host-ritm-print-d1=fixture",payload],
    ["DELETE",path,"__Host-ritm-print-d1=fixture",payload]]);
});

test("a department session cannot edit the layout catalog or assert the reviewer role", async t => {
  const mainCookie = "__Host-ritm_session=reviewer";
  const main = "__Host-zzz-stage-main-ritm_session=reviewer";
  const managerCookie = "__Host-ritm_session=manager";
  const manager = "__Host-zzz-stage-main-ritm_session=manager";
  const printCookie = department => "__Host-zzz-stage-printing-ritm-print-d1=" + department;
  const departments = ["box", "roll", "cutter"];
  const catalogEdits = ["edit-approved", "set-availability", "set-availability-batch"];
  const registerApprovedOptions = [{ extension: "CP" }];
  const workerActions = [], calls = [];
  let reconciliations = 0;
  const dependencies = {
    async fetchWorker(app, req) {
      const cookie = req.headers.get("cookie");
      if (app === "printing") {
        assert.equal(new URL(req.url).pathname, "/api/printing-access");
        const department = departments.find(name => cookie === "__Host-ritm-print-d1=" + name);
        return Response.json({ department: department ?? null });
      }
      assert.equal(app, "main");
      assert.ok(cookie === null || cookie === mainCookie || cookie === managerCookie);
      if (!cookie) return new Response(null, { status: 401 });
      if (cookie === managerCookie) return req.method === "GET"
        ? Response.json({ ok: true, role: "observer", canCreate: true })
        : Response.json({ ok: false, error: "layout_role" }, { status: 403 });
      if (req.method === "POST") {
        assert.equal(req.headers.get("origin"), "https://zzz:8671");
        workerActions.push((await req.json()).action);
      }
      return Response.json({ ok: true, role: "reviewer" });
    },
    layoutService(method, query, payload) {
      const { action, department, view, q, reviewer } = Object.fromEntries(new URLSearchParams(query));
      assert.equal(reviewer, undefined);
      calls.push({ method, action, department, view, q, payload });
      if (view === "capabilities") return Response.json({ ok: true, canDeleteLayout: true, canRegisterApproved: true, registerApprovedOptions });
      if (view === "register-options") return Response.json({
        ok: true, article: new URLSearchParams(query).get("article"), options: [{ extension: "CP", unit: "roll" }],
      });
      if (method === "POST") {
        if (catalogEdits.includes(payload.action)) return Response.json({ ok: false }, { status: 403 });
        const status = { "register-approved": "approved", approve: "approved", return: "designer" }[payload.action];
        return Response.json({ ok: true, task: { status } });
      }
      return Response.json({ ok: true, role: department === "box" ? "reviewer" : "observer",
        access: department, canReview: department === "box", canEditApproved: false, rows: [] });
    },
    async reconcilePrintingLayoutFormats() { reconciliations++; },
    media: {
      decorate: (_app, _req, response) => response,
      layoutPhoto: (_req, article, printingRequest) => Response.json({
        article, printingCookie: printingRequest?.headers.get("cookie"),
      }),
    },
  };
  const call = await openGateway(t, "printing", 8673, (_app, req, _ip, printingCookie) =>
    forwardPrintingLayouts(req, new Headers(req.headers), printingCookie, dependencies));
  const endpoint = "/api/printing-layouts";
  const headers = { origin: "https://zzz:8673", "content-type": "application/json" };
  assert.equal((await call(endpoint)).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: "__Host-ritm-print-d1=box" })).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: printCookie("expired") })).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: printCookie("box") + "; " + printCookie("box") })).status, 401);
  assert.deepEqual(calls, []);
  for (const department of departments) {
    const cookie = printCookie(department);
    const catalog = await call(endpoint + "?view=catalog&q=AA01", "GET", { cookie });
    assert.equal(catalog.status, 200);
    assert.deepEqual(JSON.parse(catalog.body), { ok: true, role: department === "box" ? "reviewer" : "observer",
      access: department, canReview: department === "box", canEditApproved: false, rows: [] });
    assert.equal((await call(endpoint, "GET", { cookie })).status, 200);
    for (const action of catalogEdits) {
      const payload = { action, article: "AA01", extension: "D", expectedRevision: 1 };
      assert.equal((await call(endpoint + "?view=catalog&reviewer=1", "POST", { ...headers, cookie }, JSON.stringify(payload))).status, 403);
      assert.deepEqual(calls.at(-1), { method: "POST", action: "printing-catalog", department, view: "catalog", q: "", payload });
    }
    for (const action of ["handoff", "handoff-batch", "create-standalone"]) {
      assert.equal((await call(endpoint, "POST", { ...headers, cookie }, JSON.stringify({ action }))).status, 401);
    }
    for (const action of ["approve", "return"]) {
      const payload = { action, article: "AA01", extension: "D", expectedRevision: 1 };
      assert.equal((await call(endpoint, "POST", { ...headers, cookie }, JSON.stringify(payload))).status, department === "box" ? 200 : 401);
      if (department === "box") assert.deepEqual(calls.at(-1), { method: "POST", action: "printing-catalog", department, view: "", q: "", payload });
    }
    const photo = await call(endpoint + "?view=photo&article=AA01", "GET", { cookie });
    assert.deepEqual(JSON.parse(photo.body), { article: "AA01", printingCookie: "__Host-ritm-print-d1=" + department });
  }
  assert.equal(reconciliations, 1);
  assert.equal(calls.length, 17);
  assert.deepEqual(calls[0], { method: "GET", action: "printing-catalog", department: "box", view: "catalog", q: "AA01", payload: undefined });
  const both = { cookie: printCookie("box") + "; " + main };
  assert.deepEqual(JSON.parse((await call(endpoint, "GET", both)).body),
    { ok: true, role: "reviewer", canDeleteLayout: true, canRegisterApproved: true, registerApprovedOptions });
  assert.equal((await call(endpoint, "POST", { ...headers, ...both, origin: "https://zzz:8671" }, '{"action":"approve"}')).status, 403);
  assert.equal((await call(endpoint, "POST", { ...headers, ...both }, '{"action":"approve"}')).status, 200);
  assert.deepEqual(workerActions, ["approve"]);
  assert.equal(calls.length, 18);
  const managerAndBox = { cookie: manager + "; " + printCookie("box") };
  assert.deepEqual(JSON.parse((await call(endpoint, "GET", managerAndBox)).body),
    { ok: true, role: "reviewer", canCreate: true, canReview: true, canDeleteLayout: true, canRegisterApproved: true, registerApprovedOptions });
  assert.equal((await call(endpoint, "POST", { ...headers, ...managerAndBox }, '{"action":"return"}')).status, 200);
  assert.deepEqual(calls.at(-1), { method: "POST", action: "printing-catalog", department: "box",
    view: "", q: "", payload: { action: "return" } });

  const optionPath = endpoint + "?view=register-options&article=AA01";
  assert.equal((await call(optionPath, "GET", { cookie: main })).status, 401);
  const options = await call(optionPath, "GET", { cookie: printCookie("box") });
  assert.deepEqual(JSON.parse(options.body), { ok: true, article: "AA01", options: [{ extension: "CP", unit: "roll" }] });
  const register = { action: "register-approved", article: "AA01", extension: "CP", rollMultiple: 5 };
  for (const cookie of [main, printCookie("cutter"), printCookie("roll"), "__Host-zzz-stage-layouts-ritm_layout_designer=fixture"]) {
    const response = await call(endpoint, "POST", { ...headers, cookie }, JSON.stringify(register));
    assert.ok([401, 403].includes(response.status));
    assert.notEqual(calls.at(-1).payload?.action, "register-approved");
  }
  assert.equal((await call(endpoint, "POST", { ...headers, ...both }, JSON.stringify(register))).status, 200);
  assert.deepEqual(calls.at(-1), { method: "POST", action: "printing-catalog", department: "box",
    view: "", q: "", payload: register });
  assert.equal(reconciliations, 2);

  const deletion = { action: "delete-layout", article: "AA01", extension: "CP", expectedRevision: 7 };
  const beforeDeletionCalls = calls.length;
  for (const cookie of [undefined, manager, printCookie("roll"), printCookie("cutter")]) {
    const response = await call(endpoint, "POST", { ...headers, ...(cookie && { cookie }) }, JSON.stringify(deletion));
    assert.ok([401, 403].includes(response.status));
  }
  assert.equal(calls.length, beforeDeletionCalls);
  assert.equal((await call(endpoint, "POST", { ...headers, ...managerAndBox }, JSON.stringify(deletion))).status, 200);
  assert.deepEqual(calls.at(-1), { method: "POST", action: "printing-catalog", department: "box",
    view: "", q: "", payload: deletion });
});

test("a reviewer in Box retains Layout review rights alongside a designer sign-in", async t => {
  const endpoint = "/api/printing-layouts";
  const printCookie = "__Host-zzz-stage-printing-ritm-print-d1=reviewer-fixture";
  const designerCookie = "__Host-zzz-stage-layouts-ritm_layout_designer=designer-fixture";
  const observed = [];
  const deps = {
    async fetchWorker(app, req) {
      assert.equal(app, "printing");
      assert.equal(new URL(req.url).pathname, "/api/printing-access");
      assert.equal(req.headers.get("cookie"), "__Host-ritm-print-d1=reviewer-fixture");
      return Response.json({ department: "box", role: "reviewer" });
    },
    layoutService(method, query, payload, designer) {
      observed.push({ method, query, payload, designer });
      return Response.json({ ok: true, role: designer ? "designer" : "reviewer", canReview: !designer });
    },
    media: { decorate: (_app, _req, response) => response },
  };
  const call = await openGateway(t, "printing", 8673, (_app, req, _ip, cookie) =>
    forwardPrintingLayouts(req, new Headers(req.headers), cookie, deps));
  const headers = { origin: "https://zzz:8673", "content-type": "application/json", cookie: `${printCookie}; ${designerCookie}` };
  assert.equal(JSON.parse((await call(endpoint, "GET", headers)).body).role, "reviewer");
  const updates = ["approve", "edit-approved", "edit-extension", "set-availability", "set-availability-batch"]
    .map(action => ({ action, article: "AA01", extension: "D" }));
  for (const action of updates)
    assert.equal((await call(endpoint, "POST", headers, JSON.stringify(action))).status, 200);
  const query = "?action=printing-catalog&department=box&view=&q=&reviewer=1";
  assert.deepEqual(observed, [
    { method: "GET", query, payload: undefined, designer: undefined },
    ...updates.map(payload => ({ method: "POST", query, payload, designer: undefined })),
  ]);
  assert.equal(JSON.parse((await call(endpoint + "?view=employee-session", "GET", headers)).body).role, "designer");
});

test("layout employee authentication uses its own cookie and retains the Printing origin check", async t => {
  const endpoint = "/api/printing-layouts";
  const ownerCookie = "__Host-zzz-stage-main-ritm_session=main-fixture";
  const printCookie = "__Host-zzz-stage-printing-ritm-print-d1=print-fixture";
  const scopedCookie = "__Host-zzz-stage-layouts-ritm_layout_designer=layout-fixture";
  const nativeDesignerCookie = "__Host-ritm_layout_designer=layout-fixture";
  const allCookies = [ownerCookie, printCookie, scopedCookie, "__Host-ritm_layout_designer=unscoped"].join("; ");
  const calls = [];
  const deps = {
    async layoutService(method, query, payload, cookie, ip) {
      calls.push({ method, query, payload, cookie, ip });
      const responseHeaders = new Headers();
      responseHeaders.append("set-cookie", nativeDesignerCookie + "; Path=/; HttpOnly; Secure; SameSite=Strict");
      responseHeaders.append("set-cookie", "__Host-ritm_owner_session=wrong-context; Path=/; HttpOnly; Secure; SameSite=Strict");
      return Response.json({ ok: true, role: "designer" }, { headers: responseHeaders });
    },
    async fetchWorker() { throw new Error("A layout designer session must stay inside the signed Design route."); },
    media: { decorate: (_app, _req, response) => response },
  };
  const call = await openGateway(t, "printing", 8673, (_app, req, ip, printingCookie) => {
    if (new URL(req.url).pathname === "/api/printing-access") {
      return Response.json({ cookie: req.headers.get("cookie") });
    }
    assert.equal(req.headers.get("cf-connecting-ip"), null);
    assert.equal(req.headers.get("x-forwarded-for"), null);
    assert.equal(ip, "127.0.0.1");
    const forwarded = new Headers(req.headers);
    forwarded.set("cf-connecting-ip", ip);
    return forwardPrintingLayouts(req, forwarded, printingCookie, deps);
  });
  const route = view => endpoint + "?view=" + view;
  const headers = { origin: "https://zzz:8673", "content-type": "application/json", cookie: allCookies };
  const login = { pin: "2468" };
  assert.equal((await call(route("employee-sign-in"), "POST", { ...headers, origin: "https://zzz:8671" }, JSON.stringify(login))).status, 403);
  assert.equal((await call(route("employee-sign-in"), "POST", { ...headers, "sec-fetch-site": "cross-site" }, JSON.stringify(login))).status, 403);
  assert.equal((await call(route("employee-sign-in"), "POST", { ...headers, "content-type": "text/plain" }, JSON.stringify(login))).status, 415);
  assert.equal((await call(route("employee-sign-out"))).status, 405);
  assert.deepEqual(calls, []);
  const signedIn = await call(route("employee-sign-in"), "POST", { ...headers,
    "cf-connecting-ip": "198.51.100.15", "x-forwarded-for": "198.51.100.16" }, JSON.stringify(login));
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.headers["set-cookie"][0], new RegExp("^" + scopedCookie + ";"));
  assert.equal(signedIn.headers["set-cookie"].length, 1);
  assert.deepEqual(calls[0], { method: "POST", query: "?action=employee-sign-in", payload: login,
    cookie: nativeDesignerCookie, ip: "127.0.0.1" });
  assert.equal((await call(route("employee-session"), "GET", { cookie: ownerCookie + "; " + printCookie })).status, 200);
  assert.equal(calls[1].cookie, "");
  assert.equal((await call(route("employee-session"), "GET", { cookie: scopedCookie + "; " + scopedCookie })).status, 200);
  assert.equal(calls[2].cookie, "");
  assert.equal(JSON.parse((await call(endpoint, "GET", { cookie: allCookies })).body).role, "designer");
  assert.deepEqual(calls[3], { method: "GET", query: "?action=printing-designer", payload: undefined,
    cookie: nativeDesignerCookie, ip: undefined });
  assert.deepEqual(JSON.parse((await call("/api/printing-access", "GET", { cookie: allCookies })).body),
    { cookie: "__Host-ritm-print-d1=print-fixture" });

  const main = await openGateway(t, "main", 8671, (_app, req) => Response.json({ cookie: req.headers.get("cookie") }));
  assert.deepEqual(JSON.parse((await main("/api/runtime", "GET", { cookie: allCookies })).body),
    { cookie: "__Host-ritm_session=main-fixture" });
});

test("assembly can check its feed from a signed-in workplace", async t => {
  let fetched = 0;
  const page = "<html><body>РИТМ Сборка</body></html>";
  const call = await openGateway(t,"assembly",8672,async (_app,req) => {
    const route = new URL(req.url).pathname;
    if (route === "/") return new Response(page,{headers:{"content-type":"text/html"}});
    if (route === "/api/access") {
      return Response.json({role:req.headers.get("cookie") === "__Host-av2-workplace=fixture" ? "collector" : null});
    }
    fetched++;
    return Response.json({configured:true});
  });
  assert.equal((await call("/")).body,page);
  const headers = {origin:"https://zzz:8672",cookie:"__Host-zzz-stage-assembly-av2-workplace=fixture","content-type":"application/json"};
  assert.equal((await call("/api/ritm/status")).status,401);
  assert.equal((await call("/api/ritm/status","GET",headers)).status,200);
  assert.equal((await call("/api/ritm/sync","POST",headers,'{"force":false}')).status,200);
  assert.equal((await call("/api/ritm/sync","POST",headers,'{"other":true}')).status,400);
  assert.equal((await call("/api/ritm/deliver","POST",headers,'{}')).status,404);
  assert.equal((await call("/api/ritm/retire-shipments","POST",headers,'{}')).status,404);
  assert.equal(fetched,2);
});

test("the stage forwards the manager link session only in the Assembly namespace", async t => {
  const call = await openGateway(t,"assembly",8672,async (_app,req) => {
    if (new URL(req.url).pathname === "/api/access/manager/link")
      return Response.json({role:"manager"},{headers:{"set-cookie":"__Host-av2-manager-link=fixture; Path=/; HttpOnly; Secure; SameSite=Strict"}});
    return Response.json({role:req.headers.get("cookie")==="__Host-av2-manager-link=fixture" ? "manager" : null});
  });
  assert.equal((await call("/api/access/manager/link","POST",{origin:"https://zzz:8671"})).status,403);
  const login=await call("/api/access/manager/link","POST",{origin:"https://zzz:8672","content-type":"application/json"},"{}");
  assert.equal(login.status,200);
  const cookie=login.headers["set-cookie"][0].split(";")[0];
  assert.equal(cookie,"__Host-zzz-stage-assembly-av2-manager-link=fixture");
  const state=async cookie=>JSON.parse((await call("/api/access","GET",{cookie})).body);
  assert.deepEqual(await state(cookie),{role:"manager"});
  assert.deepEqual(await state("__Host-av2-manager-link=fixture"),{role:null});
});
