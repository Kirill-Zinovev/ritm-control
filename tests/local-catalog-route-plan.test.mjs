import assert from "node:assert/strict";
import test from "node:test";
import { catalogRouteSource, planLocalCatalogRoute } from "../worker/cloud/localCatalogRoutePlan.mjs";
import { localCatalogRouteKind, projectLocalCatalogRoutes } from "../worker/cloud/localCatalogRouteProjection.mjs";
import { runLocalCatalogRouteTick } from "../worker/cloud/localCatalogRouteTick.mjs";

const shipmentId = "RITM-SUPPLY-759ada54-0f38-47f0-b13e-945a09dab172";
const article = "PT0001.A8480";
const rollDoc = "RITM_LOCAL_D1_ROLL_PRINTING";
const boxDoc = "RITM_LOCAL_D1_BOX_PRINTING";
const shipment = {
  id: shipmentId, name: "OZON Москва (1 магазин)", catalogStores: { [article]: "1" },
  parts: [{ department: "roll", documentId: rollDoc, sheetId: 31 }, { department: "box", documentId: boxDoc, sheetId: 32 }],
};
const source = {
  assemblyShipmentId: shipmentId, sourceId: "roll-printing", spreadsheetId: rollDoc, sheetId: 31,
  uid: "31::original-key", rawUid: "original-key", row: 5, quantity: 320, article,
  machine: "2-GO", extension: "CBI", shop: "1", printingSupplyId: rollDoc + ":31", printingPositionId: "31::original-key:5",
};
const existingBox = { assemblyShipmentId: shipmentId, sourceId: "box-printing", spreadsheetId: boxDoc, sheetId: 32, row: 8, article: "BOX.CURRENT" };
const before = { id: "catalog-key", article, store: "1", market: "OZON", machine: "2-GO", printExtension: "CBI" };
const after = { ...before, machine: "XEROX", printExtension: "X" };
const change = { id: "3bdf0928-906d-4c36-b669-7dc60f376972", before, after };
const printingFact = { article, plan: 320, machine: "2-GO", extension: "CBI", expectedRevision: 7, hasWork: false };
const assemblyFact = { supplyId: shipmentId, positionId: `${shipmentId}|uid:original-key|${article}`,
  sku: article, market: "OZON", store: "1", plan: 320, active: true, ready: false, hasWork: false, packed: 0, sent: 0, cartons: [] };
const catalogEntry = { ...after, name: "Календарь", sheetsPerUnit: "2", xeroxMultiplicity: "4", size: "21×30" };
const fixture = { change, order: source, shipment, orders: [source, existingBox], catalogEntries: [catalogEntry], printingFact, assemblyFact };

test("a verified catalog change prepares a deterministic local move with exact identities and unchanged plan", () => {
  const plan = planLocalCatalogRoute(fixture);
  assert.equal(plan.status, "ready", JSON.stringify(plan));
  assert.deepEqual(planLocalCatalogRoute(structuredClone(fixture)), plan);
  const { intent } = plan;
  assert.deepEqual(intent.source, { supplyId: rollDoc + ":31", rowId: "31::original-key:5", article, plan: 320,
    department: "roll", expectedRevision: 7, machine: "2-GO", extension: "CBI" });
  assert.equal(plan.assemblyPositionId, assemblyFact.positionId);
  assert.equal(intent.target.department, "box");
  assert.equal(intent.target.supplyId, boxDoc + ":32");
  assert.equal(intent.target.row.row, 9);
  assert.equal(intent.target.row.id, `32::ritm-${intent.operationId}-1:9`);
  assert.equal(intent.target.row.plan, 320);
  assert.equal(intent.target.row.machine, "XEROX");
  assert.equal(intent.target.row.extension, "X");
  assert.equal(intent.target.row.areaPerPiece, 0.126);
  const { targetOrder } = plan.projection;
  assert.equal(targetOrder.printingSupplyId, intent.target.supplyId);
  assert.equal(targetOrder.printingPositionId, intent.target.row.id);
  assert.equal(targetOrder.rawUid, intent.target.row.rawUid);
  assert.equal(targetOrder.quantity, intent.target.row.plan);
  assert.equal(targetOrder.plannedArea, 40.32);
  assert.equal(targetOrder.assemblyShipmentId, shipment.id);
  assert.equal(targetOrder.sourceId, "box-printing");
});

