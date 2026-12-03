import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../server/local-db";
import { bootstrap, fixture } from "./fixtures";
import type { Snapshot, Supply } from "../shared/model";
import { collectorDirectionTitle, directionLockState, groupDirections, workingDirectionSources } from "../shared/directions";
import { readRitmWarehousePage } from "../server/ritm-warehouse";

test("Ozon Yaroslavl groups collector shipments within the confirmed store", () => {
  const first: Supply = {
    id: "yaroslavl-17", externalId: "ritm-17", sourceVersion: 1,
    market: "OZON", store: "1", destination: "Ярославль",
    title: "OZON Ярославль 17.11.2026 (1 магазин)",
  };
  const second = { ...first, id: "yaroslavl-25", externalId: "ritm-25", title: "Ozon Ярославль - 1 магазин - 25.11.26" };
  const otherStore = { ...first, id: "yaroslavl-16", externalId: "ritm-16", store: "2", title: "OZON Ярославль 16.11.2026 (2 магазин)" };
  const cards = groupDirections([first, second, otherStore], second.id);
  assert.deepEqual(cards.map(card => card.id), [second.id, otherStore.id]);
  assert.deepEqual(cards[0].sources, [first, second]);
  assert.deepEqual(cards[1].sources, [otherStore]);
  assert.deepEqual(cards.map(collectorDirectionTitle), ["Ярославль · Магазин 1", "Ярославль · Магазин 2"]);
  assert.equal(collectorDirectionTitle({ ...first, store: "2", title: "ОЗОН Питер 2-й магазин" }), "СПБ · Магазин 2");
  assert.equal(collectorDirectionTitle({ ...first, store: "2", title: "Ozon Уфа 17.11 (2 магазин)" }), "Уфа · Магазин 2");
  assert.equal(collectorDirectionTitle({ ...first, title: "Ozon Красноярск - 1 магазин - (25.11)" }), "Красноярск · Магазин 1");
  assert.equal(collectorDirectionTitle({ ...first, store: "2", market: "WB", title: "WB ДАЧА 2" }), "ДАЧА · Магазин 2");
  assert.equal(collectorDirectionTitle({ ...first, store: "", title: "OZON Ярославль" }), "Ярославль");
});

test("direction lock status reflects all active shipments without counting archived neighbors", () => {
  const locked: Supply = { id: "locked", externalId: "ritm-17", sourceVersion: 1,
    market: "OZON", store: "1", destination: "Ярославль",
    title: "OZON Ярославль 17.11.2026 (1 магазин)", sourceActive: true, sourceLocked: true };
  const open = { ...locked, id: "open", externalId: "ritm-25", title: "OZON Ярославль 25.11 (1 магазин)", sourceLocked: false };
  for (const [sources, expected] of [
    [[locked, open], "partial"],
    [[locked, { ...open, sourceActive: false }], "locked"],
    [[{ ...locked, sourceActive: false }, open], "open"],
  ] as const) {
    const [direction] = groupDirections([...sources], locked.id);
    assert.equal(directionLockState(direction.sources), expected);
    assert.equal(direction.sourceLocked, expected === "locked");
    assert.equal(direction.sources[0].title, locked.title);
    assert.equal(direction.sources[0].sourceLocked, true);
  }
});

