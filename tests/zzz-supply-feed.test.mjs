import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { indexOrders } from "../worker/printing.js";
import { eventSignature } from "../worker/cloud/assemblyV2Events.js";
import { readAssemblyCatalogRouteProof, setAssemblyCatalogRouteHold } from "../worker/cloud/assembly-v2-catalog-routing.mjs";
import { assemblyV2Origin } from "../worker/cloud/assemblyV2Transport.js";
import { feedSignature } from "../worker/cloud/ritmSupplyReadAuth.js";
import { cloudApi } from "../worker/cloud/runtime.js";
import { CloudStore } from "../worker/cloud/store.js";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const origin = "https://isolated-ritm.example.test";
const zzzSecret = "6b".repeat(32);
const legacyAssemblySecret = "f1".repeat(32);
const legacyPrintingSecret = "fe".repeat(32);
const shipmentId = "RITM-SUPPLY-12345678-1234-4234-8234-123456789012";
const name = "OZON Тестовая поставка";
const opId = shipmentId.slice("RITM-SUPPLY-".length);
const createdAt = "2026-11-24T11:01:00.000Z";
const printing = "/api/printing-workspace-feed";
const assembly = "/api/assembly-v2/feed";
const neverFetch = () => assert.fail("Reading the signed office feed must not access Google or work gateways");

function signed(path, secret = zzzSecret, method = "GET", at = String(Date.now())) {
  const body = "{}";
  const nonce = randomUUID();
  const signature = method === "GET" ? feedSignature(secret, { path, at, nonce })
    : eventSignature(secret, { path, at, nonce, body });
  const headers = {
    "x-assembly-v2-at": at,
    "x-assembly-v2-nonce": nonce,
    "x-assembly-v2-signature": signature,
    "content-type": "application/json",
  };
  return new Request(origin + path, { method, headers, ...(method === "GET" ? {} : { body }) });
}

function worksheet(department, gid, managed = true) {
  const roll = department === "roll";
  const documentId = roll ? bindings.RITM_GOOGLE_ROLL_PRINTING_ID : bindings.RITM_GOOGLE_BOX_PRINTING_ID;
  const sourceId = department + "-printing";
  const headers = [
    "", "Фото", "Наличие макета", "Станок", "Артикул", "Расширения",
    "Кол-во листов", "Ширина", "Высота", "Объем на все кол-во скинули",
    "Название товара", "Кратность", "Материал", "Кол-во",
    ...(roll ? [
      "Печать", "Порезка", "Прогресс печати", "Прогресс порезки",
      "Остаток по печати", "Дата готовности печати", "Дата готовности порезки", "Рулоны",
    ] : [
      "Готовность печати", "Готовность порезки", "Дата взятия в работу", "Взяли в работу",
      "Напечатано годных, листы", "Порезано годных, листы",
    ]),
    "UID",
  ];
  const meta = headers.map(title => title === "UID" ? title : "");
  const row = [
    "", "https://basket-01.wbbasket.ru/vol123/part1234/12345/images/c516x688/1.webp",
    "Есть", roll ? "2-GO" : "XEROX", "CT0001.A0105", "CBI", 2, 0.22, 0.16,
    1.408, "Наклейки", 10, "Плёнка", 20,
    ...(roll ? ["", "", "", "", 20, "", "", ""] : ["FALSE", "FALSE", "", "FALSE", 0, 0]),
    "ritm-12345678-1234-4234-8234-123456789012-1",
  ];
  return {
    department,
    documentId,
    sheetId: gid,
    name,
    sourceId,
    spreadsheetId: documentId,
    ...(managed && { assemblyShipmentId: shipmentId }),
    sheet: { gid, name, sourceId, spreadsheetId: documentId, ...(managed && { assemblyShipmentId: shipmentId }), rows: [meta, [], [], headers, row], headerRow: 4, dataStartRow: 5 },
  };
}

