import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { openDatabase } from "../server/local-db";
import { returnsApi } from "../server/returns";
import { catalogList, catalogReturnIdentifierConflicts, searchReturnCatalog, searchReturnCatalogBatch, searchReturnMarkets } from "../server/catalog-store";
import { maxReturnBatchArticles, maxReturnBatchQueryLength, maxReturnQty, moscowDay, returnBatchQueries, returnBarcodeChoices, returnCard, returnQuery,
  type ReturnBatchCommand, type ReturnBatchSearch, type ReturnCommand, type ReturnEmployee, type ReturnState } from "../shared/returns";
import { warehouseWorkbook } from "../src/exports/excel";
import worker, { type Env } from "../server/worker";

async function setup(t: TestContext, { ozonSheets = "3" } = {}) {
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
      sheetsPerUnit: market === "OZON" ? ozonSheets : "3",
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
  const api = (s: string, body?: ReturnCommand | ReturnBatchCommand, role: "manager" | "collector" = "collector",
    assigned?: ReturnEmployee, store = db.store) =>
    returnsApi(
      new Request(
        "https://zzz/api/returns" + s,
        body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {},
      ),
      store,
      role,
      "workplace",
      assigned,
    );
  const post = (patch: Partial<ReturnCommand> = {}, assigned?: ReturnEmployee) =>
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
    }, "collector", assigned);
  const read = async (name = "Даша"): Promise<ReturnState> => {
    const response = await api(name ? "?employee=" + name : "", undefined, name ? "collector" : "manager");
    assert.equal(response.status, 200);
    return response.json();
  };
  return { api, read, post, wb, oz, db };
}

test("Возвраты принимают вместе товары с числом листов и без него, учитывают все штуки и безопасно повторяют запрос", async (t) => {
  const { api, db, oz, post, read, wb } = await setup(t, { ozonSheets: "" });
  const altBarcode = "123450002";
  wb.wbExport = { id: "23456789", barcodes: [wb.barcode, altBarcode] };
  db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,'$.wbExport',json(?)) where entry_id=?")
    .run(JSON.stringify(wb.wbExport), wb.id);
  const batch: ReturnBatchCommand = {
    action: "accept-batch", requestId: crypto.randomUUID(), employee: "Даша", carton: null, version: 0,
    boxName: "Смена", complete: true, labelled: true,
    items: [{ card: wb, qty: 2 }, { card: oz, qty: 3 }, { card: { ...wb, barcode: altBarcode }, qty: 1 }],
  };
  const submit = (body: ReturnBatchCommand, assigned: ReturnEmployee = "Даша") => api("", body, "collector", assigned);
  assert.equal((await submit({ ...batch, employee: "Карина" })).status, 403);
  assert.deepEqual((await Promise.all([submit(batch), submit(batch)])).map(r => r.status), [200, 200]);
  const [box] = (await read()).boxes;
  assert.deepEqual([box.id, box.label, box.qty, box.version], ["1", "ВОЗ1 · Смена", 6, 6]);
  assert.deepEqual(Object.fromEntries(box.items.map(({ barcode, qty }) => [barcode, qty])), {
    [wb.barcode]: 2, [oz.barcode]: 3, [altBarcode]: 1,
  });
  assert.deepEqual((await read("Карина")).boxes, []);
  assert.equal((await submit({ ...batch, items: [{ card: wb, qty: 4 }] })).status, 409);

  const append = { ...batch, requestId: crypto.randomUUID(), carton: 1, version: 6, boxName: undefined,
    items: [{ card: oz, qty: 2 }] };
  assert.equal((await submit({ ...append, employee: "Карина" }, "Карина")).status, 409);
  assert.equal((await submit({ ...append, version: 5 })).status, 409);
  assert.equal((await submit(append)).status, 200);
  assert.equal((await submit(append)).status, 200);
  const current = (await read()).boxes[0];
  assert.deepEqual([current.qty, current.version], [8, 8]);
  const ozItem = current.items.find(({ market }) => market === "OZON")!;
  assert.equal(ozItem.id, batch.requestId + ":3");
  assert.equal(ozItem.qty, 5);
  assert.equal((await post({
    action: "remove-items", carton: 1, version: 8, card: null, code: "", checked: [], labelled: false,
    previousClosedAt: null, itemIds: [ozItem.id], removeQty: 1,
  }, "Даша")).status, 200);
  assert.equal((await post({ action: "close", carton: 1, version: 9, card: null, checked: [] }, "Даша")).status, 200);
  const boxes = (await read("")).boxes;
  assert.equal(boxes[0].qty, 7);
  assert.equal((await read()).lines.reduce((sum, { qty }) => sum + qty, 0), 7);
  const book = warehouseWorkbook(boxes, new Date().toISOString());
  assert.equal(book.getWorksheet("Параметры")?.getCell("B4").value, 7);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM av2_return_events WHERE action='accept'").get()!.n, 8);
});

test("Групповая приёмка целиком отклоняется без комплектности, этикеток, свежих карточек или допустимого количества", async (t) => {
  const { api, db, oz, read, wb } = await setup(t);
  const batch: ReturnBatchCommand = {
    action: "accept-batch", requestId: crypto.randomUUID(), employee: "Даша", carton: null, version: 0,
    complete: true, labelled: true, items: [{ card: wb, qty: 2 }, { card: oz, qty: 3 }],
  };
  for (const patch of [
    { complete: false }, { labelled: false }, { items: [] },
    { items: Array.from({ length: maxReturnBatchArticles + 1 }, () => ({ card: wb, qty: 1 })) },
    { items: [{ card: wb, qty: maxReturnQty }, { card: oz, qty: 1 }] },
    { items: [{ card: wb, qty: 2 }, { card: oz, qty: 1.5 }] },
    { items: [{ card: wb, qty: 2 }, { card: { ...oz, sheetsPerUnit: "4" }, qty: 3 }] },
    { items: [{ card: wb, qty: 2 }, { card: { ...oz, barcode: "999" }, qty: 3 }] },
  ]) {
    assert.equal((await api("", { ...batch, ...patch }, "collector", "Даша")).status, 409);
  }
  const updateOz = db.sqlite.prepare("UPDATE av2_catalog_entries SET data=json_set(data,?,?) WHERE entry_id=?");
  updateOz.run("$.barcode", "", oz.id);
  assert.equal((await api("", { ...batch, items: [batch.items[0], { card: { ...oz, barcode: "" }, qty: 3 }] },
    "collector", "Даша")).status, 409);
  updateOz.run("$.barcode", oz.barcode, oz.id);
  assert.equal(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='av2_return_boxes'").get(), undefined);

  // Change the second card after verification, just before the transaction that creates the carton and its receipts.
  const racingStore: typeof db.store = {
    ...db.store,
    batch: async statements => {
      if (statements.some(statement => statement.sql.includes("WITH RECURSIVE items(")))
        updateOz.run("$.sheetsPerUnit", "4", oz.id);
      return db.store.batch(statements);
    },
  };
  const conflict = await api("", batch, "collector", "Даша", racingStore);
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /Карточки изменились/);
  assert.deepEqual(await read(), { boxes: [], lines: [] });
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM av2_return_boxes").get()!.n, 0);
  updateOz.run("$.sheetsPerUnit", oz.sheetsPerUnit, oz.id);
  assert.equal((await api("", batch, "collector", "Даша")).status, 200);
  assert.equal((await read()).boxes[0].qty, 5);
});