test("precise local movement holds a changed, started or unconfirmed source", () => {
  assert.equal(catalogRouteSource({ ...source, uid: "31::other" }, shipment), null);
  assert.equal(catalogRouteSource({ ...source, assemblyShipmentId: "other" }, shipment), null);
  const plan = override => planLocalCatalogRoute({ ...fixture, ...override });
  assert.equal(plan({ printingFact: null }).reason, "printing_unconfirmed_or_started");
  assert.equal(plan({ printingFact: { ...printingFact, hasWork: true } }).reason, "printing_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, hasWork: true } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, ready: true } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, sent: null } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, cartons: [{ label: "a" }] } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ change: { ...change, after: { ...after, store: "2" } } }).reason, "catalog_identity_changed");
  assert.equal(plan({ catalogEntries: [{ ...catalogEntry, machine: "DTF" }] }).reason, "target_route_unconfirmed");
  assert.equal(plan({ catalogEntries: [{ ...catalogEntry, xeroxMultiplicity: "6" }] }).reason, "target_route_unconfirmed");
  assert.equal(plan({ shipment: { ...shipment, parts: [shipment.parts[0]] } }).reason, "target_part_unconfirmed");
  assert.equal(plan({ orders: [source, existingBox, { ...source, row: 6 }] }).reason, "source_position_conflict");
  assert.equal(plan({ orders: [source, { ...existingBox, article }] }).reason, "target_position_conflict");
});

test("the scheduled catalog move checkpoints before the native write and recovers a lost acknowledgement", async () => {
  const now = Date.parse("2026-12-01T14:00:00Z");
  const values = new Map(), operations = new Map();
  const catalogEdit = { ...change, createdAt: new Date(now + 1000).toISOString() };
  const neighbour = { ...existingBox, quantity: 50, printingSupplyId: boxDoc + ":32", printingPositionId: "32::box:8" };
  let durable = new Map();
  const scope = {
    operations,
    meta(name,...value) {
      if (value.length) values.set(name,value[0]);
      return values.get(name);
    },
    putOperation(kind,value) { operations.set(value.id,{kind,value}); },
    async checkpoint() { durable = structuredClone(operations); },
  };
  const store = { now: () => now, async withScope(callback) {
    try { return await callback(scope); }
    finally { await scope.checkpoint(); }
  }};
  let writes = 0;
  const options = {
    readPage: async (_bindings, cursor) => cursor
      ? {changes:[],nextCursor:cursor,hasMore:false}
      : {changes: writes ? [] : [catalogEdit],nextCursor:"cursor-1",hasMore:false},
    readCatalog: async () => [catalogEntry],
    readProof: async () => assemblyFact,
    readSupplies: async () => ({snapshot:{value:{supplies:projectLocalCatalogRoutes([source,neighbour],operations)}},
      scope:{meta:()=>[shipment]}}),
    sendPrinting: async (_bindings, method, input) => {
      if (method === "route-probe") return {source: writes ? null : printingFact};
      const {intent} = input;
      assert.equal(durable.get(intent.operationId)?.value.status,"pending");
      if (method === "route-receipt") {
        return {result:writes ? {operationId:intent.operationId,status:"already-applied",targetRowId:intent.target.row.id} : null};
      }
      writes++;
      throw new Error("reply lost");
    },
  };
  assert.equal((await runLocalCatalogRouteTick({},store,options)).initialized,true);
  await assert.rejects(runLocalCatalogRouteTick({},store,options),/reply lost/);
  assert.equal(projectLocalCatalogRoutes([source,neighbour],operations)[0],source);
  assert.equal(values.get("localCatalogRouteCursor"),undefined);
  assert.equal((await runLocalCatalogRouteTick({},store,options)).applied,1);
  const result = projectLocalCatalogRoutes([source,neighbour],operations);
  assert.equal(result.length,2);
  assert.equal(result[0],neighbour);
  assert.equal(result[1].sourceId,"box-printing");
  assert.equal(result[1].quantity,320);
  assert.equal(result[1].assemblyShipmentId,shipmentId);
  assert.equal([...operations.values()][0].kind,localCatalogRouteKind);
  assert.equal((await runLocalCatalogRouteTick({},store,options)).applied,0);
  assert.equal(writes,1);
});