async function setup(t) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const store = new CloudStore(db);
  const roll = worksheet("roll", 10), box = worksheet("box", 11), legacy = worksheet("roll", 12, false);
  const parts = [roll, box].map(({ department, documentId, sheetId }) => ({ department, documentId, sheetId }));
  const all = [roll, box, legacy];
  const sheets = all.map(({ name, sourceId, spreadsheetId, sheetId, assemblyShipmentId }) => ({ name, sourceId, spreadsheetId, sheetId, assemblyShipmentId }));
  const indexed = indexOrders(all.map(part => part.sheet));
  assert.deepEqual(indexed.issues, []);
  const supplies = indexed.orders.map(row => ({ ...row, shop: "Магазин 1", shopCatalogStatus: "matched" }));
  const snapshot = { ok: true, sheets, supplies, quality: { status: "valid" }, productionSupplyRevision: "test-1" };
  await store.withScope(scope => {
    scope.meta("migrationReady", true);
    scope.meta("productionSupplies", [{ id: shipmentId, name, parts }]);
    scope.putOperation("production", { id: opId, shipmentId, action: "create", status: "verified", createdAt });
    scope.putOperation("production", { id: randomUUID(), shipmentId, action: "append", status: "verified", createdAt: "2026-11-24T11:02:00.000Z" });
    scope.meta("productionSupplyRevision", "test-1");
  });
  async function save(data, at = Date.now()) {
    const lease = await store.acquire("test-printing-snapshot");
    try { await store.saveSnapshot("printing", data, lease, at); }
    finally { await store.release(lease); }
    return at;
  }
  const at = await save(snapshot);
  const readOnlyDb = {
    batch: statements => db.batch(statements),
    prepare: sql => {
      assert.match(sql.trim(), /^SELECT/i, "service read must never write to D1");
      return db.prepare(sql);
    },
  };
  const env = {
    ...bindings, DB: readOnlyDb,
    RITM_ZZZ_SUPPLY_SECRET: zzzSecret,
    RITM_ASSEMBLY_V2_FEED_SECRET: legacyAssemblySecret,
    RITM_PRINTING_WORKSPACE_TOKEN: legacyPrintingSecret,
    RITM_PRINTING_WORKSPACE_WRITE_TOKEN: "ab".repeat(32),
  };
  const api = (request, overlay, context) => cloudApi(request, { ...env, ...overlay }, context, { fetcher: neverFetch });
  const get = path => api(signed(path));
  return { api, get, roll, box, at, snapshot, save, store };
}

async function body(response, status = 200) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
}

test("a newly confirmed mixed RITM supply is delivered to both printing queues and the assembly roster", async t => {
  const { get, roll, box, at } = await setup(t);
  const roster = await body(await get(assembly));
  const managed = roster.supplies.find(supply => supply.shipmentId === shipmentId);
  assert.equal(managed.createdAt, createdAt);
  assert.deepEqual(managed.positions.map(position => [position.sourceId, position.sku, position.quantity]).sort(), [
    ["box-printing", "CT0001.A0105", 20],
    ["roll-printing", "CT0001.A0105", 20],
  ]);
  for (const { department, documentId, sheetId } of [roll, box]) {
    const endpoint = printing + "?department=" + department;
    const list = await body(await get(endpoint));
    assert.equal(list.supplies[0].createdAt, createdAt);
    assert.equal((await body(await get(endpoint + "&since=" + Date.parse(createdAt)))).supplies.length, 1);
    assert.deepEqual((await body(await get(endpoint + "&since=" + (Date.parse(createdAt) + 1)))).supplies, []);
    assert.deepEqual(list.supplies.map(item => [item.id, item.name, item.department, item.status, item.count, item.shipmentId, item.progress.toPrint]), [
      [documentId + ":" + sheetId, name, department, "open", 1, shipmentId, 1],
    ]);
    assert.equal(list.sourceRevision, roster.sourceRevision);
    const result = await body(await get(endpoint + "&supply=" + list.supplies[0].id + "&revision=" + at));
    assert.equal(result.detailsAvailable, true);
    assert.equal(result.sourceRevision, list.sourceRevision);
    const [row] = result.rows;
    assert.equal(row.id, sheetId + "::" + row.rawUid + ":5");
    assert.deepEqual(
      [row.article, row.plan, row.printed, row.cut, row.size, row.layout, row.material, row.store, row.storeStatus],
      ["CT0001.A0105", 20, 0, 0, "22 × 16", "available", "Плёнка", "Магазин 1", "matched"],
    );
    assert.match(row.photo, /^https:\/\/basket-01\.wbbasket\.ru/);
    assert.ok(Math.abs(row.areaPerPiece - 0.0704) < 1e-10);
    if (department === "roll") assert.deepEqual(row.rolls, []);
    else {
      assert.equal(row.taken, 0);
      assert.match(row.fingerprint, /^[a-f0-9]{64}$/);
      const repeat = await body(await get(endpoint + "&supply=" + result.id));
      assert.equal(repeat.rows[0].fingerprint, row.fingerprint);
    }
  }
});