test("Одиночная приёмка товара без числа листов считает изделия и проверяет этикетку", async (t) => {
  const { db, oz, post, read } = await setup(t, { ozonSheets: "" });
  const receipt = { card: oz, checked: [], qty: 2, requestId: crypto.randomUUID() };
  assert.equal((await post({ ...receipt, labelled: false })).status, 409);
  assert.equal((await post({ ...receipt, checked: [1] })).status, 409);
  assert.equal((await post(receipt)).status, 200);
  assert.equal((await post(receipt)).status, 200);
  const { boxes, lines } = await read();
  assert.deepEqual(boxes[0].items.map(({ sku, barcode, qty }) => ({ sku, barcode, qty })),
    [{ sku: oz.sku, barcode: oz.barcode, qty: 2 }]);
  assert.equal(lines[0].qty, 2);
  const saved = db.sqlite.prepare("SELECT json_extract(card,'$.sheetsPerUnit') sheets FROM av2_return_events WHERE request_id=?")
    .get(receipt.requestId);
  assert.equal(saved?.sheets, "");
});

test("Количество в возвратах учитывается один раз в коробе, выработке и Excel", async (t) => {
  const { post, read } = await setup(t);
  for (const qty of [0, -2, 1.1, 1000, NaN, "2", null]) {
    assert.equal((await post({ qty: qty as number })).status, 409);
  }
  const requestId = crypto.randomUUID();
  const batch = { qty: 5, requestId };
  assert.deepEqual(
    (await Promise.all([post(batch), post(batch)])).map((r) => r.status),
    [200, 200],
  );
  assert.equal((await post({ ...batch, qty: 4 })).status, 409);
  assert.equal((await post({ qty: 3, carton: 1, version: 4 })).status, 409);
  assert.equal((await post({ qty: 3, carton: 1, version: 5 })).status, 200);
  assert.equal((await post({ carton: 1, version: 8 })).status, 200);
  assert.equal((await post({ action: "defect", qty: 4 })).status, 200);
  assert.equal((await post({ action: "incomplete", qty: 2, checked: [1] })).status, 200);
  const { boxes, lines } = await read();
  assert.deepEqual([boxes[0].version, boxes[0].qty, boxes[0].items[0].qty], [9, 9, 9]);
  assert.deepEqual(Object.fromEntries(lines.map((l) => [l.action, l.qty])), {
    accept: 9,
    defect: 4,
    incomplete: 2,
  });
  assert.equal((await post({ action: "close", card: null, checked: [], version: 9, carton: 1 })).status, 200);
  const book = warehouseWorkbook((await read("")).boxes, new Date().toISOString());
  assert.equal(book.getWorksheet("Состав")?.getCell("F2").value, 9);
  assert.equal(book.getWorksheet("Параметры")?.getCell("B4").value, 9);
});

