import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { indexOrders } from "../worker/printing.js";
import { eventSignature } from "../worker/cloud/assemblyV2Events.js";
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