test("exact supplies within one city and store complete and reopen independently", async (t) => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const f = await bootstrap(db);
  const addSource = async (externalId: string, store: string) => {
    const result = await f.cmd("supply.import", {
      ...fixture, externalId, title: `OZON Ярославль · магазин ${store}`, store,
      positions: [{ ...fixture.positions[0], externalId: externalId + "-position", plan: 5 }],
    });
    const id = String(result.supplyId);
    const snapshot = await db.snapshot(id) as Snapshot;
    return { id, position: snapshot.positions[0].id };
  };
  const first = await addSource("packing-first", "1");
  const second = await addSource("packing-second", "1");
  const otherStore = await addSource("packing-other-store", "2");
  const snapshot = async () => await db.snapshot(first.id, true, true) as Snapshot;
  const source = (state: Snapshot, id: string) => state.sourceSupplies?.find(s => s.id === id);
  const working = (state: Snapshot) => workingDirectionSources(state.supplies.find(s => s.id === first.id)!).map(s => s.id);
  const pack = (positionId: string, qty: number) => f.cmd("work.save", {
    positionId, employeeId: f.employee.id, operation: "packing", qty,
  });

  await pack(first.position, 7);
  await pack(second.position, 3);
  const partial = await snapshot();
  assert.equal(partial.progress.packed, partial.progress.plan);
  assert.equal(source(partial, first.id)?.packingComplete, true);
  assert.equal(source(partial, second.id)?.packingComplete, false);
  assert.deepEqual(working(partial), [second.id]);

  await pack(second.position, 2);
  const complete = await snapshot();
  assert.equal(source(complete, first.id)?.packingComplete, true);
  assert.equal(source(complete, second.id)?.packingComplete, true);
  assert.equal(source(complete, otherStore.id)?.packingComplete, false);
  assert.deepEqual(working(complete), []);
  assert.ok(complete.positions.every(position => position.boxed === 0));
  assert.equal(source(complete, first.id)?.schedule, undefined);
  assert.equal(source(complete, second.id)?.schedule, undefined);

  const work = complete.works.find(w => w.positionId === second.position && w.qty === 2);
  assert.ok(work);
  await f.cmd("work.cancel", { workId: work.id, reason: "Ошибка упаковки" });
  const reopened = await snapshot();
  assert.equal(source(reopened, first.id)?.packingComplete, true);
  assert.equal(source(reopened, second.id)?.packingComplete, false);
  assert.deepEqual(working(reopened), [second.id]);

  db.sqlite.prepare("update av2_supplies set source_active=0 where id=?").run(second.id);
  const archived = await snapshot();
  assert.equal(source(archived, second.id)?.sourceActive, false);
  assert.deepEqual(archived.supplies.find(s => s.id === first.id)?.sources?.map(s => s.id), [first.id]);
});