test("Названия коробов возвратов сохраняются в выработке и Excel вместе с номером ВОЗ", async (t) => {
  const { db, post, read } = await setup(t);
  assert.equal((await post({ employee: "Карина" })).status, 200);
  assert.equal((await read("Карина")).boxes[0].label, "ВОЗ1");
  assert.equal(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='av2_return_box_names'").get(), undefined);

  assert.equal((await post({ boxName: "Две\nстроки" })).status, 409);
  assert.equal((await post({ boxName: "а".repeat(65) })).status, 409);
  assert.deepEqual((await read()).boxes, []);
  const create = { requestId: crypto.randomUUID(), boxName: "  Магниты  ", qty: 3 };
  assert.equal((await post(create)).status, 200);
  assert.equal((await post(create)).status, 200);
  assert.equal((await post({ ...create, boxName: "Другой короб" })).status, 409);
  const [box] = (await read()).boxes;
  assert.deepEqual([box.id, box.label, box.qty], ["2", "ВОЗ2 · Магниты", 3]);
  assert.equal((await read("Карина")).boxes[0].label, "ВОЗ1");

  const rename = {
    action: "rename", carton: 2, version: 3, card: null, checked: [], code: "",
    requestId: crypto.randomUUID(), previousBoxName: "Магниты", boxName: "Проверено · смена 1",
  } as const;
  const renameCommand = { ...rename, checked: [] };
  assert.equal((await post({ ...renameCommand, employee: "Карина" })).status, 409);
  assert.equal((await post(renameCommand)).status, 200);
  assert.equal((await post(renameCommand)).status, 200);
  assert.equal((await post({ ...renameCommand, requestId: crypto.randomUUID() })).status, 409);

  const label = "ВОЗ2 · Проверено · смена 1";
  assert.deepEqual((await read()).lines.map(({ action, qty, cartonLabel }) => [action, qty, cartonLabel]), [
    ["accept", 3, label],
  ]);
  assert.equal((await post({ action: "close", card: null, checked: [], version: 3, carton: 2 })).status, 200);
  assert.equal((await post({
    ...renameCommand, requestId: crypto.randomUUID(), previousBoxName: "Проверено · смена 1", boxName: "После закрытия",
  })).status, 409);
  const book = warehouseWorkbook((await read("")).boxes, new Date().toISOString());
  for (const sheet of ["Складские короба", "Состав"]) {
    assert.equal(book.getWorksheet(sheet)?.getCell("A2").value, label);
  }
});

test("Убираются только выбранные позиции своего короба, повтор безопасен и версия короба растёт", async (t) => {
  const { db, post, read, wb, oz } = await setup(t);
  assert.equal((await post({ qty: 2 })).status, 200);
  const [before] = (await read()).boxes;
  assert.equal((await post({ qty: 3, carton: 1, version: 2, card: oz, code: oz.sku })).status, 200);
  const [box] = (await read()).boxes;
  const wbRow = box.items.find(({ market }) => market === "WB")!;
  const ozRow = box.items.find(({ market }) => market === "OZON")!;
  assert.equal(wbRow.id, before.items[0].id);
  assert.equal(wbRow.barcode, wb.barcode);
  const remove: Partial<ReturnCommand> = {
    requestId: crypto.randomUUID(), action: "remove-items", carton: 1, version: 5, itemIds: [ozRow.id],
    previousClosedAt: null, card: null, code: "", checked: [], labelled: false,
  };
  assert.equal((await post(remove)).status, 403);
  assert.equal((await post(remove, "Карина")).status, 403);
  assert.equal((await post({ ...remove, employee: "Карина" }, "Карина")).status, 409);
  assert.equal((await post({ ...remove, itemIds: [ozRow.id, crypto.randomUUID()] }, "Даша")).status, 409);
  assert.deepEqual((await read()).boxes, [box]);
  assert.deepEqual((await Promise.all([post(remove, "Даша"), post(remove, "Даша")])).map(({ status }) => status), [200, 200]);
  assert.equal((await post({ ...remove, itemIds: [wbRow.id] }, "Даша")).status, 409);
  const corrected = await read();
  assert.deepEqual([corrected.boxes[0].version, corrected.boxes[0].qty], [6, 2]);
  assert.deepEqual(corrected.boxes[0].items, [wbRow]);
  assert.deepEqual(corrected.lines.map(({ action, sku, qty }) => [action, sku, qty]), [["accept", wb.sku, 2]]);
  assert.equal((await post({ qty: 3, carton: 1, version: 6 })).status, 200);
  assert.equal((await post({ carton: 1, version: 5 })).status, 409);
  const [newBox] = (await read()).boxes;
  assert.deepEqual([newBox.version, newBox.qty, newBox.items[0].id], [9, 5, wbRow.id]);
  assert.deepEqual(db.sqlite.prepare("SELECT action, count(*) count FROM av2_return_events GROUP BY action ORDER BY action").all()
    .map(({ action, count }) => [action, count]), [["accept", 8], ["remove-items", 1]]);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM av2_return_cancellations").get()!.n, 3);
});

test("Закрытый короб меняется по актуальному состоянию и пустые короба ВОЗ уходят из Excel", async (t) => {
  const { db, post, read, wb } = await setup(t);
  const alternate = "123450002";
  const wbExport = { id: "235004561", barcodes: [wb.barcode, alternate] };
  db.sqlite.prepare("UPDATE av2_catalog_entries SET data=json_set(data,'$.wbExport',json(?)) WHERE entry_id=?")
    .run(JSON.stringify(wbExport), wb.id);
  const first = { ...wb, wbExport };
  assert.equal((await post({ card: first, qty: 2 })).status, 200);
  assert.equal((await post({ card: { ...first, barcode: alternate }, carton: 1, version: 2 })).status, 200);
  assert.equal((await post({ action: "close", card: null, checked: [], code: "", version: 3, carton: 1 })).status, 200);
  const [closed] = (await read()).boxes;
  assert.deepEqual(new Set(closed.items.map(({ barcode }) => barcode)), new Set([wb.barcode, alternate]));
  const remove: Partial<ReturnCommand> = {
    action: "remove-items", carton: 1, version: 3, card: null, code: "", checked: [], labelled: false,
    previousClosedAt: closed.closedAt, itemIds: [closed.items.find(({ barcode }) => barcode === alternate)!.id],
  };
  assert.equal((await post({ ...remove, previousClosedAt: null }, "Даша")).status, 409);
  assert.equal((await post(remove, "Даша")).status, 200);
  const [corrected] = (await read("")).boxes;
  assert.deepEqual([corrected.closedAt, corrected.qty, corrected.items[0].barcode], [closed.closedAt, 2, wb.barcode]);
  assert.equal(warehouseWorkbook([corrected], new Date().toISOString()).getWorksheet("Состав")?.getCell("F2").value, 2);
  const removeBox: Partial<ReturnCommand> = { ...remove, action: "remove-box", itemIds: undefined, version: corrected.version };
  assert.equal((await post(removeBox, "Даша")).status, 200);
  assert.deepEqual((await read("")).boxes, []);
  assert.equal(db.sqlite.prepare("SELECT closed_at FROM av2_return_boxes WHERE number=1").get()!.closed_at, closed.closedAt);

  assert.equal((await post({ card: first })).status, 200);
  const [open] = (await read()).boxes;
  assert.equal((await post({ ...removeBox, action: "remove-items", carton: Number(open.id), version: open.version,
    previousClosedAt: null, itemIds: [open.items[0].id] }, "Даша")).status, 200);
  assert.deepEqual((await read()).boxes, []);
  assert.equal((await post({ card: first })).status, 200);
  assert.equal((await read()).boxes[0].label, "ВОЗ3");
});

test("Частичное удаление снимает точное количество из нескольких приёмок, сохраняя исходные записи", async (t) => {
  const { db, post, read, wb, oz } = await setup(t);
  const earlier = crypto.randomUUID();
  const later = crypto.randomUUID();
  assert.equal((await post({ requestId: earlier, qty: 2 })).status, 200);
  assert.equal((await post({ requestId: later, qty: 3, carton: 1, version: 2 })).status, 200);
  assert.equal((await post({ qty: 2, carton: 1, version: 5, card: oz, code: oz.sku })).status, 200);
  const [box] = (await read()).boxes;
  const wbRow = box.items.find(({ market }) => market === "WB")!;
  const ozRow = box.items.find(({ market }) => market === "OZON")!;
  const remove: Partial<ReturnCommand> = {
    requestId: crypto.randomUUID(), action: "remove-items", carton: 1, version: 7, itemIds: [wbRow.id], removeQty: 1,
    previousClosedAt: null, card: null, code: "", checked: [], labelled: false,
  };
  assert.equal((await post(remove, "Карина")).status, 403);
  for (const removeQty of [0, -1, 0.5, 6, "1", null]) {
    assert.equal((await post({ ...remove, removeQty: removeQty as number }, "Даша")).status, 409);
  }
  assert.equal((await post({ ...remove, itemIds: [wbRow.id, ozRow.id] }, "Даша")).status, 409);
  assert.equal((await post({ ...remove, action: "remove-box", itemIds: undefined }, "Даша")).status, 409);
  assert.deepEqual((await read()).boxes, [box]);

  assert.deepEqual((await Promise.all([post(remove, "Даша"), post(remove, "Даша")])).map(({ status }) => status), [200, 200]);
  assert.equal((await post({ ...remove, removeQty: 2 }, "Даша")).status, 409);
  const [partly] = (await read()).boxes;
  const remaining = partly.items.find(({ id }) => id === wbRow.id)!;
  assert.deepEqual([partly.version, partly.qty, remaining.qty], [8, 6, 4]);
  assert.deepEqual(partly.items.find(({ id }) => id === ozRow.id), ozRow);
  const fromSeveral = { ...remove, requestId: crypto.randomUUID(), removeQty: 3 };
  assert.equal((await post(fromSeveral, "Даша")).status, 409);
  assert.equal((await post({ ...fromSeveral, version: 8 }, "Даша")).status, 200);
  const [reduced] = (await read()).boxes;
  assert.deepEqual([reduced.version, reduced.qty, reduced.items.find(({ id }) => id === wbRow.id)?.qty], [9, 3, 1]);
  const canceled = db.sqlite.prepare("SELECT event_id FROM av2_return_cancellations ORDER BY event_id").all()
    .map(({ event_id }) => event_id);
  assert.deepEqual(canceled, [earlier + ":2", later, later + ":2", later + ":3"].sort());
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM av2_return_events WHERE action='accept'").get()!.n, 7);

  assert.equal((await post({ action: "close", card: null, checked: [], code: "", version: 9, carton: 1 })).status, 200);
  const [closed] = (await read("")).boxes;
  const closedRemoval = { ...remove, requestId: crypto.randomUUID(), version: closed.version, itemIds: [ozRow.id] };
  assert.equal((await post(closedRemoval, "Даша")).status, 409);
  assert.equal((await post({ ...closedRemoval, previousClosedAt: closed.closedAt }, "Даша")).status, 200);
  const stock = await read("");
  assert.equal(stock.boxes[0].qty, 2);
  assert.deepEqual(stock.lines.map(({ sku, qty }) => [sku, qty]).sort(), [[wb.sku, 1], [oz.sku, 1]].sort());
  assert.equal(warehouseWorkbook(stock.boxes, new Date().toISOString()).getWorksheet("Параметры")?.getCell("B4").value, 2);
  assert.equal((await post({ ...remove, requestId: crypto.randomUUID(), removeQty: undefined, version: 10,
    previousClosedAt: closed.closedAt }, "Даша")).status, 200);
  assert.deepEqual((await read("")).boxes[0].items.map(({ sku, qty }) => [sku, qty]), [[oz.sku, 1]]);
  assert.equal((await post({ ...closedRemoval, requestId: crypto.randomUUID(), removeQty: 1, version: 11,
    previousClosedAt: closed.closedAt }, "Даша")).status, 200);
  assert.deepEqual((await read("")).boxes, []);
});

test("Дополнение закрытого короба сохраняет баркод, дату закрытия, историю и количество в Excel", async (t) => {
  const { db, post, read, wb } = await setup(t);
  const alternate = "123450002";
  const wbExport = { id: "235004561", barcodes: [wb.barcode, alternate] };
  db.sqlite.prepare("UPDATE av2_catalog_entries SET data=json_set(data,'$.wbExport',json(?)) WHERE entry_id=?")
    .run(JSON.stringify(wbExport), wb.id);
  const primaryCard = { ...wb, wbExport };
  const alternateCard = { ...primaryCard, barcode: alternate };
  assert.equal((await post({ card: primaryCard })).status, 200);
  assert.equal((await post({ card: alternateCard, qty: 4, carton: 1, version: 1 })).status, 200);
  const [open] = (await read()).boxes;
  const alternateRow = open.items.find(({ barcode }) => barcode === alternate)!;
  const primaryRow = open.items.find(({ barcode }) => barcode === wb.barcode)!;
  const add: Partial<ReturnCommand> = {
    requestId: crypto.randomUUID(), action: "add-items", carton: 1, version: open.version, qty: 1,
    itemIds: [alternateRow.id], previousClosedAt: new Date().toISOString(), card: null, code: "", checked: [], labelled: true,
  };
  assert.equal((await post(add, "Даша")).status, 409);
  assert.equal((await post({ action: "close", card: null, checked: [], code: "", carton: 1, version: open.version })).status, 200);
  const [closed] = (await read()).boxes;
  add.previousClosedAt = closed.closedAt;
  assert.equal((await post(add)).status, 403);
  assert.equal((await post(add, "Карина")).status, 403);
  assert.equal((await post({ ...add, employee: "Карина" }, "Карина")).status, 409);
  for (const patch of [
    { carton: 99 }, { version: 4 }, { previousClosedAt: null }, { previousClosedAt: "2000-01-01T10:00:00.000Z" },
    { itemIds: [crypto.randomUUID()] }, { itemIds: [alternateRow.id, primaryRow.id] },
    { qty: undefined }, { qty: 1.5 }, { labelled: false },
  ]) {
    assert.equal((await post({ ...add, ...patch }, "Даша")).status, 409);
  }
  assert.deepEqual((await read()).boxes, [closed]);

  db.sqlite.prepare("UPDATE av2_catalog_entries SET data=json_set(data,'$.name',?) WHERE entry_id=?")
    .run("Новое название в справочнике", wb.id);
  assert.deepEqual((await Promise.all([post(add, "Даша"), post(add, "Даша")])).map(({ status }) => status), [200, 200]);
  assert.equal((await post({ ...add, qty: 2 }, "Даша")).status, 409);
  const after = await read("");
  const [box] = after.boxes;
  assert.deepEqual([box.closedAt, box.version, box.qty], [closed.closedAt, 6, 6]);
  assert.deepEqual(box.items.find(({ barcode }) => barcode === alternate), { ...alternateRow, qty: 5 });
  assert.deepEqual(box.items.find(({ barcode }) => barcode === wb.barcode), primaryRow);
  assert.deepEqual(after.lines.map(({ action, sku, qty }) => [action, sku, qty]), [["accept", wb.sku, 6]]);
  const workbook = warehouseWorkbook(after.boxes, new Date().toISOString());
  assert.equal(workbook.getWorksheet("Параметры")?.getCell("B4").value, 6);
  assert.deepEqual([2, 3].map((row) => workbook.getWorksheet("Состав")?.getCell(`F${row}`).value).sort(), [1, 5]);

  const addMore = { ...add, requestId: crypto.randomUUID(), version: box.version, qty: 2 };
  assert.equal((await post(addMore, "Даша")).status, 200);
  assert.equal((await post({ ...add, requestId: crypto.randomUUID(), version: box.version }, "Даша")).status, 409);
  const edit = { ...add, action: "remove-items" as const, qty: undefined, labelled: false };
  assert.equal((await post({ ...edit, requestId: crypto.randomUUID(), version: 8, removeQty: 3 }, "Даша")).status, 200);
  assert.deepEqual(db.sqlite.prepare("SELECT event_id FROM av2_return_cancellations ORDER BY event_id").all().map(({ event_id }) => event_id),
    [add.requestId, addMore.requestId, addMore.requestId + ":2"].sort());
  const [reduced] = (await read("")).boxes;
  assert.deepEqual([reduced.qty, reduced.closedAt, reduced.items.find(({ id }) => id === alternateRow.id)?.qty],
    [5, closed.closedAt, 4]);
  assert.equal((await post({ ...edit, requestId: crypto.randomUUID(), version: 9 }, "Даша")).status, 200);
  assert.equal((await post({ ...add, requestId: crypto.randomUUID(), version: 10 }, "Даша")).status, 409);
  assert.equal((await post({ ...edit, requestId: crypto.randomUUID(), version: 10, action: "remove-box", itemIds: undefined }, "Даша")).status, 200);
  assert.equal((await post({ ...add, requestId: crypto.randomUUID(), version: 11, itemIds: [primaryRow.id] }, "Даша")).status, 409);
  assert.deepEqual((await read("")).boxes, []);
});

test("Возвраты находят точный код WB и сохраняют товарный баркод для этикетки", async (t) => {
  const { db, wb, oz } = await setup(t);
  const wbCode = "235004561";
  const search = (query: string) => searchReturnCatalog(db.store, query);
  const legacy = { [wbCode]: { entryId: wb.id, barcodes: [wb.barcode] } };
  assert.equal((await search(wbCode)).total, 0);
  const linked = await searchReturnCatalog(db.store, wbCode, legacy);
  assert.equal(linked.exact, true);
  assert.deepEqual(linked.items.map((row) => [row.id, row.wbCode, row.barcode]), [[wb.id, wbCode, wb.barcode]]);
  assert.equal(linked.items[0].wbExport, undefined);
  const input = returnBatchQueries("262956493 248104246");
  assert.deepEqual(input, ["262956493", "248104246"]);
  const lookup = { [input[0]]: legacy[wbCode], [input[1]]: { entryId: wb.id, barcodes: ["9988776655"] } };
  const old = await searchReturnCatalogBatch(db.store, input, lookup);
  assert.deepEqual(old.results.map(r => r.itemIds), [[wb.id], []]);
  for (const reference of [
    { entryId: oz.id, barcodes: [oz.barcode] },
    { entryId: wb.id, barcodes: ["9988776655"] },
  ]) {
    assert.equal((await searchReturnCatalog(db.store, wbCode, { [wbCode]: reference })).total, 0);
  }

  const edit = db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,?,json(?)) where entry_id=?");
  edit.run("$.wbExport", JSON.stringify({ id: wbCode, barcodes: [wb.barcode, "123450002"] }), wb.id);
  edit.run("$.name", JSON.stringify("Артикул в описании " + wbCode), oz.id);
  db.sqlite.prepare("update av2_catalog_entries set search=? where entry_id=?").run(wbCode, oz.id);
  assert.deepEqual((await search(wbCode)).items.map((row) => row.id), [wb.id]);
  assert.deepEqual((await search("123450002")).items.map((row) => row.id), [wb.id]);
  assert.equal((await search(wb.barcode)).items[0].barcode, wb.barcode);
  assert.equal((await searchReturnCatalog(db.store, "235004562", { "235004562": legacy[wbCode] })).total, 0);

  edit.run("$.barcode", JSON.stringify(wbCode), oz.id);
  const batch = await searchReturnCatalogBatch(db.store, returnBatchQueries(
    wbCode + " 123450002 262956493 " + wb.sku + " " + wbCode), lookup);
  assert.deepEqual(batch.results.map(r => r.total), [2, 1, 0, 2]);
  assert.equal(batch.items.find(i => i.id === wb.id)?.barcode, wb.barcode);
  const collision = await search(wbCode);
  assert.equal(collision.exact, true);
  assert.deepEqual(new Set(collision.items.map((row) => row.id)), new Set([wb.id, oz.id]));
});

