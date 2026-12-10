import test from "node:test";
import assert from "node:assert/strict";
import type { LiveOrder, LivePrinting } from "../src/livePrinting";
import {
  aggregateWorkloadMachines,
  buildMachineWorkload,
  defaultWorkloadState,
  resolveMachine,
  remaining,
  workloadCutCoverage,
  workloadCutWaitsForPrint,
  workloadMatchesState,
  workloadNeedsReview,
  workloadState,
} from "../src/machineWorkloadData";
const row = (overrides: Partial<LiveOrder> = {}): LiveOrder => ({
  uid: "test-id",
  sheetId: 101,
  sheetName: "OZON Тест",
  assemblyShipmentId: "test-supply",
  row: 5,
  article: "SKU",
  quantity: 100,
  plannedArea: 0,
  sourceId: "roll-printing",
  machine: "2-GO",
  printProgress: 25,
  cutProgress: 10,
  packed: 90,
  ...overrides,
});
const snapshot = (orders: LiveOrder[]): LivePrinting => ({
  ok: true,
  schemaVersion: 2,
  updatedAt: "2026-10-26T10:00:00Z",
  events: [],
  issues: [],
  supplies: orders,
  sheets: [
    ...new Map(
      orders.map((o) => [
        `${o.sourceId}:${o.sheetId}`,
        {
          sourceId: o.sourceId,
          sheetId: o.sheetId,
          name: o.sheetName,
          assemblyShipmentId: o.assemblyShipmentId,
        },
      ]),
    ).values(),
  ],
});

test("all seven machines resolve by explicit alias; unknown names stay unknown", () => {
  for (const alias of ["УФ бел.", "УФ. бел", "УФ белый"])
    assert.equal(resolveMachine(alias)?.id, "uv-white");
  assert.equal(resolveMachine("УФ-планшет")?.department, "box");
  assert.equal(resolveMachine(" 2–GO ")?.id, "2-go");
  assert.equal(resolveMachine("Лазер"), null);
});

test("unprinted rows wait for printing without inventing a cutting fact", () => {
  const waiting = row({ printProgress: null, remainingPrint: 100, cutProgress: null });
  const [supply] = buildMachineWorkload(snapshot([waiting]));
  const article = supply.machines[0].rows[0];
  assert.equal(workloadCutWaitsForPrint(waiting), true);
  assert.equal(workloadNeedsReview(article), false);
  assert.equal(article.cut.value, null);
  assert.deepEqual(workloadCutCoverage([waiting]), {
    value: null, known: 0, expected: 0, complete: true,
  });
});