test("signed stock feed keeps physical lists, stable row identities and confirmed roll composition", async t => {
  const { api, snapshot, save, roll, box } = await setup(t);
  const stockBoxId = "test-box-stock-dedicated-book";
  const stockRollId = "test-roll-stock-dedicated-book";
  const env = { RITM_GOOGLE_STOCK_BOX_PRINTING_ID:stockBoxId, RITM_GOOGLE_STOCK_ROLL_PRINTING_ID:stockRollId };
  const lists = [{gid:21,name:"Запасы склад"},{gid:22,name:"Срочные 2 этаж"}];
  const common = { sheetId:21,sheetName:lists[0].name,rawUid:"confirmed-stock-uid",row:9,quantity:20 };
  const currentRoll = { id:"roll-1",name:"п347",number:1,quantity:8,printed:8,cut:2 };
  const stock = (part, document, fields) => ({ status:"available", workspaceReady:true,sheets:lists,orders:[{
    ...indexOrders([part.sheet]).orders[0], ...common,...fields,spreadsheetId:document,
  },{
    archived:true,rawUid:"verified-archived-stock-uid",sheetId:21,sheetName:lists[0].name,sourceId:part.sourceId,spreadsheetId:document,
  }] });
  const data = { ...snapshot,
    stockRoll:stock(roll,stockRollId,{workspaceRolls:[currentRoll]}),
    stockBox:stock(box,stockBoxId,{workspaceTaken:20,planningPrinted:2,planningCut:1}),
  };
  const at = await save(data);
  const get = (department, params = "") => api(signed(`${printing}?department=${department}&stock=1${params}`), env);
  for (const [department, document] of [["box",stockBoxId],["roll",stockRollId]]) {
    const list = await body(await get(department,"&since="+String(at+1)));
    assert.deepEqual(list.supplies.map(item => [item.id,item.kind,item.destination,item.count]), [
      [document+":21","stock","warehouse",1],[document+":22","stock","urgent",0],
    ]);
    const details = await body(await get(department,`&supply=${document}:21&revision=${at}`));
    assert.deepEqual(details.archivedUids,["verified-archived-stock-uid"]);
    assert.equal(details.rows[0].id, common.rawUid);
    assert.equal(details.rows[0].row, common.row);
    if (department === "roll") {
      assert.deepEqual(details.rows[0].rolls,[currentRoll]);
      assert.deepEqual([details.rows[0].printed,details.rows[0].cut],[8,2]);
    } else {
      assert.deepEqual([details.rows[0].taken,details.rows[0].printed,details.rows[0].cut],[20,10,5]);
    }
    const empty = await body(await get(department,`&supply=${document}:22&revision=${at}`));
    assert.deepEqual(empty.rows,[]);
  }
  await body(await get("box",`&supply=${stockBoxId}:21&revision=${at-1}`),409);
  await save({...data,stockRoll:{...data.stockRoll,workspaceReady:false}},at+1);
  await body(await get("roll"),503);
});

test("the independent credential grants neither legacy write/refresh/events nor authenticated work queries", async t => {
  const { api, get, roll } = await setup(t);
  const endpoint = printing + "?department=roll";
  const original = await body(await api(signed(assembly, legacyAssemblySecret)));
  const office = await body(await get(assembly));
  assert.deepEqual(original, { ...office, supplies: office.supplies.map(({ createdAt, ...supply }) => supply) });
  const legacy = new Request(origin + endpoint + "&preview=1&supply=" + roll.documentId + ":10", {
    headers: { authorization: "Bearer " + legacyPrintingSecret, "content-type": "application/json" },
  });
  assert.equal((await body(await api(legacy))).partial, true);
  assert.equal((await api(signed(endpoint, legacyAssemblySecret))).status, 403);
  assert.equal((await api(signed(endpoint), { RITM_ZZZ_SUPPLY_SECRET: "" })).status, 403);
  assert.equal((await api(signed(endpoint, zzzSecret, "GET", String(Date.now() - 180_000)))).status, 403);
  for (const query of ["&work=1", "&fresh=1", "&department=box", "&revision=1"]) {
    assert.equal((await get(endpoint + query)).status, 400);
  }
  const tampered = new Request(origin + printing + "?department=box", { headers: signed(endpoint).headers });
  assert.equal((await api(tampered)).status, 403);
  assert.equal((await api(signed(assembly, zzzSecret, "POST"))).status, 405);
  assert.equal((await api(signed(endpoint, zzzSecret, "POST"))).status, 405);
  for (const path of ["/api/printing-workspace-write", "/api/assembly-v2/refresh", "/api/assembly-v2/events", "/api/assembly-v2/stock-catalog-sync"]) {
    assert.equal((await api(signed(path, zzzSecret, "POST"))).status, 403);
  }
});