test("Новые идентификаторы возвратов не конфликтуют со второй карточкой, дополнительными ШК и старым кодом WB", async (t) => {
  const { db, wb, oz } = await setup(t);
  const insert = db.sqlite.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)");
  const add = (card: typeof wb, sku: string, barcode: string, wbExport?: typeof wb.wbExport, retiredIdentity = false) => {
    const id = JSON.stringify([card.market, "2", sku]);
    insert.run(id, "test", id, card.market, "2", sku, sku, "", 0,
      JSON.stringify({ ...card, id, sku, store: "2", barcode, wbExport, ...(retiredIdentity && { retiredIdentity }) }));
    return id;
  };
  const legacyId = add(wb, "ANOTHER.A1", "300000001");
  add(wb, "ANOTHER.A2", "300000002", { id: "300000003", barcodes: ["300000004"] });
  add(wb, "300000005", "300000006");
  add(oz, "300000007(OZ)", "300000008");
  add(wb, "RETIRED.A1", "300000009", { id: "300000010", barcodes: ["300000011"] }, true);
  const reference = {
    "300000012": { entryId: legacyId, barcodes: ["300000001"] },
    "300000013": { entryId: legacyId, barcodes: ["99999999"] },
    "300000014": { entryId: wb.id, barcodes: [wb.barcode] },
  };
  const conflicts = (codes: string[]) => catalogReturnIdentifierConflicts(db.store, "test", wb.id, codes, reference);
  assert.deepEqual(await conflicts([wb.barcode, ...Array.from({ length: 14 }, (_, i) => String(300000001 + i)),
    "300000012", ""]), ["300000001", "300000002", "300000003", "300000004", "300000005", "300000006", "300000007", "300000008", "300000012"]);
  const edit = db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,'$.wbExport',json(?)) where entry_id=?");
  // An aliases-only correction keeps the verified historical reference. A
  // cleared or replaced code suppresses it, allowing the explicit new lookup.
  edit.run(JSON.stringify({ barcodes: ["300000015"] }), legacyId);
  assert.deepEqual(await conflicts(["300000012", "300000015"]), ["300000012", "300000015"]);
  edit.run(JSON.stringify({ id: "", barcodes: ["300000015"] }), legacyId);
  assert.deepEqual(await conflicts(["300000012", "300000015"]), ["300000015"]);
  assert.equal((await searchReturnCatalog(db.store, "300000012", reference)).total, 0);
  assert.deepEqual((await searchReturnMarkets(db.store, ["300000012"], reference)).items, []);
  edit.run(JSON.stringify({ id: "300000016", barcodes: ["300000015"] }), legacyId);
  assert.deepEqual(await conflicts(["300000012", "300000016"]), ["300000016"]);
  assert.deepEqual((await searchReturnCatalog(db.store, "300000016", reference)).items.map(item => item.id), [legacyId]);
  // An old WB code can coincide with a real barcode. Clearing that code
  // retains barcode lookup without expanding it into an Ozon counterpart.
  edit.run(JSON.stringify({ id: "", barcodes: [] }), wb.id);
  const sameBarcodeReference = { [wb.barcode]: { entryId: wb.id, barcodes: [wb.barcode] } };
  assert.deepEqual((await searchReturnMarkets(db.store, [wb.barcode], sameBarcodeReference)).items.map(item => item.id), [wb.id]);
});