test("cutting review keeps genuine missing marks and confirmed quantities in a mixed article", () => {
  const waiting = row({ printProgress: 0, cutProgress: null });
  const unknown = row({ uid: "unknown", printProgress: null, cutProgress: null });
  const printed = row({ uid: "printed", printProgress: 20, cutProgress: null });
  const boxJournalPrint = row({
    uid: "journal-print", printProgress: 0, cutProgress: null, planningPrinted: 5,
  });
  const boxJournalCut = row({
    uid: "journal-cut", printProgress: 0, cutProgress: null, planningCut: 5,
  });
  const cut = row({ uid: "cut", printProgress: 0, cutProgress: 10 });
  const orders = [waiting, unknown, printed, boxJournalPrint, boxJournalCut, cut];
  const [supply] = buildMachineWorkload(snapshot(orders));
  assert.equal(workloadCutWaitsForPrint(cut), false);
  for (const uncertain of [unknown, printed, boxJournalPrint, boxJournalCut])
    assert.equal(workloadCutWaitsForPrint(uncertain), false);
  assert.equal(workloadNeedsReview(supply.machines[0].rows[0]), true);
  assert.deepEqual(workloadCutCoverage(orders), {
    value: 10, known: 1, expected: 5, complete: false,
  });
});
test("one canonical supply contains both departments; progress counts printing only", () => {
  const input = snapshot([
    row(),
    row({
      uid: "box",
      sourceId: "box-printing",
      sheetId: 102,
      machine: "XEROX",
      quantity: 200,
      printProgress: 200,
      cutProgress: 0,
    }),
  ]);
  const groups = buildMachineWorkload(input);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].machines.length, 2);
  assert.equal(groups[0].plan, 300);
  assert.equal(groups[0].printed.value, 225);
  assert.equal(groups[0].machines[1].cut.value, 0);
  assert.equal(remaining(groups[0]), 75);
});
test("same article on different machines or stores keeps its assignment and totals", () => {
  const groups = buildMachineWorkload(
    snapshot([
      row({ shop: "1" }),
      row({ uid: "b", machine: "УФ", shop: "1" }),
      row({ uid: "c", shop: "2" }),
    ]),
  );
  assert.equal(groups[0].machines.length, 2);
  assert.equal(groups[0].machines[0].rows.length, 2);
  assert.equal(groups[0].plan, 300);
});
test("missing, erroneous, and cross-department machines stay visible in their original department", () => {
  const groups = buildMachineWorkload(
    snapshot([
      row({ machine: "" }),
      row({ uid: "b", machine: "XEROX" }),
      row({ uid: "c", machine: "#N/A" }),
    ]),
  );
  assert.equal(groups[0].machines[0].id, "unknown");
  assert.equal(groups[0].machines[0].department, "roll");
  assert.equal(groups[0].plan, 300);
  assert.ok(groups[0].machines[0].rows[0].issue);
});
test("unknown readiness is never a zero or complete; over-plan remains visible", () => {
  const groups = buildMachineWorkload(
    snapshot([
      row({ machine: "УФ", printProgress: null, remainingPrint: null }),
      row({ uid: "b", printProgress: 120 }),
    ]),
  );
  assert.equal(
    workloadState(groups[0].machines.find((m) => m.id === "uv")!),
    "unknown",
  );
  assert.equal(remaining(groups[0].machines.find((m) => m.id === "uv")!), null);
  assert.equal(
    remaining(groups[0].machines.find((m) => m.id === "2-go")!),
    -20,
  );
});
test("machine print remainder keeps outstanding orders even with overprinting and missing facts", () => {
  const [supply] = buildMachineWorkload(snapshot([
    row({ uid: "over", printProgress: 180 }),
    row({ uid: "left", remainingPrint: 30, printProgress: 70 }),
    row({ uid: "unknown", printProgress: null, remainingPrint: null }),
  ]));
  assert.deepEqual(supply.machines[0].printRemaining, {
    value: 30,
    known: 2,
    expected: 3,
    complete: false,
  });
});
test("Xerox remaining pieces include partial print recorded in physical sheets", () => {
  const [supply] = buildMachineWorkload(snapshot([
    row({
      sourceId: "box-printing",
      machine: "XEROX",
      quantity: 80,
      printProgress: 0,
      planningPrinted: 100,
      planningPhysicalUnits: true,
      sheetsInProduct: 20,
      multiplicity: 8,
    }),
  ]));
  assert.deepEqual(supply.machines[0].printRemaining, {
    value: 40,
    known: 1,
    expected: 1,
    complete: true,
  });
});
test("create and confirmed deletion follow each new snapshot without a shadow task registry", () => {
  const first = row(),
    second = row({
      uid: "new",
      sheetId: 200,
      assemblyShipmentId: "new-supply",
    });
  assert.equal(buildMachineWorkload(snapshot([first])).length, 1);
  assert.equal(buildMachineWorkload(snapshot([first, second])).length, 2);
  assert.equal(buildMachineWorkload(snapshot([second])).length, 1);
  assert.equal(buildMachineWorkload(snapshot([])).length, 0);
});
test("equal supply names never merge different identities, and a failed read can preserve its old snapshot", () => {
  const data = snapshot([
    row(),
    row({ uid: "b", sheetId: 200, assemblyShipmentId: "other" }),
  ]);
  assert.equal(buildMachineWorkload(data).length, 2);
  assert.equal(buildMachineWorkload({ ...data, stale: true }).length, 2);
  assert.deepEqual(
    data.supplies.map((o) => o.printProgress),
    [25, 25],
  );
});

test('catalog equipment selects its workload lane without moving source jobs or changing facts',()=>{
 const order=row({article:'NT0006.A4692',machine:'УФ планшет',sourceMachine:'2-GO',machineSource:'catalog',quantity:60,printProgress:15,cutProgress:null});
 const input=snapshot([order]);const groups=buildMachineWorkload(input);
 assert.equal(groups[0].machines[0].id,'uv-flatbed');assert.equal(groups[0].machines[0].department,'box');
 assert.equal(groups[0].machines[0].printed.value,15);assert.equal(groups[0].plan,60);
 assert.equal(order.sourceId,'roll-printing');assert.equal(input.supplies.length,1);assert.match(groups[0].machines[0].rows[0].issue, /рулонной печати.*2-GO.*УФ-планшет/);
});

