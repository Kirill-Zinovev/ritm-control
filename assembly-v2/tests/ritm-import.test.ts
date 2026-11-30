import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../server/local-db";
import { digest } from "../shared/catalog";
import type { SupplyImport } from "../shared/model";
import type { RitmSupply } from "../shared/ritm";

const shipmentId = "RITM-ROLL-6427";
const title = "OZON СПБ · Магазин 2";
const position = (sku: string, quantity = 50): SupplyImport["positions"][number] => ({
  externalId: `${shipmentId}|uid:${sku}|${sku}`,
  sku,
  name: sku,
  barcode: "OZN-" + sku,
  department: "Рулонная печать",
  plan: quantity,
  unitsPerBox: 100,
  ready: true,
  sourceActive: true,
  cutOperation: "cut",
});
type Row = {
  id: string;
  supply_id: string;
  external_id: string;
  plan: number;
  ready: number;
  source_active: number;
};
async function setup() {
  const db = await openDatabase();
  const cmd = (action: string, payload: Record<string, unknown>) =>
    db.command(action, payload, crypto.randomUUID(), "test-owner");
  const group = async (externalId: string, shop: string,
    positions: SupplyImport["positions"], active = true) => {
    const imported: SupplyImport = { externalId, originShipmentId: shipmentId,
      title, market: "OZON", store: shop, destination: title, sourceVersion: 1,
      sourceActive: active, positions };
    return String((await cmd("supply.import", imported as unknown as Record<string, unknown>)).supplyId);
  };
  const source = (positions: SupplyImport["positions"]): RitmSupply => ({
    shipmentId, title, market: "OZON", locked: false,
    positions: positions.map(p => ({ positionId: p.externalId, sku: p.sku, name: p.name,
      quantity: p.plan, sourceId: "roll-printing", sheetId: 6427, row: 5,
      rawUid: p.sku, store: "2", storeStatus: "matched" })),
  });
  const sync = async (incoming: RitmSupply, sourceRevision: number) =>
    cmd("ritm.import", { source: incoming, sourceRevision,
      fingerprint: await digest(JSON.stringify(incoming)) });
  const rows = (externalId: string): Row[] => db.sqlite.prepare(
    "select id,supply_id,external_id,plan,ready,source_active from av2_positions where external_id=? order by id",
  ).all(externalId).map(row => ({ ...row })) as unknown as Row[];
  return { db, cmd, group, source, sync, rows };
}

for (const historicalFirst of [true, false]) {
  test(`RITM preserves an owner-confirmed row across two physical groups of one shop (${historicalFirst ? "historical first" : "active first"})`, async t => {
    const c = await setup();
    t.after(() => c.db.sqlite.close());
    const current = position("KD0025.A6700");
    const old = { ...position("HISTORICAL-ROW", 7), sourceActive: false, ready: false };
    let currentGroup = "";
    let historicalGroup = "";
    for (const historical of historicalFirst ? [true, false] : [false, true]) {
      if (historical) historicalGroup = await c.group("old-shop-2", "2", [old], false);
      else currentGroup = await c.group("owner-confirmed-shop-2", "2", [current]);
    }
    const [before] = c.rows(current.externalId);
    await c.cmd("employee.create", { name: "Тест: исходная работа" });
    const employeeId = String(c.db.sqlite.prepare("select id from av2_employees").get()!.id);
    await c.cmd("work.save", { positionId: before.id, employeeId, operation: "packing", qty: 3 });
    const work = c.db.sqlite.prepare("select * from av2_work").all();
    const outbox = c.db.sqlite.prepare("select * from av2_ritm_work_outbox").all();
    const incoming = c.source([current]);
    incoming.positions[0].quantity = 51;
    for (const revision of [10, 11]) {
      const result = await c.sync(incoming, revision);
      assert.deepEqual(result.issues, []);
      assert.deepEqual(c.rows(current.externalId), [{ ...before, plan: 51 }]);
      assert.equal(c.rows(current.externalId)[0].supply_id, currentGroup);
      assert.equal(c.rows(old.externalId)[0].supply_id, historicalGroup);
      assert.equal(c.rows(old.externalId)[0].source_active, 0);
      assert.deepEqual(c.db.sqlite.prepare("select * from av2_work").all(), work);
      assert.deepEqual(c.db.sqlite.prepare("select * from av2_ritm_work_outbox").all(), outbox);
    }
  });
}

