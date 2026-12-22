import assert from "node:assert/strict";
import test from "node:test";
import { catalogRouteSource, planLocalCatalogRoute } from "../worker/cloud/localCatalogRoutePlan.mjs";
import { localCatalogRouteKind, projectLocalCatalogRoutes } from "../worker/cloud/localCatalogRouteProjection.mjs";
import { runLocalCatalogRouteTick, validLocalCatalogRouteReplay } from "../worker/cloud/localCatalogRouteTick.mjs";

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
  sku: article, market: "OZON", store: "1", plan: 320, active: true, ready: true, hasWork: false, packed: 0, sent: 0, cartons: [] };
const catalogEntry = { ...after, name: "Календарь", sheetsPerUnit: "2", xeroxMultiplicity: "4", size: "21×30" };
const fixture = { change, order: source, shipment, orders: [source, existingBox], catalogEntries: [catalogEntry], printingFact, assemblyFact, allowReady: true };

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
  assert.equal(plan({ allowReady: false }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, sent: null } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ assemblyFact: { ...assemblyFact, cartons: [{ label: "a" }] } }).reason, "assembly_unconfirmed_or_started");
  assert.equal(plan({ change: { ...change, after: { ...after, store: "2" } } }).reason, "catalog_identity_changed");
  assert.equal(plan({ catalogEntries: [{ ...catalogEntry, machine: "DTF" }] }).reason, "target_route_unconfirmed");
  assert.equal(plan({ catalogEntries: [{ ...catalogEntry, xeroxMultiplicity: "6" }] }).reason, "target_route_unconfirmed");
  assert.equal(plan({ shipment: { ...shipment, parts: [shipment.parts[0]] } }).reason, "target_part_unconfirmed");
  assert.equal(plan({ orders: [source, existingBox, { ...source, row: 6 }] }).reason, "source_position_conflict");
  assert.equal(plan({ orders: [source, { ...existingBox, article }] }).reason, "target_position_conflict");
});

function tickFixture(input = fixture) {
  const { change, order: source, shipment, orders: [, existingTarget], catalogEntries, printingFact, assemblyFact } = input;
  const now = Date.parse("2026-12-01T14:00:00Z");
  const values = new Map(), operations = new Map();
  const catalogEdit = { ...change, createdAt: new Date(now + 1000).toISOString() };
  const neighbour = { ...existingTarget, quantity: 50,
    printingSupplyId: `${existingTarget.spreadsheetId}:${existingTarget.sheetId}`,
    printingPositionId: `${existingTarget.sheetId}::other:${existingTarget.row}` };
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
  const state = {
    writes: 0, holds: 0, held: false, ready: true, inactive: false, retired: false, printed: false, cancelled: false,
  };
  const options = {
    readPage: async (_bindings, cursor) => cursor
      ? {changes:[],nextCursor:cursor,hasMore:false}
      : {changes: state.hideEvent ? [] : [catalogEdit],nextCursor:"cursor-1",hasMore:false},
    readCatalog: async () => catalogEntries,
    readProof: async (_bindings, _source, _fetcher, settings) => {
      assert.equal(settings.allowReady, true);
      return { ...assemblyFact, ready: state.ready };
    },
    setHold: async (_bindings, request) => {
      const { action, shipmentId: id, externalId, moveId, requireInactive } = request;
      assert.equal(id, shipmentId);
      assert.equal(externalId, assemblyFact.positionId);
      const operation = durable.get(moveId)?.value;
      assert.ok(operation);
      if (action === "hold") {
        assert.equal(operation.status, "pending");
        state.holds++;
        if (state.rejectHold) throw Object.assign(new Error("position changed"), { code: "zzz_catalog_route_hold_conflict" });
        state.held = true;
        state.ready = false;
        return { moveId, state: "held", proof: { ...assemblyFact, ready: false } };
      }
      if (requireInactive) {
        assert.equal(operation.status, "applied");
        if (!state.inactive) throw Object.assign(new Error("position still active"), { code: "zzz_catalog_route_hold_conflict" });
        state.held = false;
        state.retired = true;
        return { moveId, state: "retired", proof: null };
      }
      assert.equal(operation.status, "pending");
      assert.equal(state.cancelled, true);
      state.held = false;
      state.ready = true;
      return { moveId, state: "released", proof: null };
    },
    readSupplies: async () => ({snapshot:{value:{supplies:projectLocalCatalogRoutes([source,neighbour],operations)}},
      scope:{meta:()=>[shipment]}}),
    sendPrinting: async (_bindings, method, input) => {
      if (method === "route-probe") return {source: state.printed ? null : printingFact};
      const {intent} = input;
      assert.equal(durable.get(intent.operationId)?.value.status,"pending");
      if (method === "route-receipt") {
        if (state.printed) return { result: { operationId: intent.operationId, status: "already-applied", targetRowId: intent.target.row.id } };
        if (state.cancelled) return { result: { operationId: intent.operationId, status: "cancelled" } };
        return { result: null };
      }
      if (method === "route-cancel") {
        assert.equal(state.printed, false);
        state.cancelled = true;
        return { result: { operationId: intent.operationId, status: "cancelled" } };
      }
      assert.equal(method, "route-apply");
      assert.equal(state.held, true);
      assert.equal(state.ready, false);
      state.writes++;
      if (state.refuseNative) return { result: { operationId: intent.operationId, status: "source-changed" } };
      if (!state.failBeforeNative) state.printed = true;
      state.hideEvent = true;
      if (state.succeedNative) return { result: { operationId: intent.operationId, status: "applied", targetRowId: intent.target.row.id } };
      throw new Error("reply lost");
    },
  };
  return { store, options, state, values, operations, neighbour };
}

