import assert from "node:assert/strict";
import test from "node:test";
import { emptyCatalogProduct, mediaPath } from "../shared/catalog-editor";
import { labelsApi } from "../server/labels-api";
import { openDatabase } from "../server/local-db";
import { enqueueWarehouseWork } from "../server/ritm-outbox";
import { readRitmWarehousePage } from "../server/ritm-warehouse";
import { readWorkHistory } from "../server/work-history";
import { bootstrap } from "./fixtures";

test("mixed stock keeps source scopes in bridge, labels, work history and catalog updates", async (t) => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const { employee, cmd } = await bootstrap(db);
  const at = "2026-12-09T12:00:00.000Z";
  const sku = "MIXED-STOCK.A0001";
  const importId = "mixed-stock-catalog";
  const wbLabel = "a".repeat(64);
  const ozonLabel = "b".repeat(64);
  const product = (market: "WB" | "OZON", store: string, labelSha: string) => ({
    ...emptyCatalogProduct(),
    id: JSON.stringify([market, store, sku]), market, store, sku, aliases: [sku],
    name: `Карточка ${market}`, barcode: market === "WB" ? "000000000001" : "OZN0000000002",
    labelSha, unitsPerBox: null, editRevision: 1, rows: [], updatedAt: at,
  });
  db.sqlite.prepare("insert into av2_catalog_imports values(?,?,?,?,?)").run(importId, "{}", "active", at, "test");
  db.sqlite.prepare("update av2_meta set active_catalog_id=? where id=1").run(importId);
  const addMedia = db.sqlite.prepare("insert into av2_catalog_media(sha256,mime_type,bytes,created_at) values(?,'image/png',1,?)");
  const addProduct = db.sqlite.prepare("insert into av2_catalog_products values(?,?,?,?,?,?,?,?,?,?,?)");
  const ozon = product("OZON", "2", ozonLabel);
  for (const card of [product("WB", "1", wbLabel), ozon]) {
    addMedia.run(card.labelSha, at);
    addProduct.run(card.id, card.market, card.store, card.sku, card.sku, "", 0, JSON.stringify(card), 1, "test", at);
  }

  db.sqlite.prepare(`insert into av2_warehouse_cartons(id,label,market,store,state,created_at)
    values('mixed','1скл1','WB','1','open',?)`).run(at);
  const addReceipt = db.sqlite.prepare(`insert into av2_warehouse_receipts
    (id,carton_id,sku,name,search,qty,employee_id,employee,supply,comment,actor,created_at,market,store,voided_at,void_reason)
    values(?,'mixed',?,?,?,?,?,?,'На склад','','test',?,?,?,?,?)`);
  addReceipt.run("legacy", sku, "Старая запись WB", sku, 3, employee.id, employee.name, at, null, null, null, null);
  addReceipt.run("ozon-first", sku, "Приёмка Ozon", sku, 5, employee.id, employee.name, at, "OZON", "2", null, null);
  addReceipt.run("ozon-second", sku, "Приёмка Ozon", sku, 7, employee.id, employee.name, at, "OZON", "2", null, null);
  addReceipt.run("ozon-void", sku, "Аннулированная запись", sku, 4, employee.id, employee.name, at, "OZON", "2", at, "Отмена");
  const addWork = db.sqlite.prepare(`insert into av2_warehouse_work(id,receipt_id,product_type,norm,coefficient,created_at,actor)
    values(?,?,'Наклейки','100','0.05',?,'test')`);
  addWork.run("work-wb", "legacy", at);
  addWork.run("work-ozon", "ozon-first", at);
  await db.store.batch([enqueueWarehouseWork("work-wb", at), enqueueWarehouseWork("work-ozon", at)]);
  const events = db.sqlite.prepare("select payload from av2_ritm_work_outbox order by id").all()
    .map(row => JSON.parse(String(row.payload)));
  assert.deepEqual(events.map(event => [event.market, event.store, event.qty]), [["OZON", "2", 5], ["WB", "1", 3]]);

  const warehouse = await readRitmWarehousePage(db.store, new URL("https://assembly.test/api/ritm/warehouse?kind=warehouse"));
  const [carton] = warehouse.cartons;
  assert.deepEqual([carton.market, carton.store, carton.quantity], ["WB", "1", 15]);
  assert.deepEqual(carton.contents.map(item => [item.market, item.store, item.article, item.quantity]),
    [["WB", "1", sku, 3], ["OZON", "2", sku, 12]]);
  const removed = carton.history.find(entry => entry.action === "remove");
  assert.deepEqual(removed && { market: "market" in removed ? removed.market : undefined,
    store: "store" in removed ? removed.store : undefined, reason: removed.reason },
  { market: "OZON", store: "2", reason: "Отмена" });

  const history = await readWorkHistory(db.store, new URL("https://assembly.test/api/work-history"));
  assert.deepEqual(history.items.map(row => row.supply).sort(), ["На склад · OZON · Магазин 2", "На склад · WB · Магазин 1"]);
  for (const [id, market, labelSha] of [["legacy", "WB", wbLabel], ["ozon-first", "OZON", ozonLabel]]) {
    const response = await labelsApi(new Request(`https://assembly.test/api/labels?receipt=${id}`), db.store, undefined, "collector", "test");
    assert.equal(response.status, 200);
    const { items: [label] } = await response.json();
    assert.deepEqual([label.market, label.imageUrl], [market, mediaPath(labelSha)]);
  }

  await cmd("catalog.save", { id: ozon.id, importId, revision: 1, product: { ...ozon, name: "Новая карточка Ozon" } });
  const rows = db.sqlite.prepare("select id,name from av2_warehouse_receipts order by id").all();
  assert.deepEqual(rows.map(row => [row.id, row.name]), [
    ["legacy", "Старая запись WB"], ["ozon-first", "Новая карточка Ozon"], ["ozon-second", "Новая карточка Ozon"],
    ["ozon-void", "Аннулированная запись"],
  ]);
});