const routingEndpoint = printing + "?catalogRouting=1";
const assemblyRoutingPath = "/api/ritm/catalog-route-changes";
const routingEnv = {
  DB: { prepare: () => assert.fail("Routing read must not query or change Main D1"), batch: () => assert.fail("No D1 mutation") },
  RITM_LOCAL_D1_PRODUCTION: "true",
  RITM_ZZZ_SUPPLY_SECRET: zzzSecret,
  RITM_ASSEMBLY_V2_TARGET_URL: assemblyV2Origin,
  RITM_ASSEMBLY_V2_FEED_SECRET: legacyAssemblySecret,
};

test("the signed local Printing feed relays only routing audit metadata to the Assembly API", async () => {
  const before = { id: '["OZON","1","PT0001.A8480"]', market: "OZON", store: "1", article: "PT0001.A8480", machine: "2-GO", printExtension: "CBI" };
  const after = { ...before, machine: "XEROX", printExtension: "X" };
  const change = { id: randomUUID(), createdAt, revision: 4, currentRevision: 5, before, after };
  const nextCursor = "v1.next_opaque-token";
  const expected = { ok: true, changes: [change], nextCursor, hasMore: true };
  const fetcher = async (target, options) => {
    assert.equal(target, assemblyV2Origin + assemblyRoutingPath);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.deepEqual(JSON.parse(options.body), { cursor: "v1.last_opaque-token", limit: 50 });
    const at = options.headers["x-assembly-v2-at"], nonce = options.headers["x-assembly-v2-nonce"];
    assert.equal(options.headers["x-assembly-v2-signature"], eventSignature(legacyAssemblySecret, { path: assemblyRoutingPath, at, nonce, body: options.body }));
    return Response.json({ ...expected, internal: "discard", changes: [{ ...change, audit: "discard", after: { ...after, audit: "discard" } }] });
  };
  const result = await cloudApi(signed(routingEndpoint + "&after=v1.last_opaque-token"), routingEnv, null, { fetcher });
  assert.deepEqual(await body(result), expected);
});

test("the signed routing feed accepts revision zero only for an explicit reapplication with reviewed rows", async () => {
  const route = { id: '["OZON","1","PT0001.A8480"]', market: "OZON", store: "1",
    article: "PT0001.A8480", machine: "2-GO", printExtension: "CBI" };
  const supply = "RITM_LOCAL_D1_ROLL_PRINTING:31";
  const row = "31::original-key:5";
  const change = { id: randomUUID(), createdAt, revision: 0, currentRevision: 0, before: route, after: route, reapply: true,
    routeConfirmation: { token: "a".repeat(64), choices: [{
      id: JSON.stringify(["supply", supply, row]), kind: "supply", sourceSupplyId: supply, sourceRowId: row,
      sourceRevision: 7, targetSupplyId: supply, from: "roll", to: "roll", fromCode: "CBI", toCode: "CBI",
      originalQuantity: 320, quantity: 330,
    }] } };
  const call = (entry) => cloudApi(signed(routingEndpoint), routingEnv, null, {
    fetcher: async () => Response.json({ ok: true, changes: [entry], nextCursor: "v1.next", hasMore: false }),
  });
  assert.deepEqual((await body(await call(change))).changes, [change]);
  for (const bad of [
    { ...change, reapply: undefined }, { ...change, reapply: false }, { ...change, routeConfirmation: undefined },
    { ...change, routeConfirmation: { ...change.routeConfirmation, choices: [] } },
  ]) {
    assert.equal((await call(bad)).status, 503);
  }
});

