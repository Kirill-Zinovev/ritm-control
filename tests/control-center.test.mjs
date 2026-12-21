import test from "node:test";
import assert from "node:assert/strict";
import { controlCenter } from "../worker/cloud/controlCenter.mjs";
import { assemblyV2Origin } from "../worker/cloud/assemblyV2Transport.js";
function fixture() {
  const id = crypto.randomUUID(),
    shipmentId = "RITM-SUPPLY-" + id,
    article = "AD0003.A6030";
  const supply = {
    id: shipmentId,
    name: "WB МОСКВА (2 магазин)",
    parts: [
      {
        department: "roll",
        sheetId: 31,
        documentId: "RITM_LOCAL_D1_ROLL_PRINTING",
      },
      {
        department: "box",
        sheetId: 32,
        documentId: "RITM_LOCAL_D1_BOX_PRINTING",
      },
    ],
  };
  const line = {
    department: "roll",
    article,
    quantity: 100,
    store: "2",
    machine: "2-GO",
    extension: "CBI",
    size: "21x30",
    sheetsInProduct: 2,
  };
  const card = {
    article,
    store: "2",
    machine: "XEROX",
    printExtension: "X",
    sheetsPerUnit: "2",
    xeroxMultiplicity: "4",
    size: "21x30",
    name: "Тест",
  };
  const rawUid = "ritm-" + id + "-1";
  const print = {
    supply: "RITM_LOCAL_D1_ROLL_PRINTING:31",
    rowId: "31::" + rawUid + ":5",
    plan: 100,
    article,
    printed: 0,
    cut: 0,
    taken: 0,
    revision: 7,
  };
  const position = {
    shipment: shipmentId,
    position: shipmentId + "|uid:" + rawUid + "|" + article,
    sku: article,
    market: "WB",
    store: "2",
    plan: 100,
    packed: 0,
    boxed: 0,
    sent: 0,
  };
  const facts = {
    assembly: [position],
    printing: [print],
    history: [],
    status: "synced",
  };
  const scope = {
    operations: new Map([
      [
        id,
        {
          kind: "local-production-supply",
          value: { id, supply, lines: [line] },
        },
      ],
    ]),
    meta: (k) => (k === "localCatalogRouteStartedAt" ? 1 : undefined),
    checkpoint: async () => {},
    putOperation(kind, value) {
      this.operations.set(value.id, { kind, value });
    },
  };
  const store = {
    localProductionScope: async () => scope,
    now: Date.now,
    readOperationsByKind: async () => [],
    withScope: (fn) => fn(scope),
  };
  const calls = [];
  const bindings = {
    RITM_LOCAL_D1_PRODUCTION: "true",
    RITM_ASSEMBLY_V2_TARGET_URL: assemblyV2Origin,
    RITM_ASSEMBLY_V2_FEED_SECRET: "a".repeat(64),
    RITM_CONTROL_FACTS: { fetch: async () => Response.json(facts) },
    RITM_LOCAL_PRINTING_STATE: {
      fetch: async (url, init) => {
        if (url.endsWith("route-probe"))
          return Response.json({
            ok: true,
            source: {
              article,
              machine: "2-GO",
              extension: "CBI",
              plan: 100,
              expectedRevision: 7,
              hasWork: !!print.taken,
            },
          });
        const { intent } = JSON.parse(init.body);
        calls.push(intent);
        return Response.json({
          ok: true,
          result: {
            operationId: intent.operationId,
            targetRowId: intent.target.row.id,
            status: "applied",
          },
        });
      },
    },
  };
  const fetcher = async (url, init) => {
    if (url.endsWith("production-catalog"))
      return Response.json({
        ok: true,
        productDetailsVersion: 1,
        entries: [card],
      });
    const { moveId } = JSON.parse(init.body);
    return Response.json({
      ok: true,
      matched: true,
      revision: 1,
      safe: true,
      hasWork: false,
      position: {
        ...position,
        active: true,
        ready: false,
        supplyActive: true,
        cartons: [],
        supplyId: shipmentId,
        positionId: position.position,
      },
      hold: { moveId, state: "held" },
    });
  };
  const run = (input) =>
    controlCenter(bindings, store, fetcher, input, input ? "POST" : "GET");
  return { position, card, print, calls, run, facts, bindings, store, fetcher };
}
test("owner center checks both systems and applies only the reviewed plan", async () => {
  const { calls, run } = fixture();
  const {
    rows: [r],
  } = await run();
  assert.equal(r.eligible, true);
  assert.equal(r.target, "box");
  const input = { id: r.id, stamp: r.stamp, action: "preview" };
  const { confirmation } = await run(input);
  assert.equal(calls.length, 0);
  assert.equal(
    (await run({ ...input, action: "apply", confirmation, quantity: 500 }))
      .status,
    "applied",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target.row.plan, 100);
});
test("withdraws approval after work starts, card changes or reference goes missing", async () => {
  const { run, position, card, print, calls, facts } = fixture();
  const {
    rows: [r],
  } = await run();
  const input = { id: r.id, stamp: r.stamp, action: "preview" };
  const { confirmation } = await run(input);
  for (const [object, k, v] of [
    [print, "taken", 1],
    [print, "printed", 1],
    [position, "worked", 1],
    [position, "boxed", 1],
    [position, "store", "1"],
    [card, "store", "1"],
    [card, "printExtension", "Y"],
    [facts, "assembly", []],
  ]) {
    const old = object[k];
    object[k] = v;
    await assert.rejects(run({ ...input, action: "apply", confirmation }));
    object[k] = old;
  }
  assert.equal(calls.length, 0);
});

test("no automatic transfer for mismatched quantity step or store", async () => {
  const { card, run, print } = fixture();
  card.xeroxMultiplicity = "11";
  assert.equal((await run()).rows[0].eligible, false);
  card.store = "1";
  const row = (await run()).rows[0];
  assert.ok(row.reasons.includes("Привязка к магазину"));
  assert.equal(row.eligible, false);
  print.plan = 70;
  assert.equal(
    (await run()).sections.find((x) => x.type === "roll").received,
    0,
  );
});

test("catalog delivery checks each saved route and never writes when checking", async () => {
  const {catalogDelivery}=await import("../worker/cloud/catalogDelivery.mjs");
  const {card,bindings,store,fetcher,print}=fixture();
  Object.assign(card,{market:"WB",machine:"2-GO",printExtension:"CBI"});
  const job={...print,department:"roll",market:"WB",catalogStore:"2",machine:"2-GO",extension:"CBI",
    size:"21x30",sheetsInProduct:2,supplyId:print.supply};
  const check=async()=> (await catalogDelivery(bindings,store,card,fetcher)).checks;
  bindings.RITM_LOCAL_PRINTING_STATE.fetch=async (url,init)=>{
    assert.ok(url.endsWith("route-geometry-candidates"));
    assert.equal(JSON.parse(init.body).filter.store,"2");
    return Response.json({ok:true,rows:[job]});
  };
  const rows=await check();
  for(const section of ["main","roll","cut","assembly"])assert.equal(rows.find(r=>r.section===section)?.reason,"",JSON.stringify(rows));
  job.catalogStore="1";
  assert.match((await check()).find(r=>r.section==="roll").reason,/магазин/);
  job.catalogStore="2";job.started=true;job.sheetsInProduct=5;
  assert.match((await check()).find(r=>r.section==="roll").reason,/Работа начата/);
  bindings.RITM_LOCAL_PRINTING_STATE.fetch=async()=>new Response(null,{status:503});
  assert.match((await check()).find(r=>r.section==="roll").reason,/Нет ответа/);
});
