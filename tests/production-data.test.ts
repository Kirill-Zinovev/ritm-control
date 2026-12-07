import test from "node:test";
import assert from "node:assert/strict";
import type { LiveOrder, LivePrinting } from "../src/livePrinting";
import { buildDispatchPositions, dispatchSupplyIds } from "../src/dispatchControlData";
import {
  buildProductionGroups,
  productionPackingFact,
  productionStoreCoverage,
  productionStoreName,
  reconcileProductionSelection,
} from "../src/productionData";

const order = (overrides: Partial<LiveOrder>): LiveOrder => ({
  uid: "uid",
  sheetId: 10,
  sheetName: "OZON Поставка",
  row: 5,
  article: "SKU",
  quantity: 10,
  plannedArea: 0,
  sourceId: "roll-printing",
  shop: "1",
  shopCatalogStatus: "matched",
  packed: 0,
  ...overrides,
});
const live = (
  supplies: LiveOrder[],
  sheets: LivePrinting["sheets"],
): LivePrinting => ({
  ok: true,
  schemaVersion: 2,
  updatedAt: "2026-01-01T00:00:00.000Z",
  events: [],
  supplies,
  sheets,
  issues: [],
});

test("production groups list urgent supplies first and keep the order within each priority", () => {
  const sheets: LivePrinting["sheets"] = [
    { sourceId: "roll-printing", sheetId: 10, name: "OZON Москва" },
    { sourceId: "box-printing", sheetId: 20, name: "OZON Казань 🔥" },
    { sourceId: "box-printing", sheetId: 30, name: "WB Саратов" },
    { sourceId: "roll-printing", sheetId: 40, name: "WB Тюмень 🔥" },
  ];
  assert.deepEqual(buildProductionGroups(live([], sheets)).map(group => group.sheetId), [20, 40, 10, 30]);
  assert.deepEqual(sheets.map(sheet => sheet.sheetId), [10, 20, 30, 40]);
});

test("linked legacy departments are one supply without joining by name", () => {
  const data = live(
    [
      order({ article: "ROLL", quantity: 7 }),
      order({
        sourceId: "box-printing",
        sheetId: 20,
        assemblyShipmentId: "RITM-ROLL-10",
        article: "BOX",
        quantity: 13,
      }),
    ],
    [
      { sourceId: "roll-printing", sheetId: 10, name: "OZON Поставка" },
      {
        sourceId: "box-printing",
        sheetId: 20,
        name: "OZON Поставка",
        assemblyShipmentId: "RITM-ROLL-10",
      },
    ],
  );
  const groups = buildProductionGroups(data);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].plan, 20);
  assert.equal(groups[0].orders.length, 2);
  assert.equal(groups[0].rows.length, 2);
});

test("future multi-department supply uses manifest identity including older snapshot metadata", () => {
  const data = live(
    [
      order({ assemblyShipmentId: "RITM-SUPPLY-future", article: "ROLL" }),
      order({
        sourceId: "box-printing",
        sheetId: 20,
        assemblyShipmentId: "RITM-SUPPLY-future",
        article: "BOX",
      }),
    ],
    [
      { sourceId: "roll-printing", sheetId: 10, name: "ОЗОН Новая" },
      {
        sourceId: "box-printing",
        sheetId: 20,
        name: "ОЗОН Новая",
        assemblyShipmentId: "RITM-SUPPLY-future",
      },
    ],
  );
  const groups = buildProductionGroups(data);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].market, "Ozon");
  assert.equal(groups[0].key, "shipment:RITM-SUPPLY-future");
  assert.equal(groups[0].plan, 20);
});

test("same shipment names with different identities are never merged", () => {
  const data = live(
    [
      order({ assemblyShipmentId: "first" }),
      order({
        sheetId: 20,
        sourceId: "box-printing",
        assemblyShipmentId: "second",
      }),
    ],
    [
      {
        sheetId: 10,
        sourceId: "roll-printing",
        name: "WB одинаковое название",
        assemblyShipmentId: "first",
      },
      {
        sheetId: 20,
        sourceId: "box-printing",
        name: "WB одинаковое название",
        assemblyShipmentId: "second",
      },
    ],
  );
  assert.equal(buildProductionGroups(data).length, 2);
});

test("linked sheets with the same number still count each position in its own department", () => {
  const shipmentId = "RITM-SUPPLY-00000000-0000-4000-8000-000000000001";
  const sheets = [
    { sheetId: 10, sourceId: "roll-printing", assemblyShipmentId: shipmentId, name: "OZON Москва" },
    { sheetId: 10, sourceId: "box-printing", assemblyShipmentId: shipmentId, name: "OZON Москва" },
  ];
  const [group] = buildProductionGroups(live([
    order({ article: "ROLL", quantity: 7 }),
    order({ article: "BOX", sourceId: "box-printing", quantity: 13 }),
  ], sheets));
  assert.equal(group.plan, 20);
  assert.deepEqual(group.departments.map(item => [item.id, item.plan, item.rows.map(row => row.article)]), [
    ["roll", 7, ["ROLL"]],
    ["box", 13, ["BOX"]],
  ]);
});