test("stock loads combine with shipments by machine without reusing sheet identities", () => {
  const shipment = snapshot([row()]);
  const rollStock = row({
    uid: "stock-roll", spreadsheetId: "stock-roll-book",
    sheetName: "Запасы склад", quantity: 60, printProgress: 40, cutProgress: null,
  });
  const boxStock = row({
    uid: "stock-box", spreadsheetId: "stock-box-book",
    sheetName: "Срочные 2 этаж", quantity: 80, sourceId: "box-printing",
    machine: "XEROX", sourceMachine: "XEROX", planningMachine: "УФ",
    sheetsInProduct: 16, multiplicity: 8,
    printProgress: 0, cutProgress: 0,
    planningPrinted: 80, planningCut: 60, planningPhysicalUnits: true,
  });
  const input: LivePrinting = {
    ...shipment,
    stockRoll: { status: "available", orders: [rollStock, { ...rollStock, uid: "archived", archived: true }] },
    stockBox: { status: "available", orders: [boxStock] },
  };

  assert.equal(buildMachineWorkload(input).length, 1, "forecast keeps its dedicated stock path");
  const groups = buildMachineWorkload(input, { includeStock: true });
  assert.equal(groups.length, 3);
  assert.equal(new Set(groups.map((group) => group.key)).size, 3);
  assert.equal(groups.reduce((sum, group) => sum + group.plan, 0), 240);
  const roll = groups.find((group) => group.key === "stock:stock-roll-book:101")?.machines[0];
  assert.equal(roll?.id, "2-go");
  assert.equal(roll?.printed.value, 40);
  assert.equal(roll?.cut.value, null);
  const box = groups.find((group) => group.key === "stock:stock-box-book:101")?.machines[0];
  assert.equal(box?.id, "xerox");
  assert.equal(box?.printed.value, 40);
  assert.equal(box?.cut.value, 30);
  assert.equal(boxStock.printProgress, 0, "source snapshot remains immutable");
});

test("default 2-GO totals count unfinished supply groups and current stock", () => {
  const active = row({ quantity: 7489, printProgress: 7471, cutProgress: 3863 });
  const finished = row({
    sheetId: 102, assemblyShipmentId: "finished", quantity: 1738, printProgress: 1738, cutProgress: 1738,
  });
  const input: LivePrinting = {
    ...snapshot([active, finished]),
    stockRoll: { status: "available", orders: [row({
      spreadsheetId: "stock", sheetId: 300, quantity: 60, printProgress: 0, cutProgress: 0,
    })] },
  };
  const shipmentMachines = buildMachineWorkload(input).flatMap(group => group.machines);
  const [previousOverview] = aggregateWorkloadMachines(shipmentMachines);
  assert.equal(previousOverview.plan, 9227);
  assert.equal(previousOverview.printRemaining.value, 18);

  const allMachines = buildMachineWorkload(input, { includeStock: true }).flatMap(group => group.machines);
  const [current] = aggregateWorkloadMachines(allMachines.filter(machine =>
    workloadMatchesState(machine, defaultWorkloadState)));
  assert.equal(current.plan, 7549);
  assert.equal(current.printRemaining.value, 78);
  assert.equal(current.printRemaining.complete, true);
  assert.equal(aggregateWorkloadMachines(allMachines)[0].plan, 9287);
});

test("a failed stock read and a missing Xerox conversion cannot become confirmed zero", () => {
  const input: LivePrinting = {
    ...snapshot([]),
    stockRoll: { status: "unavailable", orders: [row()] },
    stockBox: {
      status: "available",
      orders: [row({
        sourceId: "box-printing", machine: "XEROX",
        planningPhysicalUnits: true, planningPrinted: 40, planningCut: null,
        printProgress: 0, cutProgress: 0,
      })],
    },
  };
  const groups = buildMachineWorkload(input, { includeStock: true });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].machines[0].printed.value, null);
  assert.equal(groups[0].machines[0].cut.value, null);
});