test("the scheduled move holds the unlocked Assembly position and recovers a lost acknowledgement", async () => {
  const { store, options, state, values, operations, neighbour } = tickFixture();
  assert.equal((await runLocalCatalogRouteTick({},store,options)).initialized,true);
  await assert.rejects(runLocalCatalogRouteTick({},store,options),/reply lost/);
  assert.equal(state.held, true);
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
  assert.equal(state.held, true);
  state.inactive = true;
  await runLocalCatalogRouteTick({},store,options);
  assert.equal(state.retired, true);
  assert.equal(state.ready, false);
  assert.equal(state.writes,1);
  assert.equal(state.holds,1);
});

test("the scheduled move processes a department change with the same extension", async () => {
  const { store, options, state, operations } = tickFixture();
  const unchangedExtension = { ...after, printExtension: before.printExtension };
  options.readPage = async () => ({
    changes: state.hideEvent ? [] : [{ ...change, after: unchangedExtension, createdAt: new Date(store.now() + 1000).toISOString() }],
    nextCursor: "cursor-1", hasMore: false,
  });
  options.readCatalog = async () => [{ ...catalogEntry, ...unchangedExtension }];

  await runLocalCatalogRouteTick({}, store, options);
  await assert.rejects(runLocalCatalogRouteTick({}, store, options), /reply lost/);
  assert.equal((await runLocalCatalogRouteTick({}, store, options)).applied, 1);
  assert.equal(state.writes, 1);
  const [{ value: { intent } }] = operations.values();
  assert.equal(intent.target.department, "box");
  assert.equal(intent.target.row.extension, before.printExtension);
  assert.equal(intent.target.row.plan, source.quantity);
});

test("the scheduled review applies only the selected quantity and can update the code in the original department", async () => {
  const updatedCard = { ...before, printExtension: "CP" };
  const choice = { id: JSON.stringify(["supply", source.printingSupplyId, source.printingPositionId]),
    kind: "supply", sourceSupplyId: source.printingSupplyId, sourceRowId: source.printingPositionId,
    sourceRevision: 7, targetSupplyId: source.printingSupplyId, from: "roll", to: "roll",
    fromCode: "CBI", toCode: "CP", originalQuantity: 320, quantity: 325 };
  const reviewed = { ...change, after: updatedCard, routeConfirmation: { token: "a".repeat(64), choices: [choice] } };
  const revisedCatalog = [{ ...updatedCard, name: "Календарь", sheetsPerUnit: "2", rollMultiplicity: "5", size: "21×30" }];
  const setup = { ...fixture, change: reviewed, catalogEntries: revisedCatalog };
  const { store, options, state, operations, neighbour } = tickFixture(setup);
  state.succeedNative = true;
  await runLocalCatalogRouteTick({}, store, options);
  assert.equal((await runLocalCatalogRouteTick({}, store, options)).applied, 1);
  const [{ value: { intent } }] = [...operations.values()].filter(item => item.kind === localCatalogRouteKind);
  assert.equal(intent.source.plan, 320);
  assert.equal(intent.reviewedPlan, 325);
  assert.equal(intent.target.supplyId, intent.source.supplyId);
  assert.notEqual(intent.target.row.id, intent.source.rowId);
  assert.equal(intent.target.row.extension, "CP");
  assert.equal(projectLocalCatalogRoutes([source, neighbour], operations).find(row => row.article === article).quantity, 325);

  const unchanged = tickFixture({ ...setup, change: { ...reviewed, routeConfirmation: { ...reviewed.routeConfirmation, choices: [] } } });
  await runLocalCatalogRouteTick({}, unchanged.store, unchanged.options);
  assert.equal((await runLocalCatalogRouteTick({}, unchanged.store, unchanged.options)).applied, 0);
  assert.equal(unchanged.state.writes, 0);
});

