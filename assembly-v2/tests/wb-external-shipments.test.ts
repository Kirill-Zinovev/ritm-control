import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { api } from "../server/api";
import type { FileStore } from "../server/catalog-api";
import { createDatabase } from "../server/database";
import { openDatabase } from "../server/local-db";
import { emptyCatalogProduct } from "../shared/catalog-editor";
import type { Snapshot } from "../shared/model";
import { ozonExternalTemplateType } from "../shared/ozon-external-template";
import { fillOzonExternalTemplate, validateOzonExternalTemplate } from "../src/exports/ozon-external-excel";
import { bootstrap, fixture as testSupply } from "./fixtures";
import type { WbExternalCarton, WbExternalShipment, WbExternalShipmentSummary } from "../shared/wb-external-shipment";

const path = "/api/wb/external-shipments";
const origin = "https://assembly.test";
const now = "2026-12-07T08:00:00.000Z";

async function fixture(t: { after: (fn: () => void) => void }) {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  db.sqlite.prepare("insert into av2_catalog_imports(id,manifest,state,created_at,actor) values('import','{}','active',?,'manager')").run(now);
  db.sqlite.exec("insert into av2_meta(id,revision,active_catalog_id) values(1,0,'import') on conflict(id) do update set active_catalog_id='import'");
  function card(sku: string, barcode: string, store = "1", aliases = [sku], market: "WB" | "OZON" = "WB") {
    const id = JSON.stringify([market, store, sku]);
    const product = { ...emptyCatalogProduct(), sku, barcode, store, aliases, market, id, name: `Карточка ${sku}`, unitsPerBox: 10, boxType: "M" };
    db.sqlite.prepare(`insert into av2_catalog_products(entry_id,market,store,sku,search,machine,review,data,revision,actor,updated_at)
      values(?,?,?,?,'','',0,?,1,'manager',?) on conflict(entry_id) do update set data=excluded.data`)
      .run(id, market, store, sku, JSON.stringify(product), now);
  }
  function call(body?: object, route = path, role: "owner" | "manager" | "collector" = "manager", extraHeaders?: HeadersInit) {
    return api(new Request(origin + route, body === undefined ? undefined : {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...extraHeaders },
    }), db, "manager", role);
  }
  async function create(sku: string, qty = 10) {
    const response = await call({ id: crypto.randomUUID(), store: 1, destination: "Москва", lines: [{ sku, qty }] });
    assert.equal(response.status, 200);
    return await response.json() as WbExternalShipment;
  }
  return { db, card, call, create };
}

test("внешняя WB подготовка использует точный магазин, повторяет безопасно и сохраняется отдельно от склада", async (t) => {
  const { db, card, call } = await fixture(t);
  db.sqlite.exec("drop table av2_wb_external_shipments");
  const tables = () => db.sqlite.prepare("select count(*) n from sqlite_schema where name='av2_wb_external_shipments'").get()!.n;
  assert.equal((await call(undefined, path, "collector")).status, 403);
  assert.deepEqual(await (await call()).json(), { shipments: [], stores: [1, 2] });
  assert.equal(tables(), 0);
  card("SKU-A", "0012345678901");
  card("SKU-A", "0002345678902", "2");
  card("SKU-B", "0002345678903", "2");
  card("SKU-B", "OZN9076543210", "1", ["SKU-B"], "OZON");
  const form = {
    id: crypto.randomUUID(), store: 1, destination: " Москва ",
    lines: [{ sku: " sku-a ", qty: 6 }, { sku: "SKU-A", qty: 8 }, { sku: "SKU-B", qty: 2 }],
  };
  assert.equal((await call(form, path, "manager", { origin: "https://outside.test" })).status, 403);
  assert.equal(tables(), 0);
  const [first, retry] = await Promise.all([call(form), call(form)]);
  assert.deepEqual([first.status, retry.status], [200, 200]);
  const shipment = await first.json() as WbExternalShipment;
  assert.deepEqual(await retry.json(), shipment);
  assert.equal(tables(), 1);
  assert.equal(shipment.destination, "Москва");
  assert.deepEqual(shipment.lines[0], { sku: "SKU-A", qty: 14, title: "Карточка SKU-A", barcode: "0012345678901", capacity: 10, issue: null });
  assert.equal(shipment.lines[1].barcode, null);
  assert.match(shipment.lines[1].issue!, /магазина WB/);
  assert.equal((await call({ ...form, destination: "Тула" })).status, 409);
  assert.deepEqual(await (await call(undefined, `${path}/${shipment.id}`)).json(), shipment);
  const { shipments } = await (await call()).json() as { shipments: WbExternalShipmentSummary[] };
  assert.deepEqual(shipments.map(({ lineCount, cartonCount, unitCount }) => [lineCount, cartonCount, unitCount]), [[2, 0, 16]]);
  for (const table of ["av2_dispatches", "av2_exports", "av2_cartons", "av2_warehouse_receipts"])
    assert.equal(db.sqlite.prepare(`select count(*) n from ${table}`).get()!.n, 0);
});