async function setup(t: { after(fn: () => void): void }) {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const f = await bootstrap(db);
  const state = async () => (await db.snapshot(f.supply.id)) as Snapshot;
  const pack = async (qty: number) => {
    await f.cmd("work.save", {
      positionId: f.a.id,
      employeeId: f.employee.id,
      operation: "packing",
      qty,
    });
    return (await state()).works.find((w) => !w.canceled)!;
  };
  const box = async () =>
    String((await f.cmd("carton.create", { supplyId: f.supply.id })).cartonId);
  const add = (qty: number, cartonId: string) =>
    f.cmd("allocation.add", { positionId: f.a.id, qty, cartonId });
  return { ...f, db, state, pack, box, add };
}
test("cancel packing removes only that FIFO share, including partial allocations; replay retains history and coefficients", async (t) => {
  const f = await setup(t),
    first = await f.pack(30);
  await new Promise((r) => setTimeout(r, 3));
  const second = await f.pack(20),
    box = await f.box();
  await f.add(40, box);
  const before = await f.state(),
    key = crypto.randomUUID(),
    payload = { workId: first.id, reason: "Ошибка упаковки" };
  await Promise.all([
    f.cmd("work.cancel", payload, key),
    f.cmd("work.cancel", payload, key),
  ]);
  const s = await f.state();
  assert.equal(s.positions[0].packing, 20);
  assert.equal(s.positions[0].boxed, 10);
  assert.equal(s.cartons[0].qty, 10);
  assert.equal(s.works.find((w) => w.id === first.id)?.canceled, true);
  assert.equal(s.works.find((w) => w.id === second.id)?.canceled, false);
  assert.equal(
    f.db.sqlite
      .prepare("select count(*) n from av2_corrections where work_id=?")
      .get(first.id)?.n,
    1,
  );
  assert.equal(
    f.db.sqlite.prepare("select count(*) n from av2_quality_repairs").get()?.n,
    1,
  );
  assert.equal(s.cartons[0].items[0].id, before.cartons[0].items[0].id);
});
test("packing across two boxes is removed atomically and closed cartons reopen; other products remain", async (t) => {
  const f = await setup(t),
    work = await f.pack(30),
    one = await f.box(),
    two = await f.box();
  await f.add(10, one);
  await f.add(20, two);
  await f.cmd("work.save", {
    positionId: f.b.id,
    employeeId: f.employee.id,
    operation: "packing",
    qty: 5,
    cartonId: one,
  });
  const b = (await f.state()).cartons.find((c) => c.id === one)!;
  await f.cmd("carton.close", {
    cartonId: one,
    items: b.items
      .map((i) => ({ id: i.id, qty: i.qty }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
  await f.cmd("work.cancel", { workId: work.id, reason: "Ошибка ввода" });
  const s = await f.state();
  assert.equal(s.positions.find((p) => p.id === f.a.id)?.packing, 0);
  assert.equal(s.positions.find((p) => p.id === f.a.id)?.boxed, 0);
  assert.equal(s.cartons.find((c) => c.id === one)?.state, "open");
  assert.equal(s.cartons.find((c) => c.id === one)?.qty, 5);
  assert.equal(s.cartons.find((c) => c.id === two)?.qty, 0);
  assert.equal(s.positions.find((p) => p.id === f.b.id)?.packing, 5);
});
test("a selected departure blocks the entire cancellation without changing any other carton or work", async (t) => {
  const f = await setup(t),
    work = await f.pack(20),
    one = await f.box(),
    two = await f.box();
  await f.add(10, one);
  await f.add(10, two);
  const b = (await f.state()).cartons.find((c) => c.id === two)!;
  await f.cmd("carton.close", {
    cartonId: two,
    items: b.items.map((i) => ({ id: i.id, qty: i.qty })),
  });
  await f.cmd("dispatch.create", { cartonIds: [two] });
  const before = await f.state();
  await assert.rejects(
    f.cmd("work.cancel", { workId: work.id, reason: "Ошибка ввода" }),
    /отгруз/,
  );
  assert.deepEqual(await f.state(), before);
  assert.equal(
    f.db.sqlite.prepare("select count(*) n from av2_quality_repairs").get()?.n,
    0,
  );
});
test("partial imported carton corrections are visible as native changes to RITM; cutting never removes packing", async (t) => {
  const f = await setup(t),
    work = await f.pack(10);
  await f.pack(20);
  const box = await f.box();
  await f.add(25, box);
  const row = f.db.sqlite.prepare("select * from av2_allocations").get()!;
  f.db.sqlite.prepare("delete from av2_allocations where id=?").run(row.id);
  f.db.sqlite
    .prepare(
      "insert into av2_legacy_allocations(id,carton_id,position_id,qty,units_per_box,created_at,actor) values(?,?,?,?,?,?,?)",
    )
    .run(row.id, box, f.a.id, 25, row.units_per_box, row.created_at, "legacy");
  await f.cmd("work.cancel", { workId: work.id, reason: "Ошибка упаковки" });
  assert.equal((await f.state()).cartons[0].qty, 15);
  await f.cmd("work.save", {
    positionId: f.a.id,
    employeeId: f.employee.id,
    operation: "cut",
    qty: 10,
  });
  const cut = (await f.state()).works.find((w) => w.operation === "cut")!;
  await f.cmd("work.cancel", { workId: cut.id, reason: "Ошибка резки" });
  assert.equal((await f.state()).cartons[0].qty, 15);
  const page = await readRitmWarehousePage(
    f.db.store,
    new URL("https://test/api/ritm/warehouse"),
  );
  assert.equal(
    (page as { cartons: { quantity: number; modifiedInV2: boolean }[] })
      .cartons[0].quantity,
    15,
  );
  assert.equal(
    (page as { cartons: { modifiedInV2: boolean }[] }).cartons[0].modifiedInV2,
    true,
  );
});
test("directions group recognized city/market/store combinations and preserve every original position", async (t) => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const f = await bootstrap(db);
  for (const [id, title, store] of [
    ["spb-a", "OZON СПБ (1-й Магазин)", "1"],
    ["spb-b", "OZON Санкт-Петербург XEROX", "1"],
    ["spb-c", "OZON СПБ", "2"],
  ])
    await f.cmd("supply.import", {
      ...fixture,
      externalId: id,
      title,
      destination: title,
      store,
    });
  const ungrouped = (await db.snapshot(null)) as Snapshot,
    chosen = ungrouped.supplies.find((s) => s.externalId === "spb-a")!;
  for (const [city, first, second] of [
    ["Ярославль", "Ozon Ярославль - 1 магазин - 25.11.26", "OZON Ярославль 17.11.2026 (1 магазин)"],
    ["Уфа", "Ozon УФА - 1 магазин - 25.11", "OZON УФА 18.11.2026 (1 магазин)"],
    ["Красноярск", "Ozon Красноярск - 1 магазин - 25.11", "OZON Красноярск 18.11.2026 (1 магазин)"],
  ]) {
    const supplies = [
      { ...chosen, id: "first", title: first },
      { ...chosen, id: "second", title: second },
      { ...chosen, id: "shop-2", title: second, store: "2" },
      { ...chosen, id: "wb", title: second, market: "WB" as const },
      { ...chosen, id: "unknown-shop", title: second, store: "Не подтверждён" },
    ];
    const [group, ...separate] = groupDirections(supplies, "second");
    assert.equal(group.id, "second");
    assert.equal(group.title, "OZON " + city + " · Магазин 1");
    assert.deepEqual(group.sources, supplies.slice(0, 2));
    assert.deepEqual(separate.map(direction => direction.id), ["shop-2", "wb", "unknown-shop"]);
  }
  const s = (await db.snapshot(chosen.id, true, true)) as Snapshot,
    g = s.supplies.find((s) => s.id === chosen.id)!;
  assert.equal(g.title, "OZON СПБ · Магазин 1");
  assert.equal(g.sources?.length, 2);
  assert.equal(s.positions.length, fixture.positions.length * 2);
  assert.equal(new Set(s.positions.map((p) => p.id)).size, s.positions.length);
  assert.equal(new Set(s.positions.map((p) => p.supplyId)).size, 2);
  assert.equal(
    s.progress.plan,
    s.positions.reduce((n, p) => n + p.plan, 0),
  );
  assert.equal(s.sourceSupplies?.length, ungrouped.supplies.length);
  assert(s.supplies.some((g) => g.store === "2" && g.title.includes("СПБ")));
  const unknown = { ...chosen, title: "OZON Неизвестный склад" };
  assert.equal(
    groupDirections(
      [
        { ...unknown, id: "u1" },
        { ...unknown, id: "u2" },
      ],
      null,
    ).length,
    2,
  );
  assert.equal(
    groupDirections([chosen, { ...chosen, id: "wb", market: "WB" }], null)
      .length,
    2,
  );
  const p = s.positions.find((p) => p.supplyId !== chosen.id)!;
  await f.cmd("work.save", {
    positionId: p.id,
    employeeId: f.employee.id,
    operation: "packing",
    qty: 3,
  });
  const updated = (await db.snapshot(chosen.id, true, true)) as Snapshot;
  assert.equal(updated.positions.find((x) => x.id === p.id)?.packing, 3);
  const archived = ungrouped.supplies.find((x) => x.externalId === "spb-b")!;
  db.sqlite
    .prepare("update av2_supplies set source_active=0 where id=?")
    .run(archived.id);
  const current = (await db.snapshot(chosen.id, true, true)) as Snapshot;
  assert.equal(current.positions.length, fixture.positions.length);
  assert(current.positions.every((p) => p.supplyId === chosen.id));
  assert(
    !current.supplies
      .flatMap((s) => s.sources || [])
      .some((s) => s.id === archived.id),
  );
  await f.cmd("supply.import", {
    ...fixture,
    externalId: "closed-wb",
    title: "WB Кострома",
    market: "WB",
    destination: "Кострома",
  });
  db.sqlite
    .prepare(
      "update av2_supplies set source_active=0 where external_id='closed-wb'",
    )
    .run();
  const noClosed = (await db.snapshot(chosen.id, true, true)) as Snapshot;
  assert(!noClosed.supplies.some((s) => s.market === "WB"));
  assert(noClosed.sourceSupplies?.some((s) => s.externalId === "closed-wb"));
  const historical = (await db.snapshot(archived.id, true, true)) as Snapshot;
  assert(historical.positions.every((p) => p.supplyId === archived.id));
  assert.equal(
    updated.positions.find((x) => x.supplyId === chosen.id && x.sku === p.sku)
      ?.packing,
    0,
  );
});
