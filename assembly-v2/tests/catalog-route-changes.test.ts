import assert from "node:assert/strict";
import test from "node:test";
import { digest } from "../shared/catalog";
import { hmac } from "../server/access";
import { openDatabase } from "../server/local-db";
import worker, { type Env } from "../server/worker";
import { bootstrap, fixture as supplyFixture } from "./fixtures";

const endpoint = "/api/ritm/catalog-route-changes";
const origin = "https://assembly.test";
const at = "2026-12-01T10:00:00.000Z";
const secret = "49".repeat(32);
const owner = "test-owner";

async function fixture(t: { after(callback: () => void): void }, route = endpoint) {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  type Value = string | number | null;
  type Result = { results: Record<string, unknown>[] };
  type Prepared = {
    bind(...args: Value[]): Prepared;
    all(): Promise<Result>;
    execute(): Result;
  };
  const prepare = (sql: string, args: Value[] = []): Prepared => {
    const execute = () => ({ results: db.sqlite.prepare(sql).all(...args) });
    return { bind: (...next) => prepare(sql, next), all: async () => execute(), execute };
  };
  let beforeBatch: (() => Promise<void>) | undefined;
  const env: Env = {
    RITM_ASSEMBLY_V2_FEED_SECRET: secret,
    AV2_OWNER_USER_ID: owner,
    DB: { prepare, async batch(statements: Prepared[]) {
      if (statements.length === 3 && beforeBatch) {
        const run = beforeBatch;
        beforeBatch = undefined;
        await run();
      }
      db.sqlite.exec("begin immediate");
      try {
        const result = statements.map(statement => statement.execute());
        db.sqlite.exec("commit");
        return result;
      } catch (error) {
        db.sqlite.exec("rollback");
        throw error;
      }
    } },
  };
  const request = (body: string, headers: Record<string, string> = {}) => new Request(origin + route, {
    method: "POST", body, headers: { "content-type": "application/json", ...headers },
  });
  const signed = async (input: unknown) => {
    const body = JSON.stringify(input);
    const issued = String(Date.now()), nonce = crypto.randomUUID();
    const signature = await hmac(secret, JSON.stringify([1, "POST", route, issued, nonce, await digest(body)]));
    return request(body, {
      "x-assembly-v2-at": issued, "x-assembly-v2-nonce": nonce, "x-assembly-v2-signature": signature,
    });
  };
  const serve = (req: Request) => worker.fetch(req, env);
  return { db, request, signed, serve,
    interceptHoldTransaction: (callback: () => Promise<void>) => { beforeBatch = callback; } };
}

function card(market: string, store: string, sku: string, machine: string, printExtension: string, editRevision: number) {
  return { id: JSON.stringify([market, store, sku]), market, store, sku, machine, printExtension, editRevision,
    photoUrl: "https://fixture.invalid/unrelated-media", name: "Изделие" };
}