test("при обновлении баркодов черновик сохраняет раскладку, а подтверждение проверяет количество и резервирует занятые коды", async (t) => {
  const { card, call, create } = await fixture(t);
  card("SKU-A", "0012345678901");
  let first = await create("SKU-A");
  const second = await create("SKU-A");
  const route = () => `${path}/${first.id}`;
  const carton = (code: string, qty: number) => ({ code, printCode: null, items: qty ? [{ sku: "SKU-A", qty }] : [] });
  const half = [carton("TEST-CODE", 5)];
  const full = [carton("TEST-CODE", 10), carton("SPARE-CODE", 0)];
  const save = async (id: string, revision: number, cartons: WbExternalCarton[], confirm: boolean) =>
    call({ revision, cartons, confirm }, `${path}/${id}`);

  const incomplete = await save(first.id, first.revision, half, true);
  assert.equal(incomplete.status, 409);
  assert.match((await incomplete.json()).error, /оставшиеся 5 шт/);
  first = await (await save(first.id, first.revision, half, false)).json();
  card("SKU-A", "0002345678903");
  const blocked = await call({ revision: first.revision }, `${route()}/refresh`);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /уже разложенных/);
  first = await (await save(first.id, first.revision, [], false)).json();
  first = await (await call({ revision: first.revision }, `${route()}/refresh`)).json();
  assert.equal(first.lines[0].barcode, "0002345678903");
  const stale = await save(first.id, first.revision - 1, full, true);
  assert.equal(stale.status, 409);
  const results = await Promise.all([
    save(first.id, first.revision, full, true),
    save(second.id, second.revision, [carton("test-code", 10)], true),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const success = await results.find(({ status }) => status === 200)!.json() as WbExternalShipment;
  const conflict = await results.find(({ status }) => status === 409)!.json();
  assert.match(conflict.error, /другой отгрузке WB/);
  assert.equal(success.status, "mapped");
  const retry = await save(success.id, success.revision - 1, success.cartons, true);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), success);
  assert.equal((await save(success.id, success.revision, [], false)).status, 409);
  assert.equal((await call({ revision: success.revision }, `${path}/${success.id}/refresh`)).status, 409);
  const waiting = [first, second].find(({ id }) => id !== success.id)!;
  assert.equal((await save(waiting.id, waiting.revision, [carton("SPARE-CODE", 10)], true)).status, 200);
  const { shipments } = await (await call()).json();
  assert.deepEqual(shipments.map(({ cartonCount }: { cartonCount: number }) => cartonCount), [1, 1]);
});

