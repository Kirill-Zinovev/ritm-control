import assert from "node:assert/strict";
import test from "node:test";
import { readLocalPrintingState } from "../worker/cloud/local-printing-state.mjs";

const order = {
  sourceId: "box-printing", spreadsheetId: "test-workbook", sheetId: 607,
  row: 5, uid: "607::stable-uid", rawUid: "stable-uid", article: "TEST.A0001", quantity: 24,
  sourceMachine: "XEROX", printProgress: 24, cutProgress: 24, remainingPrint: 0,
  productionTabComplete: true, planningPhysicalUnits: true, planningPrinted: 12, planningCut: 12,
  multiplicity: 4, sheetsInProduct: 2, packed: 30,
};
const identity = {
  supplyId: "test-workbook:607", rowId: "607::stable-uid:5", rawUid: "stable-uid",
  article: "TEST.A0001", plan: 24,
};
const hold = { ...identity, reason: "packed-ahead-of-source-cut", printed: 24, cut: 24 };
const native = {
  ...identity, department: "box", printed: null, cut: null, taken: null,
  cutAvailable: null, revision: 0, archiveHold: hold,
};
const snapshot = { supplies: [order] };
const report = { includeRevision: true };
function service(positions, revisions = ["1:0", "1:0"]) {
  let probes = 0;
  return { fetch: async url => {
    const path = new URL(url).pathname;
    if (path === "/snapshot") return new Response(null, { status: 404 });
    if (path === "/positions") return Response.json({ positions });
    return Response.json({ revision: revisions[probes++] });
  } };
}
const done = row => [row.printProgress, row.cutProgress, row.remainingPrint, row.productionTabComplete];

test("the atomic path retains a verified archive hold without any separate revision probes", async () => {
  const requested = [];
  const atomic = (revision, status = 200) => ({ async fetch(url) {
    requested.push(new URL(url).pathname);
    return status === 200 ? Response.json({ positions: [native], revision }) : new Response(null, { status });
  } });
  const trusted = await readLocalPrintingState(snapshot, atomic("1:0"), report);
  assert.deepEqual(done(trusted.supplies[0]), [24, 24, 0, true]);
  assert.equal(trusted.localPrinting.revision, "1:0");
  const invalid = await readLocalPrintingState(snapshot, atomic("unconfirmed"), report);
  assert.deepEqual(done(invalid.supplies[0]), [null, null, null, false]);
  assert.equal(invalid.localPrinting.revision, null);
  const offline = await readLocalPrintingState(snapshot, atomic(null, 503), report);
  assert.equal(offline.localPrinting.state, "unavailable");
  assert.deepEqual(requested, ["/snapshot", "/snapshot", "/snapshot"]);
});

test("a stable production report recovers only the attested piece counts, preserving stored work and packing", async () => {
  const saved = structuredClone({ order, native });
  const output = await readLocalPrintingState(snapshot, service([native]), report);
  assert.deepEqual(done(output.supplies[0]), [24, 24, 0, true]);
  assert.equal(output.localPrinting.incomplete, 0);
  assert.equal(output.supplies[0].packed, 30);
  assert.equal(output.supplies[0].planningPhysicalUnits, false);
  assert.deepEqual({ order, native }, saved);

  for (const [options, revisions] of [[{}, []], [report, ["1:0", "1:1"]], [report, [null, null]]]) {
    const read = await readLocalPrintingState(snapshot, service([native], revisions), options);
    assert.deepEqual(done(read.supplies[0]), [null, null, null, false]);
    assert.equal(read.localPrinting.incomplete, 1);
  }
});

test("explicit quantities, new work or a corrected import always take precedence", async () => {
  for (const [changed, expected] of [
    [{ printed: 0, cut: 0 }, [0, 0, 24, false]],
    [{ printed: null, cut: 0 }, [null, 0, null, false]],
    [{ printed: 15, cut: 10, revision: 2 }, [15, 10, 9, false]],
    [{ revision: 1 }, [null, null, null, false]],
    [{ revision: undefined }, [null, null, null, false]],
    [{ taken: 0 }, [null, null, null, false]],
    [{ cutAvailable: 4 }, [null, null, null, false]],
    [{ archiveHold: undefined }, [null, null, null, false]],
  ]) {
    const output = await readLocalPrintingState(snapshot, service([{ ...native, ...changed }]), report);
    assert.deepEqual(done(output.supplies[0]), expected);
  }
});

test("a hold cannot supply different identities, unconfirmed archive facts, other departments, or stocks", async () => {
  const invalidHolds = [
    { reason: "other-hold" }, { supplyId: "another-workbook:607" }, { rowId: "607::stable-uid:9" },
    { rawUid: "another-uid" }, { article: "another-article" }, { plan: 30 }, { printed: 30 }, { cut: 0 },
  ];
  for (const change of invalidHolds) {
    const source = service([{ ...native, archiveHold: { ...hold, ...change } }]);
    const output = await readLocalPrintingState(snapshot, source, report);
    assert.equal(output.localPrinting.incomplete, 1);
  }
  for (const change of [
    { sourceMachine: "UV" }, { planningPrinted: 24 }, { planningCut: null }, { productionTabComplete: false },
    { cutProgress: 0 }, { planningPhysicalUnits: false }, { multiplicity: 0 }, { remainingPrint: null },
    { uid: "other-uid" }, { rawUid: "different" }, { row: 8 }, { archived: true },
  ]) {
    const output = await readLocalPrintingState({ supplies: [{ ...order, ...change }] }, service([native]), report);
    assert.equal(output.localPrinting.incomplete, 1);
  }
  const duplicatedUid = [{ ...native, rowId: "another-row" }, native];
  const ambiguous = await readLocalPrintingState(snapshot, service(duplicatedUid), report);
  assert.equal(ambiguous.localPrinting.incomplete, 1);
  const roll = await readLocalPrintingState({ supplies: [{ ...order, sourceId: "roll-printing" }] },
    service([{ ...native, department: "roll" }]), report);
  assert.equal(roll.localPrinting.incomplete, 1);
  const stock = await readLocalPrintingState({ supplies: [], stockBox: { orders: [order] } }, service([native]), report);
  assert.deepEqual(done(stock.stockBox.orders[0]), [null, null, null, false]);
});