test("Лента отдаёт действующие смены маршрута и читает несколько правок с одинаковым временем", async t => {
  const { db, signed, serve } = await fixture(t);
  const prior = card("OZON", "1", "SAMPLE.ONE", "2-GO", "CBI", 1);
  const after = { ...prior, machine: "XEROX", printExtension: "X", editRevision: 2 };
  const renamed = { ...after, name: "Новое название", editRevision: 3 };
  const independent = card("WB", "2", "SAMPLE.ONE", "УФ", "CP", 1);
  const extension = { ...independent, printExtension: "CBI", editRevision: 2 };
  const obsolete = card("OZON", "2", "SAMPLE.TWO", "2-GO", "CBI", 1);
  const oldChange = { ...obsolete, machine: "XEROX", printExtension: "X", editRevision: 2 };
  const restored = { ...obsolete, editRevision: 3 };
  const save = db.sqlite.prepare(`insert into av2_catalog_products
    (entry_id,market,store,sku,search,machine,review,data,revision,actor,updated_at)
    values(?,?,?,?,?,?,0,?,?,?,?)`);
  for (const product of [renamed, extension, restored]) save.run(
    product.id, product.market, product.store, product.sku, product.sku, product.machine,
    JSON.stringify(product), product.editRevision, "fixture", at);
  const audit = db.sqlite.prepare(`insert into av2_quality_repairs
    (id,kind,entity_id,"before","after",evidence,actor,created_at)
    values(?,'catalog.edit',?,?,?,'fixture','fixture',?)`);
  const ids = [
    "9ae0b065-0c1e-4d58-ae7e-2b41cfdf57f5",
    "3712b736-03d7-4a14-8b2f-92b393a48b49",
    "c797ed4a-9b25-4c96-a1c3-78397b63690d",
    "1f3a919d-ee3e-4fa7-8cb0-3f5b5c0261b6",
  ];
  for (const [index, [before, current]] of [
    [prior, after], [after, renamed], [obsolete, oldChange], [independent, extension],
  ].entries()) {
    audit.run(ids[index], current.id + ":" + current.editRevision, JSON.stringify(before), JSON.stringify(current), at);
  }
  const beforeRevision = await db.revision();
  const first = await serve(await signed({ cursor: null, limit: 1 }));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const one = await first.json();
  assert.deepEqual(one.changes, [{
    id: ids[0], createdAt: at, revision: 2, currentRevision: 3,
    before: { id: prior.id, market: "OZON", store: "1", article: "SAMPLE.ONE", machine: "2-GO", printExtension: "CBI" },
    after: { id: prior.id, market: "OZON", store: "1", article: "SAMPLE.ONE", machine: "XEROX", printExtension: "X" },
  }]);
  assert.equal(one.hasMore, true);
  const filtered = await (await serve(await signed({ cursor: one.nextCursor, limit: 2 }))).json();
  assert.deepEqual(filtered.changes, []);
  assert.notEqual(filtered.nextCursor, one.nextCursor);
  assert.equal(filtered.hasMore, true);
  const last = await (await serve(await signed({ cursor: filtered.nextCursor }))).json();
  assert.deepEqual(last.changes.map((item: { id: string }) => item.id), [ids[3]]);
  assert.equal(last.changes[0].before.market, "WB");
  assert.equal(last.changes[0].before.store, "2");
  assert.equal(last.hasMore, false);
  const noChanges = await (await serve(await signed({ cursor: last.nextCursor }))).json();
  assert.deepEqual(noChanges, { ok: true, changes: [], nextCursor: last.nextCursor, hasMore: false });
  assert.equal(await db.revision(), beforeRevision);
  assert.equal(db.sqlite.prepare("select count(*) n from av2_ritm_work_outbox").get()?.n, 0);
});