test("менеджер удаляет подготовку WB из списка, сохраняя занятые ШК и соседние строки", async (t) => {
  const { db, card, call, create } = await fixture(t);
  // An existing office database can enable removal without a migration step.
  db.sqlite.exec("drop table av2_wb_external_shipment_removals");
  card("SKU-A", "0012345678901");
  const draft = await create("SKU-A");
  const neighbor = await create("SKU-A");
  const mappedDraft = await create("SKU-A");
  const cartons = [{ code: "BUSY-CODE", printCode: null, items: [{ sku: "SKU-A", qty: 10 }] }];
  const route = (id: string) => `${path}/${id}`;
  const remove = (shipment: WbExternalShipment, role: "manager" | "collector" = "manager") =>
    call({ revision: shipment.revision }, `${route(shipment.id)}/remove`, role);
  const mapped = await (await call({ revision: mappedDraft.revision, cartons, confirm: true }, route(mappedDraft.id))).json() as WbExternalShipment;
  assert.equal(mapped.status, "mapped");
  assert.equal((await remove(draft, "collector")).status, 403);
  assert.equal((await remove(mappedDraft)).status, 409);
  assert.equal((await remove(draft)).status, 200);
  assert.equal((await remove(draft)).status, 200);
  assert.equal((await call(undefined, route(draft.id))).status, 404);
  assert.equal((await call({ revision: draft.revision, cartons: [], confirm: false }, route(draft.id))).status, 404);
  const duplicate = await call({ id: draft.id, store: 1, destination: draft.destination, lines: [{ sku: "SKU-A", qty: 10 }] });
  assert.equal(duplicate.status, 409);
  assert.equal((await remove(mapped)).status, 200);
  const { shipments } = await (await call()).json() as { shipments: WbExternalShipmentSummary[] };
  assert.deepEqual(shipments.map(({ id }) => id), [neighbor.id]);
  assert.equal((await call({ revision: neighbor.revision, cartons, confirm: true }, route(neighbor.id))).status, 409);
  assert.equal(db.sqlite.prepare("select count(*) n from av2_wb_external_shipments").get()!.n, 3);
  assert.equal(db.sqlite.prepare("select removed_by actor from av2_wb_external_shipment_removals where shipment_id=?").get(draft.id)!.actor, "manager");
});

test("общие баркоды двух карточек или двух указанных обозначений товара требуют проверки", async (t) => {
  const { card, call, create } = await fixture(t);
  card("SKU-A", "0012345678901", "1", ["SKU-A", "ALIAS-A"]);
  const response = await call({ id: crypto.randomUUID(), store: 1, destination: "Москва", lines: [
    { sku: "SKU-A", qty: 5 }, { sku: "ALIAS-A", qty: 5 },
  ] });
  assert.equal(response.status, 200);
  const shipment = await response.json() as WbExternalShipment;
  assert.ok(shipment.lines.every(({ barcode, issue }) => !barcode && issue?.includes("несколькими артикулами")));
  card("SKU-B", "0012345678901");
  const duplicate = await create("SKU-A");
  assert.equal(duplicate.lines[0].barcode, null);
  assert.match(duplicate.lines[0].issue!, /несколькими артикулами/);
});

test("внешняя поставка Ozon изолирована от WB и хранит артикул продавца, зону и срок годности", async (t) => {
  const { db, card, call, create } = await fixture(t);
  const ozon = "/api/ozon/external-shipments";
  db.sqlite.exec("drop table av2_ozon_external_shipments");
  const tableCount = () => db.sqlite.prepare("select count(*) n from sqlite_schema where name='av2_ozon_external_shipments'").get()!.n;
  assert.equal((await call(undefined, ozon, "collector")).status, 403);
  assert.deepEqual(await (await call(undefined, ozon)).json(), { shipments: [], stores: [1, 2] });
  assert.equal(tableCount(), 0);
  card("SKU-A", "0012345678901");
  card("Sku-A(OZ)", "OZN9076543210", "1", ["SKU-A(OZ)"], "OZON");
  card("SKU-A(OZ)", "OZN9076543211", "2", ["SKU-A(OZ)"], "OZON");
  const wb = await create("SKU-A");
  const itemProps = { expiry: "2040-01-03", zone: "Сортируемый товар" };
  const form = {
    id: wb.id, store: 1, destination: "Москва", extended: true,
    lines: [{ sku: "SKU-A", qty: 10, ...itemProps }],
  };
  const [first, retry] = await Promise.all([call(form, ozon), call(form, ozon)]);
  assert.deepEqual([first.status, retry.status], [200, 200]);
  let shipment = await first.json() as WbExternalShipment;
  assert.deepEqual(await retry.json(), shipment);
  assert.equal(tableCount(), 1);
  assert.equal(shipment.extended, true);
  assert.deepEqual(shipment.lines, [{
    sku: "SKU-A", qty: 10, ...itemProps, title: "Карточка Sku-A(OZ)",
    barcode: "OZN9076543210", capacity: 10, issue: null, sellerSku: "Sku-A(OZ)",
  }]);
  assert.equal((await call({ ...form, extended: false }, ozon)).status, 409);
  shipment = await (await call({ revision: shipment.revision }, `${ozon}/${shipment.id}/refresh`)).json();
  assert.equal(shipment.lines[0].expiry, itemProps.expiry);
  assert.equal(shipment.lines[0].zone, itemProps.zone);
  const cartons = [{ code: "1000", printCode: null, codeKind: "cargoId", items: [{ sku: "SKU-A", qty: 10, ...itemProps }] }];
  const saved = await call({ revision: shipment.revision, cartons, confirm: true }, `${ozon}/${shipment.id}`);
  assert.equal(saved.status, 200);
  const mapped = await saved.json() as WbExternalShipment;
  assert.deepEqual(mapped.cartons, cartons);
  assert.deepEqual(await (await call(undefined, `${path}/${wb.id}`)).json(), wb);
  const { shipments } = await (await call(undefined, ozon)).json() as { shipments: WbExternalShipmentSummary[] };
  assert.deepEqual(shipments.map(({ cartonCount, extended, status }) => [cartonCount, extended, status]), [[1, true, "mapped"]]);
  for (const table of ["av2_dispatches", "av2_exports", "av2_cartons", "av2_warehouse_receipts"])
    assert.equal(db.sqlite.prepare(`select count(*) n from ${table}`).get()!.n, 0);
});