test("a same-route reapplication only changes the reviewed quantity of the exact untouched supply row", async () => {
  const choice = { id: JSON.stringify(["supply", source.printingSupplyId, source.printingPositionId]),
    kind: "supply", sourceSupplyId: source.printingSupplyId, sourceRowId: source.printingPositionId,
    sourceRevision: 7, targetSupplyId: source.printingSupplyId, from: "roll", to: "roll",
    fromCode: "CBI", toCode: "CBI", originalQuantity: 320, quantity: 330 };
  const reviewed = { ...change, after: before, reapply: true,
    routeConfirmation: { token: "a".repeat(64), choices: [choice] } };
  const catalogEntries = [{ ...before, name: "Календарь", sheetsPerUnit: "2", rollMultiplicity: "5", size: "21×30" }];
  const instance = { ...fixture, change: reviewed, catalogEntries };
  assert.equal(planLocalCatalogRoute({ ...instance, choice: { ...choice, quantity: 320 } }).reason, "reviewed_position_changed");
  assert.equal(planLocalCatalogRoute({ ...instance, choice: { ...choice, fromCode: "D" } }).reason, "reviewed_position_changed");
  assert.equal(planLocalCatalogRoute({ ...instance, choice: { ...choice, quantity: 331 } }).reason, "target_route_unconfirmed");
  const { store, options, state, operations, neighbour } = tickFixture(instance);
  state.succeedNative = true;
  await runLocalCatalogRouteTick({}, store, options);
  assert.equal((await runLocalCatalogRouteTick({}, store, options)).applied, 1);
  assert.equal((await runLocalCatalogRouteTick({}, store, options)).applied, 0);
  const [{ value: { intent } }] = operations.values();
  assert.equal(intent.target.supplyId, intent.source.supplyId);
  assert.deepEqual([intent.source.plan, intent.target.row.plan, intent.target.row.extension], [320, 330, "CBI"]);
  const projected = projectLocalCatalogRoutes([source, neighbour], operations);
  assert.equal(projected.find(row => row.article === article).quantity, 330);
  assert.deepEqual(projected.find(row => row.article === neighbour.article), neighbour);
});

test("the exact replay keeps 80 pieces with roll multiplicity 15 and leaves the regular cursor alone", async () => {
  const oldCard = { ...before, machine: "XEROX" };
  const newCard = { ...before };
  const audit = { ...change, before: oldCard, after: newCard };
  const order = { ...source, sourceId: "box-printing", spreadsheetId: boxDoc, sheetId: 32, quantity: 80,
    machine: "XEROX", uid: "32::original-key", printingSupplyId: boxDoc + ":32", printingPositionId: "32::original-key:5" };
  const assembly = { ...assemblyFact, positionId: `${shipmentId}|box:32|uid:original-key|${article}`, plan: 80 };
  const input = { ...fixture, change: audit, order, orders: [order, { ...source, article: "OTHER", row: 8 }],
    catalogEntries: [{ ...newCard, rollMultiplicity: "15", size: "22×16", sheetsPerUnit: "2" }],
    printingFact: { ...printingFact, machine: "XEROX", plan: 80 }, assemblyFact: assembly };
  assert.equal(planLocalCatalogRoute(input).reason, "target_route_unconfirmed");
  const { store, options, state, values, operations } = tickFixture(input);
  const replay = { auditId: audit.id, previousCursor: "v1:907:179b9d54-6d77-4297-843c-9d6159ca0e94",
    shipmentId, sourceSupplyId: order.printingSupplyId, sourceRowId: order.printingPositionId, expectedPlan: 80 };
  assert.equal(validLocalCatalogRouteReplay(replay), true);
  assert.equal(validLocalCatalogRouteReplay({ ...replay, expectedPlan: 0 }), false);
  options.readPage = async (_bindings, cursor) => {
    assert.equal(cursor, replay.previousCursor);
    const createdAt = new Date(store.now() + 1000).toISOString();
    return { changes: [{ ...audit, id: "4930c193-759d-4c0a-a460-76c0925bbbf5", createdAt }, { ...audit, createdAt }],
      nextCursor: "replay-page-end", hasMore: false };
  };
  await runLocalCatalogRouteTick({}, store, options);
  values.set("localCatalogRouteCursor", "live-cursor");
  assert.equal((await runLocalCatalogRouteTick({}, store, { ...options, replay: { ...replay, expectedPlan: 75 }, dryRun: true })).reason,
    "position_unconfirmed");
  const check = await runLocalCatalogRouteTick({}, store, { ...options, replay, dryRun: true });
  assert.equal(check.status, "ready");
  assert.equal(operations.size, 0);
  assert.equal(state.writes, 0);
  state.succeedNative = true;
  assert.deepEqual(await runLocalCatalogRouteTick({}, store, { ...options, replay }), { ...check, status: "applied" });
  assert.deepEqual(await runLocalCatalogRouteTick({}, store, { ...options, replay }), { ...check, status: "already-applied" });
  assert.equal(values.get("localCatalogRouteCursor"), "live-cursor");
  assert.equal(state.writes, 1);
  const [{ value: { intent } }] = operations.values();
  assert.equal(intent.target.row.plan, 80);
  assert.equal(intent.target.row.multiplicity, 15);
  assert.equal(intent.target.row.extension, "CBI");
});