test("Лента требует сервисную подпись, исключает повторы и проверяет курсор", async t => {
  const { request, signed, serve } = await fixture(t);
  assert.equal((await serve(request(JSON.stringify({ cursor: null })))).status, 401);
  assert.equal((await serve(request(JSON.stringify({ cursor: null }), { "oai-authenticated-user-id": owner }))).status, 403);
  assert.equal((await serve(await signed({ cursor: null, limit: 101 }))).status, 400);
  assert.equal((await serve(await signed({ cursor: "malformed" }))).status, 400);
  const stale = await serve(await signed({ cursor: "v1:10:71a8ab30-8f8a-4af3-b90a-ce042a18f8a4" }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "CATALOG_ROUTE_CURSOR_STALE");
  const valid = await signed({ cursor: null });
  const tampered = new Request(valid.clone(), { body: JSON.stringify({ cursor: null, limit: 2 }) });
  assert.equal((await serve(tampered)).status, 401);
  assert.equal((await serve(valid.clone())).status, 200);
  assert.equal((await serve(valid)).status, 409);
});

test("Сверка маршрута учитывает точную позицию, отменённую работу и неоднозначный источник", async t => {
  const { db, request, signed, serve } = await fixture(t, "/api/ritm/catalog-route-probe");
  const f = await bootstrap(db);
  const shipmentId = "RITM-ROLL-109";
  const externalId = shipmentId + "|uid:sample-one|ДЕМО-101";
  const probe = { shipmentId, externalId };
  const importSupply = (store: string) => f.cmd("supply.import", {
    ...supplyFixture, externalId: shipmentId + "|store:" + store, originShipmentId: shipmentId, store,
    positions: [{ ...supplyFixture.positions[0], externalId }],
  });
  assert.equal((await serve(request(JSON.stringify(probe)))).status, 401);
  assert.equal((await serve(request(JSON.stringify(probe), { "oai-authenticated-user-id": owner }))).status, 403);
  assert.equal((await serve(await signed({ shipmentId, externalId: "other|test" }))).status, 400);
  const read = async () => {
    const response = await serve(await signed(probe));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await read()).reason, "missing");
  await importSupply("1");
  const candidate = await read();
  assert.equal(candidate.matched, true);
  assert.equal(candidate.safe, true);
  assert.equal(candidate.hasWork, false);
  assert.deepEqual(candidate.position, {
    id: candidate.position.id,
    supplyId: shipmentId, positionId: externalId, sku: "ДЕМО-101", market: "OZON", store: "1",
    plan: 500, department: "Рулонная печать", cutOperation: "cut", active: true, supplyActive: true, ready: true,
    packed: 0, boxed: 0, cut: 0, assemblyCut: 0, sent: 0, cartons: [],
    workRecords: 0, allocationRecords: 0, warehouseReceipts: 0, activeCartonCount: 0, dispatchRecords: 0,
  });

  await f.cmd("work.save", {
    positionId: candidate.position.id, employeeId: f.employee.id, operation: "packing", qty: 5,
  });
  await f.cmd("allocation.add", { positionId: candidate.position.id, qty: 5, newCarton: true });
  const { id: workId } = db.sqlite.prepare("select id from av2_work where position_id=?").get(candidate.position.id)!;
  await f.cmd("work.cancel", { workId, reason: "Ошибка выбора" });
  const previous = await read();
  assert.equal(previous.position.packed, 0);
  assert.equal(previous.position.workRecords, 1);
  assert.equal(previous.position.allocationRecords, 1);
  assert.deepEqual(previous.position.cartons, []);
  assert.equal(previous.safe, false);
  assert.equal(previous.hasWork, true);
  assert.equal(previous.reason, "has-work");

  await importSupply("2");
  const ambiguous = await read();
  assert.equal(ambiguous.reason, "ambiguous");
  assert.equal(ambiguous.position, null);
  assert.equal(ambiguous.safe, false);
});