test("Ozon проверяет лимит коробов и уникальность ШК, а локальные ID грузомест допускаются в разных заявках", async (t) => {
  const { card, call } = await fixture(t);
  const ozon = "/api/ozon/external-shipments";
  card("SKU-A(OZ)", "OZN9076543210", "1", ["SKU-A(OZ)"], "OZON");
  const createOzon = async (count: number, extended = false) => {
    const response = await call({ id: crypto.randomUUID(), store: 1, destination: "Москва", extended, lines: [{ sku: "SKU-A", qty: count }] }, ozon);
    assert.equal(response.status, 200);
    return await response.json() as WbExternalShipment;
  };
  const carton = (code: string, codeKind: WbExternalCarton["codeKind"]): WbExternalCarton =>
    ({ code, printCode: null, codeKind, items: [{ sku: "SKU-A", qty: 1 }] });
  const save = (shipment: WbExternalShipment, cartons: WbExternalCarton[]) =>
    call({ revision: shipment.revision, cartons, confirm: true }, `${ozon}/${shipment.id}`);
  const codes = Array.from({ length: 31 }, (_, index) => carton(String(index + 1), "cargoId"));
  const tooLarge = await save(await createOzon(codes.length), codes);
  assert.equal(tooLarge.status, 409);
  assert.match((await tooLarge.json()).error, /до 30 коробов/);
  assert.equal((await save(await createOzon(codes.length, true), codes)).status, 200);
  assert.equal((await save(await createOzon(1), [codes[0]])).status, 200);
  const barcode = carton("000000000000123456", "barcode");
  assert.equal((await save(await createOzon(1), [barcode])).status, 200);
  const reused = await save(await createOzon(1), [barcode]);
  assert.equal(reused.status, 409);
  assert.match((await reused.json()).error, /другой отгрузке Ozon/);
});

