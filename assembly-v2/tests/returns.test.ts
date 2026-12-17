import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openDatabase } from "../server/local-db";
import { returnsApi } from "../server/returns";
import { catalogList } from "../server/catalog-store";
import { moscowDay, returnCard, returnQuery, type ReturnCommand, type ReturnState } from "../shared/returns";
import { warehouseWorkbook } from "../src/exports/excel";

async function setup(t: TestContext) {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  db.sqlite.exec(`INSERT INTO av2_catalog_imports VALUES('test','{}','active','now','test');
    INSERT INTO av2_meta(id,revision,active_catalog_id) VALUES(1,1,'test')
    ON CONFLICT(id) DO UPDATE SET active_catalog_id='test'`);
  for (const market of ["WB", "OZON"]) {
    const sku = "KS0002.A7665" + (market === "WB" ? "" : "(OZ)");
    const id = JSON.stringify([market, "1", sku]);
    const entry = {
      id,
      sku,
      market,
      store: "1",
      name: "Наклейки",
      barcode: market === "WB" ? "123450001" : "OZN123456789",
      sheetsPerUnit: "3",
      size: "22x16",
      packaging: "П.17х22",
      photoId: null,
      issues: [],
      aliases: [sku],
      rows: [],
    };
    db.sqlite
      .prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)")
      .run(id, "test", id, market, "1", sku, sku, "", 0, JSON.stringify(entry));
  }
  const catalog = await catalogList(db.store, new URL("https://zzz/api/catalog?q=KS0002.A7665"));
  const [wb, oz] = catalog.items.map(returnCard);
  const api = (s: string, body?: ReturnCommand, role: "manager" | "collector" = "collector") =>
    returnsApi(
      new Request(
        "https://zzz/api/returns" + s,
        body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {},
      ),
      db.store,
      role,
      "workplace",
    );
  const post = (patch: Partial<ReturnCommand> = {}) =>
    api("", {
      requestId: crypto.randomUUID(),
      employee: "Даша",
      action: "accept",
      carton: null,
      version: 0,
      card: wb,
      code: wb.sku,
      checked: [1, 2, 3],
      labelled: true,
      ...patch,
    });
  const read = async (name = "Даша"): Promise<ReturnState> => {
    const response = await api(name ? "?employee=" + name : "", undefined, name ? "collector" : "manager");
    assert.equal(response.status, 200);
    return response.json();
  };
  return { api, read, post, wb, oz, db };
}

test("Returns read-only start, two employees, mixed boxes, exact-once packing and warehouse XLSX", async (t) => {
  const { api, post, read, oz, db } = await setup(t);
  assert.deepEqual(await read(), { boxes: [], lines: [] });
  assert.equal((await api("")).status, 403);
  assert.equal((await api("?employee=Ира")).status, 409);
  assert.equal(
    db.sqlite.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'av2_return_%'").get()?.n,
    0,
  );
  const id = crypto.randomUUID();
  const concurrent = await Promise.all([post({ requestId: id }), post({ requestId: id })]);
  assert.deepEqual(
    concurrent.map((response) => response.status),
    [200, 200],
  );
  assert.equal((await post({ employee: "Карина" })).status, 200);
  assert.equal((await read()).boxes[0].label, "ВОЗ1");
  assert.equal((await read("Карина")).boxes[0].label, "ВОЗ2");
  assert.equal((await read("")).boxes.length, 0);
  assert.equal((await post({ card: oz, version: 1, carton: 1 })).status, 200);
  assert.equal((await post({ version: 1, carton: 1 })).status, 409);
  assert.equal((await post({ version: 2, carton: 1, employee: "Карина" })).status, 409);
  assert.equal((await post({ action: "close", card: null, version: 2, carton: 1, checked: [] })).status, 200);
  assert.equal((await post({ version: 2, carton: 1 })).status, 409);
  const { boxes } = await read("");
  assert.equal(boxes.length, 1);
  assert.deepEqual([boxes[0].qty, boxes[0].state, boxes[0].mixed], [2, "closed", true]);
  const book = warehouseWorkbook(boxes, new Date().toISOString());
  assert.equal(book.getWorksheet("Складские короба")?.getCell("E2").value, 2);
  assert.equal(book.getWorksheet("Состав")?.getCell("D3").value, "KS0002.A7665");
  assert.equal(book.getWorksheet("Состав")?.getCell("G3").value, "Даша");
  assert.equal((await post()).status, 200);
  assert.equal((await read()).boxes[0].label, "ВОЗ3");
  for (const table of ["av2_work", "av2_cartons", "av2_warehouse_receipts"])
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM " + table).get()?.n, 0);
});

test("Returns reject stale cards, partial or unlabelled goods and keep issues out of stock", async (t) => {
  const { post, read, wb } = await setup(t);
  for (const patch of [
    { checked: [1, 2] },
    { checked: [1, 2, 2] },
    { labelled: false },
    { card: { ...wb, sheetsPerUnit: "1" } },
    { card: { ...wb, barcode: "0000000" } },
    { card: null },
  ])
    assert.equal((await post(patch)).status, 409);
  const requestId = crypto.randomUUID();
  assert.equal((await post({ action: "defect", requestId })).status, 200);
  assert.equal((await post({ action: "review", requestId })).status, 409);
  assert.equal((await post({ action: "incomplete", checked: [2] })).status, 200);
  assert.equal((await post({ action: "review", code: "UNKNOWN", card: null, checked: [] })).status, 200);
  const { lines, boxes } = await read();
  assert.equal(boxes.length, 0);
  assert.equal(lines.length, 3);
  assert.equal(lines.find((row) => row.action === "incomplete")?.missing, "1, 3");
  assert.equal(lines.find((row) => row.action === "review")?.sku, "UNKNOWN");
  assert.equal((await read("Карина")).lines.length, 0);
});

test("Returns distinguish individual sheet markings, Ozon codes and Moscow date", () => {
  assert.equal(returnQuery("1/3-KS0002.A7665-П17x22"), "KS0002.A7665");
  assert.equal(returnQuery(" 2/2 - ks0006.a6844-П17х22 "), "KS0006.A6844");
  assert.equal(returnQuery("KS0002.A7665(OZ)"), "KS0002.A7665(OZ)");
  assert.equal(moscowDay(Date.parse("2026-12-17T21:00:00Z")), "2026-12-18");
});
