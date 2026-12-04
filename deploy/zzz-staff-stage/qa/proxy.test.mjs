import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { staffHandler } from "../gateway/proxy.mjs";
import { forwardPrintingLayouts, printingLayoutBlock } from "../runtime/staff-runtime.mjs";

test("the Printing gate waives legacy layout status only for out-of-policy catalog rows", () => {
  const requiredExtensions = new Set(["CB", "CBI", "CP", "CPB", "D", "G", "XPA"]);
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

async function openGateway(t,app,port,dispatch) {
  const host = "zzz:" + port;
  const server = createServer(staffHandler({app,origin:"https://" + host,dispatch}));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return function call(url, method="GET", headers={}, data) {
    return new Promise((resolve,reject) => {
      const req=request({hostname:"127.0.0.1",port:server.address().port,path:url,method,
        headers:{host,...headers}}, res => {
        let body=""; res.setEncoding("utf8"); res.on("data",part => body+=part);
        res.on("end",() => resolve({status:res.statusCode,headers:res.headers,body}));
      });
      req.on("error",reject); req.end(data);
    });
  };
}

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

test("the Box session can read layouts, and only the Main session can forward layout actions", async t => {
  const mainCookie = "__Host-ritm_session=reviewer";
  const boxCookie = "__Host-ritm-print-d1=box";
  const main = "__Host-zzz-stage-main-ritm_session=reviewer";
  const box = "__Host-zzz-stage-printing-ritm-print-d1=box";
  const roll = "__Host-zzz-stage-printing-ritm-print-d1=roll";
  const reads = [];
  let writes = 0;
  const dependencies = {
    async fetchWorker(app, req) {
      const cookie = req.headers.get("cookie");
      if (app === "printing") {
        assert.equal(new URL(req.url).pathname, "/api/printing-access");
        return Response.json({ department: cookie === boxCookie ? "box" :
          cookie === "__Host-ritm-print-d1=roll" ? "roll" : null });
      }
      assert.equal(app, "main");
      assert.ok(cookie === null || cookie === mainCookie);
      if (!cookie) return new Response(null, { status: 401 });
      if (req.method === "POST") {
        assert.equal(req.headers.get("origin"), "https://zzz:8671");
        writes++;
      }
      return Response.json({ ok: true, role: "reviewer" });
    },
    layoutService(method, query) {
      reads.push([method, query]);
      return Response.json({ ok: true, role: "observer", access: "box", rows: [] });
    },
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
  assert.equal((await call(endpoint)).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: roll })).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: boxCookie })).status, 401);
  assert.equal((await call(endpoint, "GET", { cookie: box + "; " + box })).status, 401);
  const catalogs = await call(endpoint + "?view=catalog&q=AA01", "GET", { cookie: box });
  assert.equal(catalogs.status, 200);
  assert.deepEqual(JSON.parse(catalogs.body), { ok: true, role: "observer", access: "box", rows: [] });
  assert.deepEqual(reads, [["GET", "?action=box-observer&view=catalog&q=AA01"]]);
  const both = { cookie: box + "; " + main };
  assert.equal(JSON.parse((await call(endpoint, "GET", both)).body).role, "reviewer");
  assert.equal(reads.length, 1);
  const photo = await call(endpoint + "?view=photo&article=AA01", "GET", { cookie: box });
  assert.deepEqual(JSON.parse(photo.body), { article: "AA01", printingCookie: boxCookie });
  const headers = { origin: "https://zzz:8673", "content-type": "application/json" };
  assert.equal((await call(endpoint, "POST", { ...headers, cookie: box }, '{"action":"approve"}')).status, 401);
  assert.equal((await call(endpoint, "POST", { ...headers, ...both }, '{"action":"approve"}')).status, 200);
  assert.equal(writes, 1);
  assert.equal(reads.length, 1);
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