test("Перенос удерживает работу при обновлении поставки и освобождает позицию после отмены", async t => {
  const { db, request, signed, serve } = await fixture(t, "/api/ritm/catalog-route-hold");
  const f = await bootstrap(db);
  const shipmentId = "RITM-ROLL-109";
  const externalId = shipmentId + "|uid:sample-one|ДЕМО-101";
  const moveId = "test-route-move-0001";
  const base = { shipmentId, externalId, moveId };
  const importSupply = (sourceVersion: number, ready: boolean, sourceActive = true) => f.cmd("supply.import", {
    ...supplyFixture, externalId: shipmentId + "|store:1", originShipmentId: shipmentId, sourceVersion,
    positions: [{ ...supplyFixture.positions[0], externalId, ready, sourceActive }],
  });
  const invoke = async (action: string, key = moveId, requireInactive?: true) => {
    const response = await serve(await signed({ ...base, moveId: key, action, requireInactive }));
    return { status: response.status, output: await response.json() };
  };
  await importSupply(1, true);
  assert.equal((await serve(request(JSON.stringify({ ...base, action: "hold" })))).status, 401);
  assert.equal((await serve(request(JSON.stringify({ ...base, action: "hold" }), { "oai-authenticated-user-id": owner }))).status, 403);
  const initialRev = await db.revision();
  const held = await invoke("hold");
  assert.equal(held.status, 200);
  assert.equal(held.output.position.ready, false);
  assert.deepEqual(held.output.hold, { moveId, state: "held" });
  assert.equal(await db.revision(), initialRev + 1);
  assert.equal((await invoke("hold")).status, 200);
  assert.equal(await db.revision(), initialRev + 1);
  assert.equal((await invoke("hold", "another-route-move-0002")).status, 409);
  assert.equal((await invoke("release", "another-route-move-0002")).output.hold.state, "released");
  assert.equal((await invoke("hold")).output.hold.moveId, moveId);
  const positionId = held.output.position.id;
  const work = { positionId, employeeId: f.employee.id, operation: "packing", qty: 5 };
  await importSupply(2, true);
  assert.equal((await invoke("hold")).output.position.ready, false);
  await assert.rejects(() => f.cmd("work.save", work), /готовность/u);
  const id = held.output.position.id;
  const position = db.sqlite.prepare("select supply_id from av2_positions where id=?").get(id)!;
  assert.throws(() => db.sqlite.prepare(`
    insert into av2_work(id,supply_id,position_id,employee_id,employee_name,operation,qty,actor,created_at)
    values(?,?,?,?,?,'packing',5,'fixture',?)`).run("stale-work", position.supply_id, id, f.employee.id, "Сотрудник", at),
  /ASSEMBLY_POSITION_NOT_READY/);
  await importSupply(3, false);
  const released = await invoke("release");
  assert.equal(released.status, 200);
  assert.deepEqual(released.output.hold, { moveId, state: "released" });
  assert.equal(released.output.position.ready, false);
  assert.equal((await invoke("release")).output.hold.state, "released");
  assert.equal((await invoke("hold")).status, 409);
  await importSupply(4, true);
  assert.equal((await invoke("hold", "another-route-move-0002")).status, 409);
  const secondMove = "test-route-move-0002";
  assert.equal((await invoke("hold", secondMove)).status, 200);
  assert.equal((await invoke("release", secondMove)).output.position.ready, true);
  const thirdMove = "test-route-move-0003";
  assert.equal((await invoke("hold", thirdMove)).status, 200);
  assert.equal((await invoke("release", thirdMove, true)).output.code, "CATALOG_ROUTE_SOURCE_STILL_ACTIVE");
  await importSupply(5, false, false);
  assert.equal((await invoke("release", thirdMove)).status, 409);
  const inactive = await invoke("release", thirdMove, true);
  assert.equal(inactive.status, 200);
  assert.equal(inactive.output.position.active, false);
  assert.equal(inactive.output.hold.state, "retired");
  assert.equal((await invoke("release", thirdMove, true)).output.hold.state, "retired");
  assert.equal((await invoke("release", thirdMove)).output.code, "CATALOG_ROUTE_HOLD_RETIRED");
  await importSupply(6, true);
  assert.deepEqual(db.sqlite.prepare("select ready,source_active from av2_positions where id=?").get(positionId),
    Object.assign(Object.create(null), { ready: 0, source_active: 0 }));
  assert.equal(db.sqlite.prepare("select count(*) n from av2_ritm_work_outbox").get()?.n, 0);
});

test("Начатая одновременно упаковка выигрывает у неподтверждённой блокировки переноса", async t => {
  const { db, signed, serve, interceptHoldTransaction } = await fixture(t, "/api/ritm/catalog-route-hold");
  const f = await bootstrap(db);
  const shipmentId = "RITM-ROLL-109";
  const externalId = shipmentId + "|uid:sample-one|ДЕМО-101";
  await f.cmd("supply.import", {
    ...supplyFixture, externalId: shipmentId + "|store:1", originShipmentId: shipmentId,
    positions: [{ ...supplyFixture.positions[0], externalId }],
  });
  const { id } = db.sqlite.prepare("select id from av2_positions where external_id=?").get(externalId)!;
  interceptHoldTransaction(async () => {
    await f.cmd("work.save", { positionId: id, employeeId: f.employee.id, operation: "packing", qty: 5 });
  });
  const input = { shipmentId, externalId, moveId: "test-route-race-00001", action: "hold" };
  const response = await serve(await signed(input));
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "CATALOG_ROUTE_HOLD_RETRY");
  const retry = await (await serve(await signed(input))).json();
  assert.equal(retry.reason, "has-work");
  assert.equal(retry.position.packed, 5);
  assert.equal(retry.position.ready, true);
  assert.equal(retry.hold, null);
});