test("Основной ШК остаётся доступен вместе с одним дополнительным, а старые этикетки отклоняются при приёмке", async (t) => {
  const { db, wb, oz, post, read } = await setup(t);
  const alternate = "123450002";
  const wbExport = { id: "235004561", barcodes: [alternate] };
  const edit = db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,'$.wbExport',json(?)) where entry_id=?");
  edit.run(JSON.stringify(wbExport), wb.id);
  assert.deepEqual(returnBarcodeChoices({ ...wb, wbExport }), [wb.barcode, alternate]);
  assert.deepEqual(returnBarcodeChoices({ ...wb, wbExport, primaryBarcode: wb.barcode, barcode: '' }), [wb.barcode, alternate]);
  assert.deepEqual(returnBarcodeChoices({ ...wb, wbExport, primaryBarcode: wb.barcode, barcode: alternate }), [wb.barcode, alternate]);
  assert.deepEqual(returnBarcodeChoices({ ...oz, wbExport }), [oz.barcode]);
  const stale = returnCard({ ...wb, wbExport, barcode: alternate });
  assert.equal((await post({ card: stale }, "Даша")).status, 200);
  edit.run(JSON.stringify({ ...wbExport, barcodes: [] }), wb.id);
  assert.equal((await post({ card: stale, carton: 1, version: 1 }, "Даша")).status, 409);
  const result = await read();
  assert.deepEqual(result.boxes[0].items.map(item => [item.barcode, item.qty]), [[alternate, 1]]);
  assert.equal((await searchReturnCatalog(db.store, alternate)).total, 0);
  assert.equal((await post({ card: { ...wb, wbExport: { ...wbExport, barcodes: [] } }, carton: 1, version: 1 }, "Даша")).status, 200);
});

