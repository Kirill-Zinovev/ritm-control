import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { cloudApi } from "../worker/cloud/runtime.js";
import { eventSignature } from "../worker/cloud/assemblyV2Events.js";
import { assemblyV2Feed } from "../worker/cloud/assemblyV2Feed.js";
import { feedSignature } from "../worker/cloud/ritmSupplyReadAuth.js";
import { CloudStore } from "../worker/cloud/store.js";
import { validateApi } from "../agent/adapters.js";
import { localPrintingStateService } from "../scripts/local-printing-state-service.mjs";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const owner = "fixture-office-owner";
const origin = "https://zzz.test:8571";
const assembly = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const assemblySecret = "db".repeat(32);
const feedSecret = "de".repeat(32);
const catalogPath = "/api/ritm/production-catalog";
const importAt = Date.now();
const base = {
  action: "create", explicitWriteApproval: true, operationId: randomUUID(), lockAfterCreate: true,
  name: "OZON Казань · локальный тест", lines: [
    { article: "TEST01.A0001", quantity: 12 },
    { article: "TEST02.A0002", quantity: 20 },
  ],
  planning: { readyAt: null, packingAt: null, shipAt: null },
  priority: "normal",
};

function setup(t) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const env = {
    ...bindings, DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_OWNER_USER_IDS: owner,
    RITM_ASSEMBLY_V2_TARGET_URL: assembly, RITM_ASSEMBLY_V2_FEED_SECRET: assemblySecret,
    RITM_ZZZ_SUPPLY_SECRET: feedSecret,
  };
  const catalog = [
    { article: "TEST01.A0001", store: "1", machine: "2-GO", printExtension: "CBI", rollMultiplicity: "10",
      name: "Учебный рулон", size: "22x16", sheetsPerUnit: "2" },
    { article: "TEST02.A0002", store: "1", machine: "УФ планшет", printExtension: "U3",
      name: "Учебный бокс", size: "40x12", sheetsPerUnit: "1" },
  ];
  const outbound = [];
  async function fetcher(url, init) {
    assert.equal(url, assembly + catalogPath);
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { market: "OZON", articles: base.lines.map(line => line.article), includePhotos: true, includeProductDetails: true });
    const at = init.headers["x-assembly-v2-at"], nonce = init.headers["x-assembly-v2-nonce"];
    assert.match(at, /^\d{13}$/);
    assert.match(nonce, /^[a-f0-9-]{36}$/i);
    const bodyHash = createHash("sha256").update(init.body).digest("hex");
    assert.equal(init.headers["x-assembly-v2-signature"],
      createHmac("sha256", assemblySecret).update(JSON.stringify([1, "POST", catalogPath, at, nonce, bodyHash])).digest("hex"));
    outbound.push({ url, body });
    return Response.json({ ok: true, productDetailsVersion: 1, entries: catalog });
  }
  const api = (request, envOverrides) => cloudApi(request, { ...env, ...envOverrides }, undefined, { fetcher });
  const ownerRequest = (path, input, acting = true) => new Request(origin + path, {
    method: input ? "POST" : "GET",
    headers: { ...(acting ? { "oai-authenticated-user-id": owner } : {}),
      ...(input ? { origin, "content-type": "application/json" } : {}),
    },
    ...(input ? { body: JSON.stringify(input) } : {}),
  });
  const open = (path, input) => api(ownerRequest(path, input));
  const signed = (path, secret = feedSecret) => {
    const at = String(Date.now()), nonce = randomUUID();
    return api(new Request(origin + path, { headers: {
      "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
      "x-assembly-v2-signature": feedSignature(secret, { path, at, nonce }),
    } }));
  };
  return { db, api, ownerRequest, open, signed, outbound, catalog };
}

async function body(response, status = 200) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
}