test("исходный шаблон Ozon хранится приватно с подготовкой и повторно используется после подтверждения", async (t) => {
  const { db, card, call } = await fixture(t);
  const root = "/api/ozon/external-shipments";
  const sku = "TEST-TEMPLATE(OZ)";
  const cargo = { code: "77701001", codeKind: "cargoId", printCode: null, items: [{ sku, qty: 6 }] };
  card(sku, "OZN0000001111", "1", [sku], "OZON");
  async function draft() {
    const response = await call({ id: crypto.randomUUID(), store: 1, destination: "Тест", lines: [{ sku, qty: 6 }] }, root);
    assert.equal(response.status, 200);
    const initial = await response.json() as WbExternalShipment;
    return await (await call({ revision: initial.revision, cartons: [cargo], confirm: false }, `${root}/${initial.id}`)).json() as WbExternalShipment;
  }
  const prepared = await draft();
  const another = await draft();
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Состав поставки");
  const header = ["ID грузоместа", "Артикул товара", "ШК товара", "Количество", "Зона размещения"];
  sheet.addRow(header);
  sheet.addRow([cargo.code]);
  book.addWorksheet("Инструкция").getCell("A1").value = "Исходная инструкция Ozon";
  const buffer = await book.xlsx.writeBuffer();
  await validateOzonExternalTemplate(prepared, buffer);

  const stored = new Map<string, Uint8Array>();
  let unavailable = false;
  const files: FileStore = {
    get: async (key) => stored.has(key) ? { body: stored.get(key)!.slice(), contentType: ozonExternalTemplateType } : null,
    put: async (key, bytes) => {
      if (unavailable) throw Error("Хранилище недоступно");
      stored.set(key, bytes);
    },
  };
  const useTemplate = (
    shipment: WbExternalShipment, method: "HEAD" | "GET" | "PUT", role: "owner" | "manager" | "collector" = "manager",
    body = buffer, requestOrigin = origin, path = root,
  ) => api(new Request(`${origin}${path}/${shipment.id}/template?revision=${shipment.revision}`, {
    method,
    headers: method === "PUT" ? { "content-type": ozonExternalTemplateType, origin: requestOrigin } : undefined,
    body: method === "PUT" ? body : undefined,
  }), db, role, role, files);
  assert.equal((await useTemplate(prepared, "HEAD")).status, 404);
  assert.equal((await useTemplate(prepared, "PUT", "collector")).status, 403);
  assert.equal((await useTemplate(prepared, "PUT", "manager", buffer, "https://outside.test")).status, 403);
  assert.equal((await useTemplate({ ...prepared, revision: 1 }, "PUT")).status, 409);
  assert.equal((await useTemplate(prepared, "PUT", "manager", new ArrayBuffer(16))).status, 400);
  assert.equal((await useTemplate(prepared, "PUT", "manager", new ArrayBuffer(10_000_001))).status, 413);
  unavailable = true;
  assert.ok(!(await useTemplate(prepared, "PUT")).ok);
  assert.equal(stored.size, 0);
  unavailable = false;
  assert.equal((await useTemplate(prepared, "PUT")).status, 204);
  assert.equal((await useTemplate(prepared, "HEAD")).headers.get("cache-control"), "private, no-store");
  assert.equal((await useTemplate(another, "GET")).status, 404);
  assert.equal((await useTemplate(another, "PUT")).status, 204);
  assert.equal((await useTemplate(prepared, "GET", "collector")).status, 403);
  assert.equal((await useTemplate(prepared, "GET", "owner", buffer, origin, path)).status, 404);

  const saved = await call({ revision: prepared.revision, cartons: [cargo], confirm: true }, `${root}/${prepared.id}`);
  assert.equal(saved.status, 200);
  const reopened = await (await call(undefined, `${root}/${prepared.id}`)).json() as WbExternalShipment;
  assert.equal(reopened.status, "mapped");
  const original = await useTemplate(reopened, "GET", "owner");
  assert.equal(original.status, 200);
  const bytes = await original.arrayBuffer();
  assert.deepEqual(new Uint8Array(bytes), new Uint8Array(buffer));
  const filled = await fillOzonExternalTemplate(reopened, bytes);
  assert.deepEqual(filled.worksheets.map(({ name }) => name), ["Состав поставки", "Инструкция"]);
  assert.deepEqual((filled.worksheets[0].getRow(1).values as string[]).slice(1), header);
  assert.equal(filled.worksheets[0].getCell("A2").value, cargo.code);
  assert.equal(filled.worksheets[0].getCell("D2").value, 6);
  assert.equal(filled.worksheets[1].getCell("A1").text, "Исходная инструкция Ozon");
  const resequenced = await call({ revision: another.revision, cartons: [{ ...cargo, code: "77701002" }], confirm: false },
    `${root}/${another.id}`);
  assert.equal(resequenced.status, 200);
  const updated = await resequenced.json() as WbExternalShipment;
  assert.equal((await useTemplate(updated, "GET")).status, 404);
  await assert.rejects(validateOzonExternalTemplate(updated, bytes), /Коды в шаблоне Ozon отличаются/);
});

