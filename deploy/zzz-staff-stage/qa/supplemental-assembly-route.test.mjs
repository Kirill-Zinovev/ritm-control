import assert from "node:assert/strict";
import test from "node:test";
import { projectSupplementalAssemblyRoute } from "../runtime/current-supply.mjs";

const shipmentId = "RITM-SUPPLY-35ab4247-de2c-420d-8a0c-cd8ddd5cae12";
const otherShipmentId = "RITM-SUPPLY-abc14567-de2c-420d-8a0c-cd8ddd5cae12";
const operationId = "59ea0137-de2c-420d-8a0c-cd8ddd5cae12";
const now = 1796042364614;
const article = "AD0003.A6031";
const title = "OZON Тестовая поставка, магазин 2";
const externalId = shipmentId + "|uid:confirmed-source|" + article;
const targetPositionId = shipmentId + "|box:55|uid:confirmed-target|" + article;

function fixture() {
  const original = {
    positionId: externalId, sku: article, sourceId: "roll-printing", sheetId: 42, row: 6,
    rawUid: "confirmed-source", quantity: 18, store: "2", storeStatus: "matched",
    name: "Подтверждённое название", photoUrl: "https://example.test/photo",
  };
  const preserved = {
    positionId: shipmentId + "|manual:already-added|AD0001.A0001", sku: "AD0001.A0001", sourceId: "assembly-only",
    sheetId: null, row: null, rawUid: "already-added", quantity: 9, store: "2", storeStatus: "matched",
  };
  const sourceSupply = {
    shipmentId, market: "OZON", title, locked: false, positions: [original, preserved],
  };
  const other = { shipmentId: otherShipmentId, other: "preserved" };
  const feed = { sourceRevision: now - 60, sourceAt: new Date(now - 60).toISOString(),
    supplies: [other], activeShipmentIds: [shipmentId, otherShipmentId], issues: [{ title: "other issue" }] };
  const intent = { operationId, shipmentName: title, market: "OZON",
    source: { supplyId: "verified-roll-supply:42", rowId: "42::confirmed-source:6", department: "roll", article, plan: 18 },
    target: { supplyId: "verified-box-supply-:55", department: "box",
      row: { id: "55::confirmed-target:5", rawUid: "confirmed-target", row: 5, article, plan: 18, catalogStore: "2" } } };
  const args = { shipmentId, externalId, sourceSupply, sourceRevision: now - 50, intent, appliedAt: now - 90,
    receipt: { status: "applied", operationId, targetRowId: intent.target.row.id } };
  return { feed, args, original, preserved, other };
}

test("projects the exact confirmed 18 pieces through the ordinary Assembly feed", () => {
  const { feed, args, preserved, original, other } = fixture();
  const result = projectSupplementalAssemblyRoute(feed, args, now);
  assert.equal(result.sourceRevision, args.sourceRevision + 1);
  assert.equal(Date.parse(result.sourceAt), result.sourceRevision);
  assert.equal(result.activeShipmentIds, feed.activeShipmentIds);
  assert.equal(result.issues, feed.issues);
  assert.equal(result.supplies[0], other);
  assert.deepEqual(result.supplies[1].positions[0], { ...original, positionId: targetPositionId,
    sourceId: "box-printing", sheetId: 55, row: 5, rawUid: "confirmed-target" });
  assert.equal(result.supplies[1].positions[1], preserved);
  assert.equal(args.sourceSupply.positions[0], original, "source payload remains intact");
  assert.equal(feed.supplies.length, 1, "input feed remains intact");
  const applied = { ...args, sourceSupply: result.supplies[1], sourceRevision: result.sourceRevision,
    receipt: { ...args.receipt, status: "already-applied" } };
  const next = projectSupplementalAssemblyRoute(feed, applied, now);
  assert.equal(next.supplies, feed.supplies, "the known supplemental shipment is not reimported");
  assert.equal(next.sourceRevision, result.sourceRevision, "the current Assembly revision stays monotonic");
});

test("preserves newer upstream fields for the shipment when the original row becomes visible", () => {
  const { feed, args, original } = fixture();
  const liveSupply = { ...args.sourceSupply, locked: true,
    positions: [{ ...original, name: "Уточнённое название" }, { sku: "EX0001.A0001", quantity: 7 }] };
  const result = projectSupplementalAssemblyRoute({ ...feed, supplies: [...feed.supplies, liveSupply] }, args, now);
  assert.equal(result.supplies.length, 2);
  assert.equal(result.supplies[1].locked, true);
  assert.equal(result.supplies[1].positions[0].name, "Уточнённое название");
  assert.equal(result.supplies[1].positions[0].positionId, targetPositionId);
  assert.equal(result.supplies[1].positions[1], liveSupply.positions[1]);
});

test("leaves retired or absent supplemental shipments alone", () => {
  const { feed, args } = fixture();
  const retired = { ...feed, retiredShipmentIds: [shipmentId] };
  const absent = { ...feed, activeShipmentIds: [otherShipmentId] };
  assert.equal(projectSupplementalAssemblyRoute(retired, args, now), retired);
  assert.equal(projectSupplementalAssemblyRoute(absent, args, now), absent);
});

test("rejects unconfirmed identities, conflicting rows and stale upstream snapshots", () => {
  for (const mutate of [
    ({ args }) => { args.receipt.targetRowId = "unrelated"; },
    ({ args }) => { args.receipt.status = "pending"; },
    ({ args }) => { args.intent.source.supplyId = "verified-roll-supply:44"; },
    ({ args }) => { args.intent.target.row.plan = 24; },
    ({ args }) => { args.sourceSupply.positions[0].store = "1"; },
    ({ args }) => { args.sourceSupply.positions[0].quantity = 24; },
    ({ args }) => { args.sourceSupply.positions.push({ ...args.sourceSupply.positions[0], sku: article + "(OZ)" }); },
    ({ args }) => { args.sourceSupply.positions[1].rawUid = args.intent.target.row.rawUid; },
    ({ feed }) => { feed.sourceRevision = now - 300_001; feed.sourceAt = new Date(feed.sourceRevision).toISOString(); },
  ]) {
    const data = fixture();
    mutate(data);
    assert.throws(() => projectSupplementalAssemblyRoute(data.feed, data.args, now), /не подтвердила состав/);
  }
});