test("the current UI API creates and splits a real local supply, with no Google credentials or requests", async t => {
  const { db, api, ownerRequest, open, signed, outbound } = setup(t);
  const previewPath = "/api/roll-supplies/preview";
  const writePath = "/api/roll-supplies";
  await body(await api(ownerRequest(previewPath, base, false)), 401);
  await body(await open(writePath, base), 409);
  assert.equal(outbound.length, 0, "invalid and unsigned requests cannot query the catalog");
  const initial = await body(await open("/api/printing"));
  assert.deepEqual(initial.supplies, []);
  const { preview } = await body(await open(previewPath, base));
  assert.equal(preview.acceptedRows, 2);
  assert.deepEqual(preview.lines[0].rounding.choices.map(choice => [choice.direction, choice.quantity]), [
    ["down", 10], ["up", 20],
  ]);
  const input = { ...base, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }] };
  await body(await open(writePath, { ...base, previewId: preview.id }), 409);
  const { operation } = await body(await open(writePath, input));
  assert.equal(operation.status, "verified");
  assert.deepEqual(await body(await open(writePath, input)), { ok: true, operation });
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-production-supply'").get().count, 1);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM assembly_v2_supply_deliveries").get().count, 0);
  const status = await body(await open("/api/roll-supplies/status"));
  assert.equal(status.production.available, true);
  assert.equal(status.production.operations.length, 1);
  const snapshot = validateApi(await body(await open("/api/printing?refresh=1")), "printing");
  assert.deepEqual(snapshot.supplies.map(row => [row.article, row.quantity, row.sourceId]), [
    ["TEST01.A0001", 20, "roll-printing"], ["TEST02.A0002", 20, "box-printing"],
  ]);
  const feed = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(feed.activeShipmentIds, [operation.shipmentId]);
  assert.equal(feed.supplies[0].locked, true);
  assert.equal(feed.supplies[0].createdAt, operation.updatedAt);
  assert.equal(feed.supplies[0].positions.length, 2);
  for (const order of snapshot.supplies) {
    const department = order.sourceId.split("-")[0];
    const endpoint = "/api/printing-workspace-feed?department=" + department;
    const queue = await body(await signed(endpoint + "&since=" + importAt));
    assert.equal(queue.supplies.length, 1);
    const [item] = queue.supplies;
    assert.equal(item.id, `${order.spreadsheetId}:${order.sheetId}`);
    assert.equal(item.sourceUrl, "");
    const { rows } = await body(await signed(endpoint + "&supply=" + item.id + "&revision=" + queue.sourceRevision));
    assert.deepEqual(rows.map(row => [row.id, row.article, row.plan, row.printed, row.cut, row.url]),
      [[`${order.uid}:${order.row}`, order.article, 20, 0, 0, ""]]);
    assert.ok(rows[0].areaPerPiece > 0);
  }
  assert.ok(outbound.length >= 2);
  assert.ok(outbound.every(entry => entry.url === assembly + catalogPath));
  for (const endpoint of ["/api/printing-workspace-write", "/api/assembly-v2/refresh", "/api/assembly-v2/stock-catalog-sync"]) {
    const blocked = await body(await open(endpoint, {}), 503);
    assert.equal(blocked.error, "local_production_route_unavailable");
  }
  const future = Date.now() + 600_000;
  const path = "/api/assembly-v2/feed", at = String(future), nonce = randomUUID();
  const later = new CloudStore(db, { now: () => future });
  const retried = await body(await assemblyV2Feed(new Request(origin + path, { headers: {
    "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
    "x-assembly-v2-signature": feedSignature(feedSecret, { path, at, nonce }),
  } }), { RITM_LOCAL_D1_PRODUCTION: "true", RITM_ZZZ_SUPPLY_SECRET: feedSecret }, later));
  assert.ok(future - retried.sourceRevision < 60_000);
  assert.equal(Date.parse(retried.sourceAt), retried.sourceRevision);
  assert.equal(retried.supplies[0].createdAt, operation.updatedAt);
});

test("catalog changes after preview and unsupported local actions never write a shipment", async t => {
  const { db, open, catalog } = setup(t);
  const next = { ...base, operationId: randomUUID() };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  catalog[0].rollMultiplicity = "4";
  const error = await body(await open("/api/roll-supplies", {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "down" }],
  }), 409);
  assert.equal(error.error, "production_routing_changed");
  await body(await open("/api/roll-supplies", { action: "append" }), 409);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-production-supply'").get().count, 0);
});