test("Список артикулов возвратов ищет точные карточки магазинов и отправляет каждую карточку один раз", async (t) => {
  const { db, wb, oz } = await setup(t);
  const insert = db.sqlite.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)");
  function addVariant(card: typeof wb, market: typeof wb.market, store: string, sku: string, retired = false) {
    const id = JSON.stringify([market, store, sku]);
    insert.run(id, "test", id, market, store, sku, sku, "", 0, JSON.stringify({
      ...card, id, sku, market, store, ...(retired && { retiredIdentity: true }),
    }));
    return id;
  }
  const anotherShop = addVariant({ ...oz, barcode: "OZN987654321" }, "OZON", "2", wb.sku);
  addVariant(wb, "WB", "2", wb.sku, true);
  addVariant({ ...wb, barcode: "123450002" }, "WB", "1", wb.sku + "0");
  const photoUrl = "https://basket-01.wbbasket.ru/vol1/part10/10001/images/big/1.webp";
  db.sqlite.prepare("INSERT INTO av2_photo_overrides(sku,url,actor,updated_at) VALUES(?,?,'test','now')").run(wb.sku, photoUrl);
  const code = "262956493";
  const reference = { [code]: { entryId: wb.id, barcodes: [wb.barcode] } };
  const linked = await searchReturnMarkets(db.store, [code, wb.barcode, "248104246"], reference);
  assert.deepEqual(linked.results.map(r => r.itemIds), [[wb.id, anotherShop, oz.id], [wb.id], []]);
  assert.deepEqual(linked.items.filter(c => c.market === "OZON").map(c => [c.store, c.barcode]),
    [["2", "OZN987654321"], ["1", oz.barcode]]);
  const queries = returnBatchQueries(`AA1-2\n${wb.sku.toLowerCase()}  ${wb.sku} ( OZ )\n${wb.sku}`);
  assert.deepEqual(queries, ["AA1-2", wb.sku, oz.sku]);
  const result = await searchReturnCatalogBatch(db.store, queries);
  assert.deepEqual(result.results, [
    { query: "AA1-2", total: 0, itemIds: [] },
    { query: wb.sku, total: 3, itemIds: [anotherShop, wb.id, oz.id] },
    { query: oz.sku, total: 2, itemIds: [anotherShop, oz.id] },
  ]);
  assert.deepEqual(result.items.map(({ id }) => id), [anotherShop, wb.id, oz.id]);
  assert.equal(result.items.find(({ id }) => id === wb.id)?.photoUrl, photoUrl);
  assert.deepEqual(returnBatchQueries(" 1/3-KS0002.A7665-П17x22 "), []);
  assert.deepEqual(returnBatchQueries("KS0002.A7665 - П17x22"), []);
  assert.deepEqual(returnBatchQueries("Открытка 2027"), []);
  assert.deepEqual(returnBatchQueries("235004561"), []);
  assert.deepEqual(returnBatchQueries(" X1_5 (OZ) "), []);
  assert.deepEqual(returnBatchQueries(" X1_5 (OZ) X1_5(OZ) "), ["X1_5(OZ)"]);
});

test("Список возвратов находит Ozon с нижним регистром артикула в старом импорте", async (t) => {
  const { db, wb, oz } = await setup(t);
  const importedSku = wb.sku.toLowerCase() + "(OZ)";
  db.sqlite.prepare("update av2_catalog_entries set sku=? where entry_id=?").run(importedSku, oz.id);
  const archived = { ...oz, id: JSON.stringify(["OZON", "2", oz.sku]), store: "2", retiredIdentity: true };
  db.sqlite.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)")
    .run(archived.id, "test", archived.id, "OZON", "2", importedSku, oz.sku, "", 0, JSON.stringify(archived));

  const wbCode = "235004561";
  const legacy = { [wbCode]: { entryId: wb.id, barcodes: [wb.barcode] } };
  const result = await searchReturnMarkets(db.store, [wb.sku, oz.sku, wbCode, wb.barcode], legacy);
  assert.deepEqual(result.results.map(({ itemIds }) => new Set(itemIds)), [
    new Set([wb.id, oz.id]), new Set([oz.id]), new Set([wb.id, oz.id]), new Set([wb.id]),
  ]);
  assert.deepEqual(result.items.filter(card => card.market === "OZON").map(({ id, sku, barcode }) => [id, sku, barcode]),
    [[oz.id, oz.sku, oz.barcode]]);
});