test("an unknown scope is not promoted over an existing confirmed shop, including an empty group", async t => {
  const c = await setup();
  t.after(() => c.db.sqlite.close());
  const waiting = { ...position("WAITING"), barcode: "", unitsPerBox: null };
  const unknownGroup = await c.group("unknown-shop", "Не подтверждён", [waiting]);
  const emptyGroupId = crypto.randomUUID();
  c.db.sqlite.prepare(`insert into av2_supplies(id,external_id,title,market,store,destination,
    source_version,source_payload,created_at,origin_shipment_id,source_active,is_demo)
    values(?,?,?,'OZON','2',?,1,'{}',?,?,1,0)`)
    .run(emptyGroupId, "empty-confirmed-shop-2", title, title, new Date().toISOString(), shipmentId);
  const [before] = c.rows(waiting.externalId);
  const result = await c.sync(c.source([waiting]), 10);
  assert.ok((result.issues as unknown[]).length);
  assert.deepEqual(c.rows(waiting.externalId), [{ ...before, ready: 0, source_active: 0 }]);
  assert.equal(c.db.sqlite.prepare("select store from av2_supplies where id=?").get(unknownGroup)?.store,
    "Не подтверждён");
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_positions where supply_id=?").get(emptyGroupId)?.n, 0);
});

test("an audited store duplicate stays archived in its original group when its source ID is still incoming", async t => {
  const c = await setup();
  t.after(() => c.db.sqlite.close());
  const current = position("KD0025.A6700");
  const duplicateGroup = await c.group("unknown-duplicate", "Не подтверждён",
    [{ ...current, barcode: "", plan: 17, ready: false, sourceActive: false }]);
  const [duplicate] = c.rows(current.externalId);
  const survivor = position("OTHER-UNKNOWN");
  await c.group("other-unknown", "Не подтверждён", [survivor]);
  const target = await c.group("confirmed-canonical", "2", [current]);
  const canonical = c.rows(current.externalId).find(p => p.supply_id === target)!;
  c.db.sqlite.prepare(`insert into av2_quality_repairs(id,kind,entity_id,"before","after",evidence,actor,created_at)
    values(?,'position.storeDuplicate',?,'{}','{}','{}','test-owner',?)`)
    .run(crypto.randomUUID(), duplicate.id, new Date().toISOString());
  c.db.sqlite.prepare("update av2_supplies set source_active=0 where id=?").run(duplicateGroup);
  const incoming = c.source([current]);
  incoming.positions[0].quantity = 60;
  for (const revision of [10, 11]) {
    const result = await c.sync(incoming, revision);
    assert.deepEqual(result.issues, []);
    assert.equal(c.rows(current.externalId).length, 2);
    assert.deepEqual(c.rows(current.externalId).find(p => p.id === canonical.id), { ...canonical, plan: 60 });
    assert.deepEqual(c.rows(current.externalId).find(p => p.id === duplicate.id), duplicate);
    assert.equal(c.db.sqlite.prepare("select source_active from av2_supplies where id=?").get(duplicateGroup)?.source_active, 0);
    assert.equal(c.rows(survivor.externalId)[0].source_active, 0);
  }
});

test("an unrelated unresolved duplicate preserves its real work without blocking another source row", async t => {
  const c = await setup();
  t.after(() => c.db.sqlite.close());
  const untouched = position("DUPLICATE-WITH-WORK");
  const current = position("KD0025.A6700");
  await c.group("unknown-history", "Не подтверждён", [untouched]);
  const target = await c.group("confirmed-history", "2", [untouched, current]);
  const duplicateRows = c.rows(untouched.externalId);
  await c.cmd("employee.create", { name: "Тест: история дубля" });
  const employeeId = String(c.db.sqlite.prepare("select id from av2_employees").get()!.id);
  await c.cmd("work.save", { positionId: duplicateRows[0].id, employeeId, operation: "packing", qty: 4 });
  const work = c.db.sqlite.prepare("select * from av2_work").all();
  const [before] = c.rows(current.externalId);
  const incoming = c.source([untouched, current]);
  incoming.positions[0].quantity = 999;
  incoming.positions[1].quantity = 65;
  const result = await c.sync(incoming, 10);
  assert.equal((result.issues as { message: string }[]).length, 1);
  assert.match((result.issues as { message: string }[])[0].message, /DUPLICATE-WITH-WORK/);
  assert.deepEqual(c.rows(untouched.externalId), duplicateRows);
  assert.deepEqual(c.rows(current.externalId), [{ ...before, plan: 65 }]);
  assert.equal(c.rows(current.externalId)[0].supply_id, target);
  assert.deepEqual(c.db.sqlite.prepare("select * from av2_work").all(), work);
  await c.sync(c.source([current]), 11);
  assert.deepEqual(c.rows(untouched.externalId), duplicateRows.map(row => ({ ...row, ready: 0, source_active: 0 })));
  assert.equal(c.db.sqlite.prepare("select source_active from av2_supplies where external_id='unknown-history'")
    .get()?.source_active, 0);
  assert.deepEqual(c.db.sqlite.prepare("select * from av2_work").all(), work);
});