test("identical sheet numbers in different documents do not mix or restore archived orders", () => {
  const sourceId = "roll-printing";
  const a = { sheetId: 10, sourceId, spreadsheetId: "first-book", name: "OZON Первая" };
  const b = { sheetId: 10, sourceId, spreadsheetId: "second-book", name: "OZON Вторая" };
  const data = live([
    order({ article: "FIRST", spreadsheetId: "first-book", quantity: 5 }),
    order({ article: "SECOND", spreadsheetId: "second-book", quantity: 9 }),
    order({ article: "ARCHIVED", spreadsheetId: "first-book", quantity: 99, archived: true }),
    order({ article: "AMBIGUOUS", quantity: 100 }),
  ], [a, b]);
  const groups = buildProductionGroups(data);
  assert.equal(new Set(groups.map(group => group.key)).size, 2);
  assert.deepEqual(groups.map(group => [group.name, group.plan, group.rows[0].article]), [
    [a.name, 5, "FIRST"],
    [b.name, 9, "SECOND"],
  ]);
  const dispatch = buildDispatchPositions(data);
  assert.equal(new Set(dispatch.map(position => position.supplyId)).size, 2);
  assert.deepEqual(dispatchSupplyIds(dispatch), []);
});

test("a missing selected supply resets on confirmed data and remains selected during partial reads", () => {
  const fresh = live([], []);
  const selected = "shipment:removed";
  assert.equal(reconcileProductionSelection(fresh, selected, ["shipment:other"]), "all");
  assert.equal(reconcileProductionSelection(fresh, selected, [selected]), selected);
  assert.equal(reconcileProductionSelection({ ...fresh, stale: true, productionRevision: "local:1:0:0:unavailable" },
    selected, ["shipment:other"]), "all");
  for (const previous of [null, { ...fresh, stale: true }, { ...fresh, refreshInProgress: true },
    { ...fresh, quality: { status: "partial", invalidRecords: 2 } }]) {
    assert.equal(reconcileProductionSelection(previous, selected, ["shipment:other"]), selected);
  }
});

test("article totals conserve quantities, keep over-plan work and retain incomplete facts", () => {
  const data = live(
    [
      order({ uid: "one", quantity: 10, packed: 15, printProgress: 5 }),
      order({ uid: "two", quantity: 20, packed: 20, printProgress: null }),
    ],
    [{ sheetId: 10, sourceId: "roll-printing", name: "OZON Поставка" }],
  );
  const [group] = buildProductionGroups(data);
  assert.equal(group.rows.length, 1);
  assert.equal(group.plan, 30);
  assert.equal(group.packed.value, 35);
  assert.equal(group.packed.complete, true);
  assert.equal(group.printed.value, 5);
  assert.equal(group.printed.complete, false);
  assert.equal(group.rows[0].orders.length, 2);
});

test("supply and article totals retain verified packing when the exact total is unknown", () => {
  const supplies = [
    order({ uid: "partial", packed: null, packedConfirmed: 7 }),
    order({ uid: "exact", packed: 5, packedConfirmed: 5 }),
    order({ uid: "unmatched", article: "OTHER", packed: null, packedConfirmed: 0 }),
  ];
  const [group] = buildProductionGroups(live(
    supplies,
    [{ sheetId: 10, sourceId: "roll-printing", name: "OZON Поставка" }],
  ));
  assert.deepEqual(group.packed, {
    value: 12, known: 1, expected: 3, complete: false, observed: 2,
  });
  assert.deepEqual(group.rows[0].packed, {
    value: 12, known: 1, expected: 2, complete: false, observed: 2,
  });
  assert.deepEqual(group.rows[1].packed, {
    value: null, known: 0, expected: 1, complete: false, observed: 0,
  });
  assert.deepEqual(productionPackingFact([order({ packed: 0 })]), {
    value: 0, known: 1, expected: 1, complete: true, observed: 1,
  });
});

test("store warnings only count currently displayed production orders", () => {
  const data = live(
    [
      order({}),
      order({
        sheetId: 30,
        sourceId: "seasonal-printing",
        shopCatalogStatus: "missing",
      }),
    ],
    [
      { sheetId: 10, sourceId: "roll-printing", name: "OZON Поставка" },
      { sheetId: 30, sourceId: "seasonal-printing", name: "OZON Архив" },
    ],
  );
  const displayed = buildProductionGroups(data).flatMap(
    (group) => group.orders,
  );
  assert.deepEqual(productionStoreCoverage(displayed), {
    matched: 1,
    missing: 0,
    ambiguous: 0,
    unavailable: 0,
    unknown_marketplace: 0,
  });
  const missing = order({ shop: "1", shopCatalogStatus: "missing" });
  assert.equal(productionStoreName(missing), "Не указан");
  assert.equal(productionStoreCoverage([missing]).missing, 1);
});