test("routing reads require office authentication and a local-only cursor query", async () => {
  const api = (request, env = routingEnv) => cloudApi(request, env, null, { fetcher: neverFetch });
  assert.equal((await api(new Request(origin + routingEndpoint))).status, 403);
  assert.equal((await api(signed(routingEndpoint, legacyAssemblySecret))).status, 403);
  assert.equal((await api(signed(routingEndpoint, zzzSecret, "POST"))).status, 405);
  assert.equal((await api(signed(routingEndpoint), { ...routingEnv, RITM_LOCAL_D1_PRODUCTION: "false" })).status, 404);
  for (const suffix of ["&department=box", "&after=", "&after=a&after=b", "&after=a%20b", "&catalogRouting=1"]) {
    assert.equal((await api(signed(routingEndpoint + suffix))).status, 400);
  }
});

test("routing cursor advances through an empty page and is preserved on source conflicts", async () => {
  const fetchPage = (page, status = 200) => async (target, options) => {
    const expectedCursor = status === 409 ? "v1.old" : null;
    assert.equal(JSON.parse(options.body).cursor, expectedCursor);
    return Response.json(page, { status });
  };
  const api = (path, fetcher) => cloudApi(signed(path), routingEnv, null, { fetcher });
  const valid = { ok: true, changes: [], nextCursor: "v1.next", hasMore: true };
  assert.deepEqual(await body(await api(routingEndpoint, fetchPage(valid))), valid);
  assert.equal((await body(await api(routingEndpoint + "&after=v1.old", fetchPage({}, 409)), 409)).error, "zzz_catalog_routing_cursor_changed");
  const invalid = { ...valid, nextCursor: null };
  assert.equal((await body(await api(routingEndpoint, fetchPage(invalid)), 503)).error, "zzz_catalog_routing_unavailable");
});

test("the signed Assembly preflight supplies proof only for the exact untouched position", async () => {
  const externalId = `${shipmentId}|uid:ritm-pos|PT0001.A8480`;
  const data = { shipmentId, externalId };
  const position = { supplyId: shipmentId, positionId: externalId, sku: "PT0001.A8480", market: "OZON", store: "1",
    plan: 320, active: true, supplyActive: true, ready: false, packed: 0, sent: 0, cartons: [] };
  const proof = { ok: true, matched: true, safe: true, hasWork: false, revision: 15, position };
  const call = (response, proofOptions) => readAssemblyCatalogRouteProof(routingEnv, data, async (target, options) => {
    assert.equal(target, assemblyV2Origin + "/api/ritm/catalog-route-probe");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), data);
    return Response.json(response);
  }, proofOptions);
  assert.equal((await call(proof)).hasWork, false);
  assert.equal(await call({ ...proof, safe: false, hasWork: true }), null);
  assert.equal(await call({ ...proof, position: { ...position, ready: true } }), null);
  assert.equal((await call({ ...proof, position: { ...position, ready: true } }, { allowReady: true })).ready, true);
  await assert.rejects(call({ ...proof, position: { ...position, positionId: externalId + "x" } }), { code: "zzz_catalog_routing_unavailable" });
  await assert.rejects(call({ ...proof, position: { ...position, sent: null } }), { code: "zzz_catalog_routing_unavailable" });
});