test("Личные ссылки возвратов изолируют сотрудниц и закрывают маршруты Сборки", async (t) => {
  const { db, wb } = await setup(t);
  const wbCode = "235004561";
  db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,'$.wbExport',json(?)) where entry_id=?")
    .run(JSON.stringify({ id: wbCode, barcodes: [wb.barcode] }), wb.id);
  wb.wbExport = { id: wbCode, barcodes: [wb.barcode] };
  type Value = string | number | null;
  type Results = { results: Record<string, unknown>[] };
  type Prepared = { bind(...args: Value[]): Prepared; all(): Promise<Results>; execute(): Results };
  const prepare = (sql: string, args: Value[] = []): Prepared => {
    const execute = () => ({ results: db.sqlite.prepare(sql).all(...args) });
    return { bind: (...next) => prepare(sql, next), all: async () => execute(), execute };
  };
  const env: Env = {
    AV2_MANAGER_LINK_TOKEN: crypto.randomUUID().replaceAll("-", "").repeat(2),
    AV2_SESSION_SECRET: crypto.randomUUID(),
    AV2_COLLECTOR_ACCESS_HASH: "ab".repeat(32),
    DB: {
      prepare,
      async batch(statements: Prepared[]) {
        db.sqlite.exec("BEGIN");
        try {
          const results = statements.map((s) => s.execute());
          db.sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          db.sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const url = "https://zzz:8672";
  function call(path: string, cookie = "", body?: unknown, origin = url) {
    return worker.fetch(
      new Request(url + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { cookie, origin, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
  }
  const session = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];
  const manager = session(await call("access/manager/link", "", { token: env.AV2_MANAGER_LINK_TOKEN }));
  const issue = async (employee: string) => {
    const r = await call("access/returns/link", manager, { employee });
    assert.equal(r.status, 200);
    return (await r.json()).token;
  };
  const token = await issue("Даша"),
    other = await issue("Карина");
  assert.ok(token && token !== other && token === (await issue("Даша")));
  assert.equal((await call("access/returns/login", "", { token }, "https://other.test")).status, 403);
  assert.equal((await call("access/returns/login", "", { token: token + "x" })).status, 403);
  const login = await call("access/returns/login", manager, { token });
  assert.ok(login.headers.getSetCookie().some((line) => line.startsWith("__Host-av2-manager-link=;")));
  const dasha = session(login),
    karina = session(await call("access/returns/login", "", { token: other }));
  assert.equal((await (await call("access", dasha)).json()).employee, "Даша");
  for (const path of [
    "state",
    "warehouse",
    "returns",
    "returns?employee=Карина",
    "work-history",
    "catalog/entry",
    "labels",
    "ritm/status",
    "access/link",
  ]) {
    assert.equal((await call(path, dasha)).status, 403, path);
  }
  assert.equal((await call("catalog", dasha)).status, 400);
  const list = await (await call("catalog?q=" + wb.sku, dasha)).json();
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].rows, undefined);
  const byWbCode = await (await call("catalog?view=returns&q=" + wbCode, dasha)).json();
  assert.deepEqual(byWbCode.items.map((row: { wbCode: string; barcode: string }) => [row.wbCode, row.barcode]),
    [[wbCode, wb.barcode]]);
  const batchPath = (codes: string) => "catalog?" + new URLSearchParams({ view: "returns", codes });
  const paired = await call(batchPath(wbCode) + "&related=ozon", dasha);
  const variants: ReturnBatchSearch = await paired.json();
  assert.equal(variants.results[0].total, 2);
  assert.deepEqual(variants.items.map(c => [c.market, c.barcode]), [["WB", wb.barcode], ["OZON", "OZN123456789"]]);
  const batch = await call(batchPath(wb.sku + "\n" + wb.sku + "(OZ)"), dasha);
  assert.equal(batch.status, 200);
  const found: ReturnBatchSearch = await batch.json();
  assert.deepEqual(found.results.map(({ total, itemIds }) => [total, itemIds.length]), [[2, 2], [1, 1]]);
  assert.deepEqual(found.items.map(({ market }) => market), ["WB", "OZON"]);
  const codes = await call(batchPath(wbCode + " 000000000"), dasha);
  assert.equal(codes.status, 200);
  assert.deepEqual((await codes.json()).results.map((r: { total: number }) => r.total), [1, 0]);
  const byManager = await call(batchPath(wb.sku), manager);
  assert.equal(byManager.status, 200);
  assert.deepEqual((await byManager.json()).results, [found.results[0]]);
  assert.equal((await call(batchPath(wb.sku))).status, 401);
  assert.equal((await call("catalog?codes=" + wb.sku, dasha)).status, 400);
  for (const invalid of ["BAD ???", "12", "A".repeat(maxReturnBatchQueryLength + 1),
    Array.from({ length: maxReturnBatchArticles + 1 }, (_, index) => "SKU" + index).join(" "),
  ]) {
    assert.equal((await call(batchPath(invalid), dasha)).status, 400);
  }
  const command = {
    employee: "Даша",
    card: wb,
    code: wb.sku,
    qty: 5,
    requestId: crypto.randomUUID(),
    action: "accept",
    carton: null,
    version: 0,
    checked: [1, 2, 3],
    labelled: true,
  };
  for (const path of [
    "access/returns/link",
    "access/returns/revoke",
    "command",
    "catalog/import/start",
    "returns",
  ]) {
    assert.equal((await call(path, karina, command)).status, 403, path);
  }
  assert.equal((await call("returns", dasha, command)).status, 200);
  const rename = {
    ...command, requestId: crypto.randomUUID(), action: "rename", carton: 1, version: 5,
    qty: 1, code: "", card: null, checked: [], previousBoxName: "", boxName: "Магниты",
  };
  assert.equal((await call("returns", karina, rename)).status, 403);
  assert.equal((await call("returns", dasha, rename)).status, 200);
  const [box] = (await (await call("returns?employee=Даша", dasha)).json()).boxes;
  assert.equal(box.qty, 5);
  assert.equal(box.label, "ВОЗ1 · Магниты");
  assert.equal((await call("access/returns/revoke", manager, { employee: "Даша" })).status, 200);
  assert.equal((await call("returns?employee=Даша", dasha)).status, 401);
  assert.equal((await call("access/returns/login", "", { token })).status, 403);
  assert.ok((await issue("Даша")) !== token);
  assert.equal((await call("returns?employee=Карина", karina)).status, 200);
  assert.equal((await (await call("returns?employee=Даша", manager)).json()).boxes[0].qty, 5);
});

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

test("Warehouse all dates includes open and historical boxes, restricted employee cannot read all",async t=>{
  const {post,api,db}=await setup(t);
  assert.equal((await post({qty:2})).status,200);
  assert.equal((await post({action:"close",card:null,checked:[],version:2,carton:1})).status,200);
  db.sqlite.exec("UPDATE av2_return_boxes SET closed_at='2025-01-03T11:00:00.000Z'");
  assert.equal((await post()).status,200);
  const all=await (await api("?day=all",undefined,"manager")).json() as ReturnState;
  assert.deepEqual(all.boxes.map(x=>[x.current,x.qty]),[[true,1],[false,2]]);
  const one=await (await api("?day=2025-01-03",undefined,"manager")).json() as ReturnState;
  assert.equal(one.boxes.length,1);
  assert.equal((await api("?day=all",undefined,"collector","Даша")).status,403);
});

test("Undo cancels exactly the latest receipt, guards ownership and is idempotent",async t=>{
  const {post,api,read,wb,oz}=await setup(t);
  const first=crypto.randomUUID(), receipt=crypto.randomUUID();
  assert.equal((await post({qty:3,requestId:first},"Даша")).status,200);
  const batch:ReturnBatchCommand={action:"accept-batch",requestId:receipt,employee:"Даша",carton:1,version:3,
    items:[{card:wb,qty:4},{card:oz,qty:2}],complete:true,labelled:true};
  assert.equal((await api("",batch,"collector","Даша")).status,200);
  const undo={action:"undo",employee:"Даша",requestId:crypto.randomUUID(),receipt} as const;
  const send=(cmd:typeof undo)=>api("",cmd as unknown as ReturnCommand,"collector","Даша");
  assert.equal((await send({...undo,receipt:first})).status,409);
  assert.equal((await api("",undo as unknown as ReturnCommand,"collector","Карина")).status,403);
  assert.equal((await send(undo)).status,200);
  assert.equal((await send(undo)).status,200);
  assert.equal((await read()).boxes[0].qty,3);
  assert.equal((await read()).lines[0].qty,3);
});

test("Undo removes the last units without reopening a closed box or losing defect history",async t=>{
  const {post,api,read}=await setup(t);
  const receipt=crypto.randomUUID();
  assert.equal((await post({qty:2,requestId:receipt},"Даша")).status,200);
  const undo=(receipt:string)=>api("",{action:"undo",employee:"Даша",requestId:crypto.randomUUID(),receipt} as unknown as ReturnCommand,"collector","Даша");
  assert.equal((await undo(receipt)).status,200);
  assert.equal((await read()).boxes.length,0);
  assert.equal((await post({}, "Даша")).status,200);
  assert.equal((await read()).boxes[0].id,"2");
  const defect=crypto.randomUUID();
  assert.equal((await post({action:"defect",requestId:defect,qty:2},"Даша")).status,200);
  assert.equal((await undo(defect)).status,200);
  assert.equal((await read()).lines.length,1);
});

test("label queue targets own older closed boxes without reopening them or duplicating a retry", async (t) => {
  const { post, api, read, db, wb, oz } = await setup(t, { ozonSheets: "" });
  assert.equal((await post({ boxName: "Старый" })).status, 200);
  assert.equal((await post({ action: "close", card: null, checked: [], carton: 1, version: 1 })).status, 200);
  const closedAt = "2024-01-01T10:00:00.000Z";
  db.sqlite.prepare("update av2_return_boxes set closed_at=? where number=1").run(closedAt);
  assert.equal((await post({ boxName: "Сегодня" })).status, 200);
  const targets = async (employee: ReturnEmployee) => (await (await api("?employee=" + employee + "&targets=1",
    undefined, "collector", employee)).json() as ReturnState).closedTargets;
  assert.deepEqual(await targets("Карина"), []);
  assert.deepEqual(await targets("Даша"), [{ id: "1", label: "ВОЗ1 · Старый", version: 1, closedAt }]);
  const command: ReturnBatchCommand = {
    action: "accept-batch", fromLabels: true, requestId: crypto.randomUUID(), employee: "Даша",
    carton: 1, version: 1, previousClosedAt: closedAt, complete: true, labelled: true,
    items: [{ card: wb, qty: 2 }, { card: oz, qty: 3 }],
  };
  const submit = (patch: Partial<ReturnBatchCommand> = {}) => api("", { ...command, ...patch }, "collector", "Даша");
  assert.equal((await api("", command)).status, 403);
  assert.equal((await api("", { ...command, employee: "Карина" }, "collector", "Карина")).status, 409);
  assert.equal((await submit({ previousClosedAt: new Date().toISOString() })).status, 409);
  assert.equal((await submit()).status, 200);
  assert.equal((await submit()).status, 200);
  assert.equal((await submit({ requestId: crypto.randomUUID() })).status, 409);
  const { boxes } = await (await api("?day=all", undefined, "manager")).json() as ReturnState;
  assert.deepEqual(boxes.map(b => [b.id, b.qty, b.closedAt]), [["2", 1, null], ["1", 6, closedAt]]);
  assert.equal((await read()).boxes.length, 1);
  assert.equal((await targets("Даша"))?.[0].version, 6);
});

test("label batch accepts a full queue with one thousand labels and rejects overflow", async (t) => {
  const { api, read, wb } = await setup(t);
  const items = Array.from({ length: 150 }, (_, i) => ({ card: wb, qty: i < 100 ? 7 : 6 }));
  const command: ReturnBatchCommand = {
    action: "accept-batch", fromLabels: true, requestId: crypto.randomUUID(), employee: "Даша",
    carton: null, version: 0, complete: true, labelled: true, items,
  };
  items[0].qty++;
  assert.equal((await api("", command)).status, 409);
  items[0].qty--;
  assert.equal((await api("", command)).status, 200);
  assert.equal((await read()).boxes[0].qty, 1000);
});