for (const market of ["WB", "OZON"] as const) {
  test(`${market}: внешняя и обычная отгрузка резервируют ШК в обоих порядках и при одновременной записи`, async (t) => {
    const { db, card, call } = await fixture(t);
    const operator = await bootstrap(db);
    const prefix = market === "WB" ? "wb" : "ozon";
    const route = `/api/${prefix}/external-shipments`;
    const sku = "TEST-LABEL-CLAIM";
    const barcode = "0001234567890";
    card(sku, barcode, "1", [sku], market);
    const createExternal = async () => {
      const request = { id: crypto.randomUUID(), store: 1, destination: "Тест", lines: [{ sku, qty: 3 }] };
      const response = await call(request, route);
      assert.equal(response.status, 200);
      return await response.json() as WbExternalShipment;
    };
    const confirmExternal = (
      shipment: WbExternalShipment, code: string, printCode: string | null = null,
      codeKind: WbExternalCarton["codeKind"] = "barcode",
    ) => call({
      revision: shipment.revision, confirm: true, cartons: [{ code, codeKind, printCode, items: [{ sku, qty: 3 }] }],
    }, `${route}/${shipment.id}`);

    let number = 0;
    const createRegular = async () => {
      const externalId = `REGULAR-${market}-${++number}`;
      const positions = [{ ...testSupply.positions[0], sku, barcode, externalId: externalId + "|" + sku }];
      await operator.cmd("supply.import", {
        ...testSupply, externalId, title: `${market} Щербинка`, destination: `${market} Щербинка`,
        store: "1", market, positions,
      });
      const supply = (await db.snapshot(null) as Snapshot).supplies.find((item) => item.externalId === externalId)!;
      const [position] = (await db.snapshot(supply.id) as Snapshot).positions;
      await operator.cmd("work.save", { positionId: position.id, employeeId: operator.employee.id, operation: "packing", qty: 3 });
      const box = await operator.cmd("allocation.add", { positionId: position.id, qty: 3, newCarton: true });
      const shipments = db[prefix]!;
      const preview = await shipments.preview(String(box.label));
      assert.deepEqual(preview.issues, []);
      const boxes = preview.groups.flatMap((group) => group.boxes.map(({ id, proof }) => ({ id, proof, cluster: group.cluster })));
      const prepared = await operator.cmd(prefix + ".prepare", { boxes });
      const batch = await shipments.batch(String(prepared.batchId));
      return batch!.groups[0].dispatch.id;
    };
    const labelData = (dispatchId: string, code: string, printCode: string | null = null) => ({
      dispatchId, previousLabelId: null,
      ...(market === "WB" ? { entries: [{ code, printCode }] } : { codes: [code] }),
    });
    const action = prefix + ".assign";
    const code = (suffix: string) => market === "WB" ? `QA-BOX-${suffix}` : `000000000000${suffix}`;
    const collision = /другой отгрузке|другой отгрузкой/;
    const firstExternal = await createExternal();
    const firstRegular = await createRegular();
    const printCode = market === "WB" ? "QA-QR-01" : null;
    const beforeConfirm = await db.revision();
    assert.equal((await confirmExternal(firstExternal, code("01"), printCode)).status, 200);
    assert.equal(await db.revision(), beforeConfirm + 1);
    assert.equal((await confirmExternal(firstExternal, code("01"), printCode)).status, 200);
    assert.equal(await db.revision(), beforeConfirm + 1);
    await assert.rejects(operator.cmd(action, labelData(firstRegular, code("01").toLowerCase())), collision);
    if (market === "WB") {
      await assert.rejects(operator.cmd(action, labelData(firstRegular, code("99"), printCode)), collision);
    }

    await operator.cmd(action, labelData(firstRegular, code("02")));
    const secondExternal = await createExternal();
    const beforeConflict = await db.revision();
    const blocked = await confirmExternal(secondExternal, code("02"));
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, collision);
    assert.equal(await db.revision(), beforeConflict);
    if (market === "OZON") {
      assert.equal((await confirmExternal(secondExternal, code("02"), null, "cargoId")).status, 200);
      assert.equal(await db.revision(), beforeConflict);
    }

    // Let the regular command finish planning, then commit a competing
    // external confirmation just before the regular write transaction.
    const racingRegular = await createRegular();
    const racingExternal = await createExternal();
    const key = crypto.randomUUID();
    let completedExternal = false;
    const regular = createDatabase({
      ...db.store,
      async batch(statements) {
        if (!completedExternal && statements[0]?.args[0] === key) {
          assert.equal((await confirmExternal(racingExternal, code("03"))).status, 200);
          completedExternal = true;
        }
        return db.store.batch(statements);
      },
    });
    await assert.rejects(regular.command(action, labelData(racingRegular, code("03")), key, "test-owner"), collision);
    assert.equal(completedExternal, true);
    assert.equal(db.sqlite.prepare("select id from av2_exports where dispatch_id=? and kind=?")
      .get(racingRegular, prefix + "-labels"), undefined);
    assert.equal(db.sqlite.prepare("select key from av2_commands where key=?").get(key), undefined);
  });
}