test("the signed Assembly hold acknowledges exact movement ownership and confirms retirement on final release", async () => {
  const externalId = `${shipmentId}|uid:ritm-pos|PT0001.A8480`;
  const moveId = randomUUID();
  const scope = { shipmentId, externalId, moveId };
  const holdPath = "/api/ritm/catalog-route-hold";
  const position = { supplyId: shipmentId, positionId: externalId, sku: "PT0001.A8480", market: "OZON", store: "1",
    plan: 320, active: true, supplyActive: true, ready: false, packed: 0, sent: 0, cartons: [] };
  const proof = { ok: true, matched: true, safe: true, hasWork: false, revision: 15, position };
  const hold = { ...proof, hold: { moveId, state: "held" } };
  const retire = { ...proof, safe: false, position: { ...position, active: false }, hold: { moveId, state: "retired" } };
  const send = (input, response, status = 200) => setAssemblyCatalogRouteHold(routingEnv, input, async (target, options) => {
    assert.equal(target, assemblyV2Origin + holdPath);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), input);
    const at = options.headers["x-assembly-v2-at"], nonce = options.headers["x-assembly-v2-nonce"];
    assert.equal(options.headers["x-assembly-v2-signature"], eventSignature(legacyAssemblySecret, { path: holdPath, at, nonce, body: options.body }));
    return Response.json(response, { status });
  });
  const held = await send({ ...scope, action: "hold" }, hold);
  assert.equal(held.moveId, moveId);
  assert.equal(held.state, "held");
  assert.equal(held.proof.ready, false);
  const release = { ...scope, action: "release", requireInactive: true };
  assert.deepEqual(await send(release, retire), { moveId, state: "retired", proof: null });
  assert.deepEqual(await send({ ...scope, action: "release" }, { ...proof, matched: false,
    reason: "missing", position: null, hold: { moveId, state: "released" } }), { moveId, state: "released", proof: null });
  await assert.rejects(send(release, {}, 409), { code: "zzz_catalog_route_hold_conflict" });
  await assert.rejects(send(release, { ...retire, position }), { code: "zzz_catalog_routing_unavailable" });
  await assert.rejects(send({ ...scope, action: "hold" }, { ...hold, hold: { ...hold.hold, moveId: randomUUID() } }),
    { code: "zzz_catalog_routing_unavailable" });
});

test("only the ZZZ assembly feed requests a background source refresh for a stale snapshot", async t => {
  const { api, snapshot, save } = await setup(t);
  await save(snapshot, Date.now() - 6 * 60 * 1000);
  const background = [];
  const context = { waitUntil: job => background.push(job) };
  assert.equal((await api(signed(assembly, legacyAssemblySecret), {}, context)).status, 503);
  assert.equal((await api(new Request(origin + assembly), {}, context)).status, 403);
  assert.equal((await api(signed(printing + "?department=roll"), {}, context)).status, 503);
  assert.equal(background.length, 0);
  assert.equal((await api(signed(assembly), {}, context)).status, 503);
  assert.equal(background.length, 1);
  await Promise.all(background);
});

test("the previous office work stays available after uncertain source snapshots", async t => {
  const { get, box, at, snapshot, save, store } = await setup(t);
  const endpoint = printing + "?department=box&supply=" + box.documentId + ":11";
  const busy = await store.acquire("production");
  try { assert.equal((await get(endpoint)).status, 409); }
  finally { await store.release(busy); }
  await save({ ...snapshot, supplies: snapshot.supplies.map(row => row.sourceId !== "box-printing" ? row : ({
    ...row, workspaceTaken: null, printProgress: null, cutProgress: null, planningPrinted: null,
    planningCut: null, areaKnown: false, plannedArea: 0, widthM: null,
  })) }, at + 1);
  assert.equal((await get(endpoint + "&revision=" + at)).status, 409);
  const [row] = (await body(await get(endpoint))).rows;
  assert.deepEqual([row.printed, row.cut, row.taken, row.areaPerPiece, row.size], [null, null, null, null, ""]);
  await save(snapshot, Date.now() - 600_000);
  assert.equal((await get(endpoint)).status, 503);
  await store.withScope(scope => scope.meta("productionSupplyRevision", "new-pending"));
  await save(snapshot);
  assert.equal((await get(endpoint)).status, 409);
});
test("restored and transferred jobs can share a row number with distinct physical IDs", async t => {
  const { get, snapshot, save } = await setup(t);
  const old = snapshot.supplies.find(o => o.sourceId === "box-printing");
  const rawUid = "ritm-" + randomUUID() + "-1";
  snapshot.supplies.push({ ...old, rawUid, uid: old.sheetId + "::" + rawUid, article:"OTHER.0002" });
  const revision = await save(snapshot);
  const path = printing + "?department=box";
  const list = await body(await get(path));
  assert.equal(list.supplies[0].count, 2);
  const detail = await body(await get(path + "&supply=" + list.supplies[0].id + "&revision=" + revision));
  assert.equal(new Set(detail.rows.map(r => r.id)).size, 2);
  assert.deepEqual(new Set(detail.rows.map(r => r.rawUid)), new Set([old.rawUid, rawUid]));
});