test("a native refusal cancels the intent before restoring Assembly readiness", async () => {
  const { store, options, state, operations } = tickFixture();
  state.refuseNative = true;
  await runLocalCatalogRouteTick({}, store, options);
  assert.equal((await runLocalCatalogRouteTick({}, store, options)).blocked, 1);
  assert.equal(state.ready, true);
  assert.equal(state.writes, 1);
  assert.equal([...operations.values()][0].value.reason, "source-changed");
});

test("a failed hold leaves Printing untouched, and a superseded pending move is cancelled before release", async () => {
  const first = tickFixture();
  first.state.rejectHold = true;
  await runLocalCatalogRouteTick({}, first.store, first.options);
  assert.equal((await runLocalCatalogRouteTick({}, first.store, first.options)).blocked, 1);
  assert.equal(first.state.writes, 0);
  assert.equal(first.state.ready, true);

  const second = tickFixture();
  second.state.failBeforeNative = true;
  await runLocalCatalogRouteTick({}, second.store, second.options);
  await assert.rejects(runLocalCatalogRouteTick({}, second.store, second.options), /reply lost/);
  assert.equal(second.state.held, true);
  assert.equal((await runLocalCatalogRouteTick({}, second.store, second.options)).blocked, 1);
  assert.equal(second.state.cancelled, true);
  assert.equal(second.state.ready, true);
  assert.equal(second.state.writes, 1);
});

test("reviewed Xerox transfer preserves plan and existing geometry while waiting for artwork", () => {
  const choice = { sourceRevision: 7, originalQuantity: 320, from: "roll", quantity: 320, to: "box", targetSupplyId: boxDoc + ":32" };
  const data = { ...fixture, choice, order: { ...source, widthM: 0.15, heightM: 0.21, sheetsInProduct: 4 },
    catalogEntries: [{ ...catalogEntry, sheetsPerUnit: "", size: "", xeroxMultiplicity: "" }] };
  const result = planLocalCatalogRoute(data);
  assert.equal(result.status, "ready");
  assert.equal(result.intent.target.row.plan, 320);
  assert.equal(result.intent.target.row.multiplicity, null);
  assert.equal(result.projection.targetOrder.layoutMultiplicityPending, true);
  assert.equal(result.projection.targetOrder.sheetsInProduct, 4);
  assert.equal(result.projection.targetOrder.widthM, 0.15);
  assert.equal(planLocalCatalogRoute({ ...data, choice: { ...choice, quantity: 321 } }).status, "blocked");
  assert.equal(planLocalCatalogRoute({ ...data, choice: undefined }).status, "blocked");
  assert.equal(planLocalCatalogRoute({ ...data, order: source }).intent.target.row.sheetsInProduct, null);
});
test("idle catalog reconciliation preserves ten units on Xerox and skips started or ambiguous rows", async () => {
  const order = { ...source, quantity:10, localD1:true };
  const entry = { ...catalogEntry, sheetsPerUnit:"3", xeroxMultiplicity:"4" };
  for (const [hasWork, cards, expected] of [[false,[entry],1],[true,[entry],0],[false,[entry,entry],0]]) {
    const {store,options,state,operations}=tickFixture({...fixture, order, orders:[order,existingBox],
      printingFact:{...printingFact,plan:10,hasWork},assemblyFact:{...assemblyFact,plan:10},catalogEntries:cards});
    state.hideEvent=true;
    state.succeedNative=true;
    const bindings={RITM_LOCAL_CATALOG_ROUTE_REVIEW_ACTIVE:"true"};
    await runLocalCatalogRouteTick(bindings,store,options);
    const result=await runLocalCatalogRouteTick(bindings,store,options);
    assert.equal(state.writes,expected,JSON.stringify(result));
    if (expected) {
      const {intent}=Array.from(operations.values())[0].value;
      assert.equal(intent.catalogPlan,10);
      assert.equal(intent.target.row.plan,10);
      assert.equal(intent.target.row.extension,"X");
      assert.equal(intent.target.department,"box");
      state.inactive=true;
      await runLocalCatalogRouteTick(bindings,store,options);
      assert.equal(state.writes,1);
    }
  }
});