test("native Printing totals update the Main report after local create and correction", async t => {
  const { api, ownerRequest, open } = setup(t);
  const print = new LocalD1();
  t.after(() => print.close());
  print.db.exec(`
    CREATE TABLE printing_import(singleton INTEGER PRIMARY KEY, ready INTEGER NOT NULL);
    CREATE TABLE printing_supplies(id TEXT PRIMARY KEY, department TEXT NOT NULL);
    CREATE TABLE printing_positions(supply_id TEXT, row_id TEXT, payload TEXT, plan REAL, printed REAL,
      cut REAL, cut_available REAL, revision INTEGER, PRIMARY KEY(supply_id,row_id));
    INSERT INTO printing_import VALUES (1,1);
  `);
  const service = localPrintingStateService(async () => print);
  const env = { RITM_LOCAL_PRINTING_STATE: { fetch: url => service(new Request(url)) } };
  const read = path => api(ownerRequest(path), env).then(response => body(response));
  const next = { ...base, operationId: randomUUID(), lockAfterCreate: false };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  await body(await open("/api/roll-supplies", {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }],
  }));
  const initial = await read("/api/printing");
  assert.equal(initial.localPrinting.state, "ready");
  assert.equal(initial.localPrinting.missing, 2);
  const [row] = initial.supplies;
  assert.equal(row.printProgress, null);
  const group = row.printingSupplyId, position = row.printingPositionId;
  print.db.prepare("INSERT INTO printing_supplies VALUES (?,'roll')").run(group);
  print.db.prepare("INSERT INTO printing_positions VALUES (?,?,?,20,18,12,6,1)")
    .run(group, position, JSON.stringify({ article: row.article, rawUid: row.rawUid }));
  const changed = await read("/api/printing");
  assert.equal(changed.localPrinting.applied, 1);
  assert.equal(changed.localPrinting.missing, 1);
  assert.deepEqual(changed.supplies.slice(0, 1).map(r => [r.printProgress, r.cutProgress]), [[18, 12]]);
  const before = await read("/api/printing/revision");
  print.db.prepare("UPDATE printing_positions SET cut=0,cut_available=18,revision=2 WHERE supply_id=? AND row_id=?")
    .run(group, position);
  const after = await read("/api/printing/revision");
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual((await read("/api/printing")).supplies.slice(0, 1).map(r => [r.printProgress, r.cutProgress]), [[18, 0]]);
  assert.equal((await service(new Request("https://ritm-print-state.internal/positions", { method: "POST" }))).status, 404);
});

test("the report applies signed Assembly work to a new local shipment once on an empty journal baseline", async t => {
  const { api, open, signed } = setup(t);
  const next = { ...base, operationId: randomUUID(), lockAfterCreate: false };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  const { operation } = await body(await open("/api/roll-supplies", {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }],
  }));
  const feed = await body(await signed("/api/assembly-v2/feed"));
  const position = feed.supplies[0].positions.find(row => row.sku === "TEST01.A0001");
  const id = "av2:" + randomUUID();
  const route = "/api/assembly-v2/events";
  const payload = JSON.stringify({ format: "assembly-v2-events", version: 1, events: [{
    kind: "work", id, eventId: id, shipmentId: operation.shipmentId, positionId: position.positionId,
    sku: position.sku, employeeId: "fixture-worker", employee: "Учебный сборщик", operation: "packing", qty: 3,
    norm: 30, coefficient: 0.1, createdAt: new Date().toISOString(),
  }] });
  for (let replay = 0; replay < 2; replay++) {
    const at = String(Date.now()), nonce = randomUUID();
    const response = await api(new Request(origin + route, { method: "POST", body: payload, headers: {
      "content-type": "application/json", "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
      "x-assembly-v2-signature": eventSignature(assemblySecret, { path: route, at, nonce, body: payload }),
    } }));
    assert.deepEqual((await body(response)).acceptedIds, [id]);
  }
  const report = await body(await open("/api/printing"));
  assert.deepEqual(report.supplies.map(row => [row.article, row.packed]), [["TEST01.A0001", 3], ["TEST02.A0002", 0]]);
  assert.equal(report.assemblyV2.events, 1);
});
