import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { openDatabase } from "../server/local-db";
import { createDatabase } from "../server/database";
import { syncRitm, ritmApi, syncRitmStockCatalog } from "../server/ritm-api";
import { syncPrintingCatalog, type PrintingCatalogChange } from "../server/printing-catalog-sync";
import { readWorkHistory } from "../server/work-history";
import type { RitmFeed, RitmSupply, RitmPosition } from "../shared/ritm";
import type { CatalogEntry } from "../shared/catalog";
import type { Snapshot } from "../shared/model";
import { fixture } from "./fixtures";
import { catalogApi } from "../server/catalog-api";
import type { LayoutCatalogFetcher } from "../server/layout-catalog";
const id = "RITM-SUPPLY-00000000-0000-4000-8000-000000000001";
const env = {
  RITM_ASSEMBLY_V2_FEED_URL:
    "https://ritm-erp.zinovevkirill234.chatgpt.site/api/assembly-v2/feed",
  RITM_ASSEMBLY_V2_FEED_SECRET: "ab".repeat(32),
};

test("catalog saves can signal only the signed stock catalog refresh", async () => {
  const refresh = await syncRitmStockCatalog(env, async (input, init) => {
    const request = new Request(input, init);
    const path = "/api/assembly-v2/stock-catalog-sync";
    assert.equal(request.url, `https://ritm-erp.zinovevkirill234.chatgpt.site${path}`);
    assert.equal(request.redirect, "manual");
    const body = await request.text();
    assert.equal(body, "{}");
    const signed = JSON.stringify([1, "POST", path, request.headers.get("x-assembly-v2-at"),
      request.headers.get("x-assembly-v2-nonce"), createHash("sha256").update(body).digest("hex")]);
    assert.equal(request.headers.get("x-assembly-v2-signature"), createHmac("sha256", env.RITM_ASSEMBLY_V2_FEED_SECRET).update(signed).digest("hex"));
    return Response.json({ ok: true });
  });
  assert.equal(refresh, true);
});

const position = (
  sku: string,
  sourceId: RitmPosition["sourceId"] = "roll-printing",
  store = "",
): RitmPosition => ({
  positionId: `${id}|${sourceId === "box-printing" ? "box:11|" : ""}uid:TEST-${sku}|${sku}`,
  sku,
  name: sku,
  quantity: 100,
  sourceId,
  sheetId: sourceId === "box-printing" ? 11 : 10,
  row: 5,
  rawUid: `TEST-${sku}`,
  store,
  storeStatus: store ? "matched" : "missing",
});
const source = (): RitmSupply => ({
  shipmentId: id,
  title: "OZON ТЕСТ · Москва",
  market: "OZON",
  locked: false,
  positions: [
    position("SKU-A"),
    position("SKU-A", "box-printing"),
    position("SKU-B"),
  ],
});
function feed(supplies: RitmSupply[], revision = Date.now()): RitmFeed {
  return {
    format: "ritm-assembly-v2",
    version: 1,
    sourceRevision: revision,
    sourceAt: new Date(revision).toISOString(),
    activeShipmentIds: supplies.map((s) => s.shipmentId),
    supplies,
    issues: [],
  };
}
function catalog(sku: string, store: string, norm = 100): CatalogEntry {
  return {
    id: JSON.stringify(["OZON", store, sku]),
    market: "OZON",
    store,
    sku,
    aliases: [sku],
    name: sku,
    barcode: "0012345678901",
    kind: "Наклейки",
    category: "Наклейки",
    machine: "2-GO",
    packaging: "П.17х22",
    size: "А5",
    sheetsPerUnit: "1",
    printFolder: "",
    catalogDepartment: "",
    boxType: "М",
    unitsPerBox: norm,
    rollMultiplicity: "",
    xeroxMultiplicity: "",
    capacitySource: "consistent",
    photoId: null,
    issues: [],
    rows: [],
  };
}
async function context(
  entries = [catalog("SKU-A", "1"), catalog("SKU-B", "2", 200)],
) {
  const db = await openDatabase();
  db.sqlite
    .prepare(
      "insert into av2_catalog_imports(id,manifest,state,created_at,actor) values('TEST-CATALOG','{}','active',?,'test')",
    )
    .run(new Date().toISOString());
  db.sqlite
    .prepare(
      "insert into av2_meta(id,revision,active_catalog_id) values(1,0,'TEST-CATALOG')",
    )
    .run();
  for (const e of entries) {
    db.sqlite
      .prepare(
        "insert into av2_catalog_entries(id,import_id,entry_id,market,store,sku,search,machine,review,data) values(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        e.id,
        "TEST-CATALOG",
        e.id,
        e.market,
        e.store,
        e.sku,
        e.sku,
        e.machine,
        0,
        JSON.stringify(e),
      );
    db.sqlite
      .prepare(
        "insert into av2_catalog_aliases(id,import_id,market,store,alias,entry_id,is_primary) values(?,?,?,?,?,?,1)",
      )
      .run(e.id, "TEST-CATALOG", e.market, e.store, e.sku, e.id);
  }
  let current = feed([source()]),
    requests = 0;
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requests++;
    assert.equal(String(url), env.RITM_ASSEMBLY_V2_FEED_URL);
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "manual");
    const h = new Headers(init?.headers),
      at = h.get("x-assembly-v2-at")!,
      nonce = h.get("x-assembly-v2-nonce")!;
    assert.equal(
      h.get("x-assembly-v2-signature"),
      createHmac("sha256", env.RITM_ASSEMBLY_V2_FEED_SECRET)
        .update(JSON.stringify([1, "GET", "/api/assembly-v2/feed", at, nonce]))
        .digest("hex"),
    );
    return new Response(JSON.stringify(current), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const sync = (force = true) => syncRitm(db.store, db, env, { force, fetcher });
  const state = (supply?: string) =>
    db.snapshot(supply ?? null) as Promise<Snapshot>;
  const cmd = (action: string, payload: Record<string, unknown>) =>
    db.command(action, payload, crypto.randomUUID(), "test-owner");
  return {
    db,
    sync,
    state,
    cmd,
    setFeed: (next: RitmFeed) => {
      current = next;
    },
    requests: () => requests,
  };
}

test("signed manual removal persists across stale imports and preserves work history", async t => {
  const c = await context(); t.after(()=>c.db.sqlite.close());
  const s = source();
  const items = ["SKU-A","SKU-B"].map(sku => {
    const itemId = crypto.randomUUID(), positionId = id+"|manual:"+itemId+"|"+sku;
    return {itemId,positionId,shipmentId:id,sku};
  });
  s.positions = items.map(p=>({...position(p.sku,"assembly-only"),positionId:p.positionId}));
  c.setFeed(feed([s])); await c.sync();
  const remove = (n:number,key:string) => c.db.command("ritm.removeManualItem",items[n],key,"ritm-service");
  const key = crypto.randomUUID();
  assert.equal((await remove(0,key)).status,"synced");
  assert.equal((await remove(0,key)).status,"synced");
  s.positions[0].quantity++;
  c.setFeed(feed([s],Date.now()+50)); await c.sync();
  const rows = c.db.sqlite.prepare("select id,source_active from av2_positions where external_id=?");
  assert.equal((rows.get(items[0].positionId) as {source_active:number}).source_active,0);
  await c.cmd("employee.create",{name:"Тест"});
  const state = await c.state();
  await c.cmd("work.save",{positionId:(rows.get(items[1].positionId) as {id:string}).id,employeeId:state.employees[0].id,operation:"packing",qty:1});
  assert.equal((await remove(1,crypto.randomUUID())).status,"rejected");
  assert.equal((rows.get(items[1].positionId) as {source_active:number}).source_active,1);
});

test("RITM confirmed deletion archives every store of one shipment and prevents stale reactivation", async t => {
  const c = await context(); t.after(() => c.db.sqlite.close());
  const original = source();
  const otherId = "RITM-SUPPLY-00000000-0000-4000-8000-000000000003";
  const other = {...original,shipmentId:otherId,positions:original.positions.map(p=>({...p,positionId:p.positionId.replace(id,otherId)}))};
  const current = feed([original, other]);
  c.setFeed(current);
  assert.equal((await c.sync()).status, "synced");
  await c.cmd("employee.create", {name:"Тест"});
  const sourceRow = c.db.sqlite.prepare("select id from av2_supplies where origin_shipment_id=? and store='1'").get(id) as {id:string};
  const active = await c.state(sourceRow.id);
  await c.cmd("work.save", { positionId:active.positions[0].id, employeeId:active.employees[0].id, operation:"packing",qty:1 });
  const deletion = {eventId:"production-delete:00000000-0000-4000-8000-000000000004", shipmentId:id};
  const call = (actor:string) => ritmApi(new Request("https://assembly.test/api/ritm/retire-shipments", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({deletions:[deletion]}),
  }),c.db.store,c.db,actor,env);
  assert.equal((await call("owner")).status,403);
  assert.deepEqual(await (await call("ritm-service")).json(), {ok:true,retired:[deletion]});
  const revision = await c.db.revision();
  assert.equal((await call("ritm-service")).status,200);
  assert.equal(await c.db.revision(),revision);
  c.setFeed(feed([original,other],current.sourceRevision+1));
  assert.equal((await c.sync()).status,"synced");
  const rows = c.db.sqlite.prepare("select source_active from av2_supplies where origin_shipment_id=?");
  assert.deepEqual(rows.all(id).map(r=>r.source_active),[0,0]);
  assert.deepEqual(rows.all(otherId).map(r=>r.source_active),[1,1]);
  const refreshed = await c.state(sourceRow.id);
  assert.ok(refreshed.supplies.every(group => group.originShipmentId !== id));
  assert.notEqual(refreshed.selectedSupplyId, sourceRow.id);
  const history = await readWorkHistory(c.db.store, new URL(`https://assembly.test/api/work-history?supply=${sourceRow.id}`));
  assert.equal(history.total,1);
});

test("imported deadlines update Assembly without importing positions or changing work", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const at = Date.now() - 1000;
  const shipment: RitmSupply = {
    ...source(),
    schedule: { readyAt: null, packingAt: null, shipAt: null, urgent: false, printed: true, cut: true },
    positions: [position("SKU-A", "box-printing", "1")],
  };
  c.setFeed(feed([shipment], at));
  assert.equal((await c.sync()).status, "synced");
  await c.cmd("employee.create", { name: "Тест" });
  const initial = await c.state();
  const supply = initial.supplies[0];
  const positionId = initial.positions[0].id;
  await c.cmd("work.save", { positionId, employeeId: initial.employees[0].id, operation: "packing", qty: 3 });
  await c.cmd("carton.create", { supplyId: supply.id });
  const carton = (await c.state(supply.id)).cartons.find(item => item.state === "open")!;
  await c.cmd("allocation.add", { positionId, cartonId: carton.id, qty: 3 });
  const before = await c.state(supply.id);
  const dates = {
    readyAt: "2026-12-25T10:37:00.000Z",
    packingAt: "2026-12-28T10:37:00.000Z",
    shipAt: "2026-12-29T10:37:00.000Z",
  };
  const deadlines = {
    ...feed([], at + 1), activeShipmentIds: [id], importedDeadlines: [{ shipmentId: id, ...dates }],
  };
  c.setFeed(deadlines);
  assert.equal((await c.sync()).status, "synced");
  const after = await c.state(supply.id);
  assert.deepEqual(after.supplies[0].schedule, { ...shipment.schedule, ...dates });
  assert.deepEqual(after.positions, before.positions);
  assert.deepEqual(after.works, before.works);
  assert.deepEqual(after.cartons, before.cartons);
  assert.equal(after.revision, before.revision + 1);
  assert.equal((await c.sync()).status, "synced");
  assert.equal((await c.state(supply.id)).revision, after.revision);
  c.setFeed({
    ...deadlines, ...feed([], at + 2), activeShipmentIds: [id],
    importedDeadlines: [{ shipmentId: id, readyAt: null, packingAt: null, shipAt: null }],
  });
  assert.equal((await c.sync()).status, "synced");
  assert.deepEqual((await c.state(supply.id)).supplies[0].schedule, shipment.schedule);
});

test("a local feed retirement removes a completed imported job, keeps its carton and blocks late replay", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const at = Date.now() - 1000;
  const part = (shipmentId: string): RitmSupply => ({ ...source(), shipmentId,
    positions:[{ ...position("SKU-A", "box-printing", "1"), positionId: `${shipmentId}|box:11|uid:TEST-SKU-A`, quantity: 3 }] });
  const box = part("RITM-BOX-11"), roll = part("RITM-ROLL-11");
  const earlier = feed([box, roll], at);
  c.setFeed(earlier);
  assert.equal((await c.sync()).status, "synced");
  const supply = (await c.state()).supplies.find(row => row.originShipmentId === box.shipmentId)!;
  await c.cmd("employee.create", {name:"Тест"});
  const initial = await c.state(supply.id);
  const oid = initial.positions[0].id;
  await c.cmd("work.save", {positionId:oid,employeeId:initial.employees[0].id,operation:"packing",qty:3});
  await c.cmd("carton.create", {supplyId:supply.id});
  const carton = (await c.state(supply.id)).cartons.find(item => item.state === "open")!;
  await c.cmd("allocation.add", {positionId:oid,cartonId:carton.id,qty:3});
  const before = await c.state(supply.id);
  const historyUrl = new URL(`https://assembly.test/api/work-history?supply=${supply.id}`);
  const beforeHistory = await readWorkHistory(c.db.store, historyUrl);
  const positionHistory = new URL(historyUrl);
  positionHistory.searchParams.set("position", oid);
  const exact = await readWorkHistory(c.db.store, positionHistory);
  assert.equal(exact.total, 1);
  assert.equal(exact.items[0].positionId, oid);
  positionHistory.searchParams.set("position", "different-row");
  assert.equal((await readWorkHistory(c.db.store, positionHistory)).total, 0);
  c.setFeed({...earlier, sourceRevision:at+1,sourceAt:new Date(at+1).toISOString(), retiredShipmentIds:[box.shipmentId]});
  assert.equal((await c.sync()).status, "waiting");
  assert.equal((await c.state(supply.id)).positions[0].sourceActive, true);
  c.setFeed({...feed([roll], at + 1), retiredShipmentIds:[box.shipmentId]});
  assert.equal((await c.sync()).status, "synced");
  const revision = await c.db.revision();
  assert.equal((await c.sync()).status, "synced");
  assert.equal(await c.db.revision(), revision);
  c.setFeed(feed([box, roll], at + 2));
  assert.equal((await c.sync()).status, "synced");
  for (const previous of [undefined,supply.id]) {
    const roster = await c.state(previous);
    assert.deepEqual(roster.supplies.map(item => item.originShipmentId), [roll.shipmentId]);
    assert.notEqual(roster.selectedSupplyId, supply.id);
    assert.deepEqual(roster.cartons.find(item => item.id === carton.id)?.items, before.cartons.find(item => item.id === carton.id)?.items);
  }
  const collector = await c.db.snapshot(supply.id, true, true) as Snapshot;
  assert.ok(collector.supplies.every(group => group.originShipmentId !== box.shipmentId &&
    (group.sources || []).every(member => member.originShipmentId !== box.shipmentId)));
  assert.notEqual(collector.selectedSupplyId, supply.id);
  const totals = c.db.sqlite.prepare("select p.source_active,t.packing,t.boxed from av2_positions p join av2_position_totals t on t.position_id=p.id where p.id=?").get(oid)!;
  assert.deepEqual([totals.source_active,totals.packing,totals.boxed], [0,3,3]);
  assert.equal(beforeHistory.total, 1);
  assert.deepEqual(await readWorkHistory(c.db.store, historyUrl), beforeHistory);
});

test("unchanged complete feed skips writes; conflicting content still reaches revision validation", async t => {
  const c = await context(); t.after(() => c.db.sqlite.close());
  const current = feed([source()]); c.setFeed(current);
  assert.equal((await c.sync()).status, "synced");
  const writes: string[] = [];
  const batch = c.db.store.batch.bind(c.db.store);
  c.db.store.batch = async statements => { writes.push(...statements.map(s=>s.sql)); await batch(statements); };
  c.db.sqlite.exec("update av2_ritm_sync set checked_at=0");
  await c.sync(false);
  assert.ok(writes.length > 0);
  assert.ok(writes.every(sql=>sql.includes("av2_ritm_sync")), writes.join("\n"));
  c.setFeed({...current,supplies:current.supplies.map(s=>({...s,positions:s.positions.map(p=>({...p,quantity:120}))}))});
  c.db.sqlite.exec("update av2_ritm_sync set checked_at=0");
  assert.equal((await c.sync(false)).status, "partial");
  assert.ok((await c.state()).positions.every(p=>p.plan===100));
  c.setFeed(feed(current.supplies.map(s=>({...s,positions:s.positions.map(p=>({...p,quantity:120}))})),current.sourceRevision+1));
  c.db.sqlite.exec("update av2_ritm_sync set checked_at=0");
  assert.equal((await c.sync(false)).status,"synced");
  assert.ok((await c.state()).positions.every(p=>p.plan===120));
});
test("deadline-only revisions reach the collector with the exact source and preserve work", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const at = Date.now() - 100;
  const shipment = { ...source(), positions: [position("SKU-A", "roll-printing", "1")] };
  c.setFeed(feed([shipment], at));
  assert.equal((await c.sync()).status, "synced");
  const first = await c.state();
  const positionId = first.positions[0].id;
  const readyAt = new Date(at + 1000).toISOString();
  const packingAt = new Date(at + 2000).toISOString();
  const shipAt = new Date(at + 3000).toISOString();
  const schedule = { readyAt, packingAt, shipAt, urgent: true, printed: true, cut: false };
  c.db.sqlite.prepare("insert into av2_position_totals(position_id,packing) values(?,100)").run(positionId);
  c.setFeed(feed([{ ...shipment, schedule }], at + 1));
  assert.equal((await c.sync()).status, "synced");
  const state = await c.db.snapshot(first.selectedSupplyId, true, true) as Snapshot;
  assert.deepEqual(state.sourceSupplies?.[0].schedule, schedule);
  assert.equal(state.sourceSupplies?.[0].packingComplete, true);
  assert.equal(state.positions[0].id, positionId);
  assert.equal(state.positions[0].packing, 100);
  c.setFeed(feed([shipment], at + 2));
  assert.equal((await c.sync()).status, "synced");
  const cleared = await c.db.snapshot(first.selectedSupplyId, true, true) as Snapshot;
  assert.equal(cleared.sourceSupplies?.[0].schedule, undefined);
});

test("twelve collectors recover a stale RITM source via one signed refresh without duplicating positions or work", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  let reads = 0,
    refreshes = 0,
    refreshed = false;
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/assembly-v2/refresh") {
      refreshes++;
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "manual");
      assert.equal(init?.body, "{}");
      const headers = new Headers(init?.headers),
        at = headers.get("x-assembly-v2-at"),
        nonce = headers.get("x-assembly-v2-nonce");
      const { createHash } = await import("node:crypto");
      assert.equal(
        headers.get("x-assembly-v2-signature"),
        createHmac("sha256", env.RITM_ASSEMBLY_V2_FEED_SECRET)
          .update(
            JSON.stringify([
              1,
              "POST",
              path,
              at,
              nonce,
              createHash("sha256").update("{}").digest("hex"),
            ]),
          )
          .digest("hex"),
      );
      refreshed = true;
      return new Response(JSON.stringify({ ok: true, refreshed: true }), {
        headers: { "content-type": "application/json" },
      });
    }
    assert.equal(path, "/api/assembly-v2/feed");
    assert.equal(init?.method, "GET");
    reads++;
    return new Response(
      JSON.stringify(
        refreshed
          ? feed([source()])
          : {
              ok: false,
              error: "assembly_v2_source_stale",
              message: "Источник устарел.",
            },
      ),
      {
        status: refreshed ? 200 : 409,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  await Promise.all(
    Array.from({ length: 12 }, () =>
      syncRitm(c.db.store, c.db, env, { force: true, fetcher }),
    ),
  );
  assert.equal(reads, 2);
  assert.equal(refreshes, 1);
  assert.equal((await syncRitm(c.db.store, c.db, env)).status, "synced");
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_positions").get()!.n,
    3,
  );
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_work").get()!.n,
    0,
  );
});

test("source refresh failures preserve facts and keep their error status", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  const before = await c.state();
  for (const code of ["assembly_v2_source_stale", "assembly_v2_snapshot_pending", "assembly_v2_source_changed"]) {
    let refreshes = 0;
    const fetcher = (async (url: RequestInfo | URL) => {
      if (new URL(String(url)).pathname.endsWith("/refresh")) {
        refreshes++;
        return new Response(
          JSON.stringify({ ok: false, message: "Чтение не подтверждено." }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: false,
          error: code,
          message: "Прежние данные сохранены.",
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    assert.equal(
      (await syncRitm(c.db.store, c.db, env, { force: true, fetcher })).status,
      "waiting",
    );
    assert.equal(refreshes, 1);
    assert.deepEqual((await c.state()).positions, before.positions);
  }
});

test("a busy feed retains confirmed data and work delivery and retries on the normal poll", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const issues = [{ shipmentId: id, title: "Поставка", message: "Проверьте назначение магазина." }];
  c.setFeed({ ...feed([source()]), issues });
  const previous = await c.sync();
  assert.equal(previous.status, "partial");
  await c.cmd("employee.create", { name: "Сборщик" });
  const state = await c.state();
  await c.cmd("work.save", {
    positionId: state.positions[0].id, employeeId: state.employees[0].id, operation: "packing", qty: 1,
  });
  const before = await c.state();
  const statusApi = async () => (await ritmApi(
    new Request("https://assembly.test/api/ritm/status"), c.db.store, c.db, "owner", env,
  )).json();
  const delivery = (await statusApi()).workDelivery;
  assert.equal(delivery.pending, 1);
  const errorLog = t.mock.method(console,"error",() => {});
  let reads = 0;
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input),env.RITM_ASSEMBLY_V2_FEED_URL);
    assert.equal(init?.method,"GET");
    reads++;
    return Response.json({ error: "assembly_v2_source_busy" }, { status: 409 });
  };
  const sync = (force: boolean) => syncRitm(c.db.store,c.db,env,{ force,fetcher });
  const retrying = await sync(true);
  assert.equal(retrying.status, "retrying");
  assert.match(retrying.message, /повторит проверку автоматически/);
  assert.deepEqual([retrying.sourceAt,retrying.supplies,retrying.groups,retrying.positions,retrying.issues],
    [previous.sourceAt,previous.supplies,previous.groups,previous.positions,issues]);
  assert.deepEqual((await statusApi()).workDelivery,delivery);
  assert.deepEqual((await c.state()).positions,before.positions);
  assert.equal((await sync(false)).status,"retrying");
  assert.equal(reads,1);
  assert.equal(errorLog.mock.callCount(),0);

  c.db.sqlite.exec("update av2_ritm_sync set checked_at=0");
  c.setFeed(feed([source()]));
  assert.equal((await c.sync(false)).status,"synced");
  assert.deepEqual((await statusApi()).workDelivery,delivery);
});

test("only the exact 409 busy conflict is deferred, including a signed refresh collision", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const errorLog = t.mock.method(console,"error",() => {});
  const read = (status: number, error: string) => Response.json({ error }, { status });
  const paths: string[] = [];
  const refresh = await syncRitm(c.db.store,c.db,env,{ force:true,fetcher:async (input) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    return read(409, url.pathname.endsWith("/refresh") ? "assembly_v2_source_busy" : "assembly_v2_source_stale");
  } });
  assert.equal(refresh.status,"retrying");
  assert.deepEqual(paths,["/api/assembly-v2/feed","/api/assembly-v2/refresh"]);
  assert.equal(errorLog.mock.callCount(),0);

  // An explicitly requested check can immediately observe a released hold.
  for (const [status, code] of [[409,"assembly_v2_source_conflict"], [503,"assembly_v2_source_busy"]] as const) {
    const failed = await syncRitm(c.db.store,c.db,env,{ force:true,fetcher:async () => read(status,code) });
    assert.equal(failed.status,"waiting");
    assert.equal(failed.issues.length,1);
  }
  assert.equal(errorLog.mock.callCount(),2);
});

test("RITM groups two departments by exact origin while keeping stores separate and starting facts at zero", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const status = await c.sync();
  assert.equal(status.status, "synced");
  assert.equal(status.supplies, 1);
  assert.equal(status.groups, 2);
  assert.equal(status.positions, 3);
  const s = await c.state();
  assert.ok(s.supplies.every((s) => s.originShipmentId === id));
  const all = await Promise.all(s.supplies.map((s) => c.state(s.id)));
  const p = all.flatMap((s) => s.positions);
  assert.equal(new Set(p.map((p) => p.externalId)).size, 3);
  assert.ok(
    p.every(
      (p) =>
        p.packing === 0 && p.cut === 0 && p.assembly === 0 && p.boxed === 0,
    ),
  );
  assert.deepEqual(
    new Set(p.filter((p) => p.sku === "SKU-A").map((p) => p.unitsPerBox)),
    new Set([100]),
  );
});
test("twelve simultaneous clients share one source read; retry and unchanged heartbeat create no copies or work", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await Promise.all(Array.from({ length: 12 }, () => c.sync()));
  assert.equal(c.requests(), 1);
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_positions").get()!.n,
    3,
  );
  const before = await c.db.revision();
  c.setFeed(feed([source()], Date.now() + 10));
  await c.sync();
  assert.equal(await c.db.revision(), before);
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_work").get()!.n,
    0,
  );
});
test("source plan reduction and removed row preserve saved facts, carton norm, full source IDs and UUID", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  let s = await c.state();
  const group = s.supplies.find((s) => s.store === "1")!;
  s = await c.state(group.id);
  const p = s.positions[0];
  await c.cmd("employee.create", { name: "Тест: Иван" });
  s = await c.state(group.id);
  const carton = String(
    (await c.cmd("carton.create", { supplyId: group.id })).cartonId,
  );
  await c.cmd("work.save", {
    positionId: p.id,
    employeeId: s.employees[0].id,
    operation: "packing",
    qty: 10,
    cartonId: carton,
  });
  const reduced = source();
  reduced.positions = reduced.positions.map((x) => ({ ...x, quantity: 5 }));
  c.setFeed(feed([reduced], Date.now() + 20));
  await c.sync();
  s = await c.state(group.id);
  assert.equal(s.positions.find((x) => x.id === p.id)!.packing, 10);
  assert.equal(s.positions.find((x) => x.id === p.id)!.plan, 5);
  assert.equal(s.cartons[0].items[0].externalSupplyId, id);
  assert.equal(s.cartons[0].items[0].externalPositionId, p.externalId);
  reduced.positions = reduced.positions.filter(
    (x) => x.positionId !== p.externalId,
  );
  c.setFeed(feed([reduced], Date.now() + 30));
  await c.sync();
  s = await c.state(group.id);
  const removed = s.positions.find((x) => x.id === p.id)!;
  assert.equal(removed.sourceActive, false);
  assert.equal(removed.ready, false);
  assert.equal(removed.packing, 10);
  assert.equal(s.cartons[0].items[0].qty, 10);
  assert.equal(s.cartons[0].items[0].unitsPerBox, 100);
  const direction = (await c.db.snapshot(group.id, true, true)) as Snapshot;
  assert.deepEqual(
    direction.positions.map((x) => x.id),
    s.positions.filter((x) => x.id !== p.id).map((x) => x.id),
  );
  assert.deepEqual(direction.progress, { plan: 5, packed: 0 });
  assert.equal(direction.cartons[0].items[0].qty, 10);
  const history = await readWorkHistory(
    c.db.store,
    new URL(`https://test/api/work-history?supply=${group.id}`),
  );
  assert.ok(history.items.some((work) => work.positionId === p.id && work.qty === 10));
  await assert.rejects(
    c.cmd("allocation.add", { positionId: p.id, cartonId: carton, qty: 1 }),
    /готовность/,
  );
});
test("an explicitly retired source position leaves the plan while retaining packed work and carton contents", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  const original = await c.state();
  const group = original.supplies.find(s => s.store === "1")!;
  await c.cmd("employee.create", { name: "Проверка" });
  const active = await c.state(group.id);
  const p = active.positions[0];
  const carton = String((await c.cmd("carton.create", { supplyId: group.id })).cartonId);
  const work = { positionId: p.id, employeeId: active.employees[0].id, operation: "packing", qty: 1, cartonId: carton };
  await c.cmd("work.save", work);
  const next = feed([source()], Date.now() + 10);
  c.setFeed({ ...next, retiredPositionIds: [p.externalId] });
  const synced = await c.sync();
  assert.equal(synced.status, "synced");
  const current = await c.state(group.id);
  assert.equal(current.positions.some(row => row.id === p.id), false);
  assert.equal(current.progress.plan, active.progress.plan - p.plan);
  assert.equal(current.progress.packed, 0);
  assert.equal(current.cartons.find(item => item.id === carton)?.items[0].qty, 1);
  assert.ok(current.works.some(row => row.positionId === p.id && row.qty === 1));
  await assert.rejects(c.cmd("work.save", work), /готовность/);

  c.setFeed(feed([source()], Date.now() + 20));
  await c.sync();
  assert.ok(!(await c.state(group.id)).positions.some(row => row.id === p.id));
});

test('an untouched unknown store can be confirmed from RITM without changing position identity',async t=>{
 const c=await context([catalog('SKU-A','1'),catalog('SKU-A','2')]);t.after(()=>c.db.sqlite.close());
 const only=source();only.positions=[position('SKU-A')];c.setFeed(feed([only]));await c.sync();
 const before=await c.state();assert.equal(before.supplies[0].store,'Не подтверждён');
 only.positions[0].store='2';only.positions[0].storeStatus='matched';c.setFeed(feed([only],Date.now()+50));
 const status=await c.sync();const after=await c.state();
 assert.equal(status.issues.length,0);assert.equal(after.supplies[0].store,'2');assert.equal(after.positions[0].id,before.positions[0].id);
 assert.equal(after.positions[0].sourceActive,true);assert.ok(after.positions[0].unitsPerBox);assert.equal(after.positions[0].packing,0);
});

test('a signed source capacity fills a previously missing box norm without adding work',async t=>{
 const c=await context([]);t.after(()=>c.db.sqlite.close());const only=source();only.positions=[position('SKU-A')];
 only.positions[0].store='2';only.positions[0].storeStatus='matched';c.setFeed(feed([only]));await c.sync();const before=await c.state();
 only.positions[0].unitsPerBox=108;c.setFeed(feed([only],Date.now()+100));await c.sync();const after=await c.state();
 assert.equal(after.positions[0].id,before.positions[0].id);assert.equal(after.positions[0].unitsPerBox,108);assert.equal(after.positions[0].packing,0);
});

test("missing or conflicting store is visible with work enabled but no boxing norm; warning persists after repeat", async (t) => {
  const c = await context([catalog("SKU-A", "1"), catalog("SKU-A", "2")]);
  t.after(() => c.db.sqlite.close());
  const only = source();
  only.positions = [position("SKU-A")];
  c.setFeed(feed([only]));
  let status = await c.sync();
  assert.equal(status.status, "partial");
  let s = await c.state();
  assert.equal(s.supplies[0].store, "Не подтверждён");
  assert.equal(s.positions[0].ready, true);
  assert.equal(s.positions[0].unitsPerBox, null);
  await c.cmd("employee.create", { name: "Тест: Иван" });
  s = await c.state();
  await c.cmd("work.save", {
    positionId: s.positions[0].id,
    employeeId: s.employees[0].id,
    operation: "packing",
    qty: 1,
  });
  c.setFeed(feed([only], Date.now() + 30));
  status = await c.sync();
  assert.equal(status.status, "partial");
  assert.ok(status.issues.length);
});
test("stale/error source preserves the last snapshot and never retires unrelated JSON supplies", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  await c.cmd("supply.import", fixture as unknown as Record<string, unknown>);
  const before = await c.state();
  c.setFeed(feed([], Date.now() - 300001));
  const status = await c.sync();
  assert.equal(status.status, "waiting");
  assert.deepEqual((await c.state()).positions, before.positions);
  assert.equal(
    c.db.sqlite
      .prepare("select count(*) n from av2_supplies where source_active=1")
      .get()!.n,
    3,
  );
  c.setFeed(feed([], Date.now() + 10));
  await c.sync();
  assert.equal(
    c.db.sqlite
      .prepare(
        "select count(*) n from av2_supplies where origin_shipment_id is not null and source_active=1",
      )
      .get()!.n,
    0,
  );
  assert.equal(
    c.db.sqlite
      .prepare(
        "select source_active active from av2_supplies where external_id=?",
      )
      .get(fixture.externalId)!.active,
    1,
  );
});
test("a large group is rejected atomically without silently clipping or importing another store first", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const big = source();
  big.positions = [
    position("SKU-B"),
    ...Array.from({ length: 501 }, (_, i) => ({
      ...position("SKU-A"),
      positionId: `${id}|uid:TEST-${i}|SKU-A`,
    })),
  ];
  c.setFeed(feed([big]));
  const status = await c.sync();
  assert.equal(status.status, "partial");
  assert.match(status.issues[0].message, /500/);
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_supplies").get()!.n,
    0,
  );
});
test("the RITM service receipt lists only active position IDs after a removal", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const original = source();
  await c.sync();
  const retained = original.positions.slice(1);
  const revision = Date.now() + 10;
  c.setFeed(feed([{ ...original, positions: retained }], revision));
  await c.sync();
  const request = () => new Request("https://assembly.test/api/ritm/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedShipmentIds: [id], includePositionIds: true }),
  });
  const receipt = await (await ritmApi(request(), c.db.store, c.db, "ritm-service", {})).json();
  assert.equal(receipt.positionReceipts.length, 1);
  assert.equal(receipt.positionReceipts[0].shipmentId, id);
  assert.equal(receipt.positionReceipts[0].sourceRevision, revision);
  assert.deepEqual(receipt.positionReceipts[0].positionIds.sort(), retained.map(p => p.positionId).sort());
  const owner = await (await ritmApi(request(), c.db.store, c.db, "owner", {})).json();
  assert.equal(owner.positionReceipts, undefined);
});

test("the signed work report reads current D1 facts, keeps saved coefficients and respects Moscow days", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  await c.cmd("employee.create", { name: "Сборщик" });
  const state = await c.state();
  const group = state.supplies.find(row => row.store === "1")!;
  const supply = await c.state(group.id);
  const { id: positionId, externalId } = supply.positions[0];
  const employeeId = supply.employees[0].id;
  for (const [qty, created] of [[12, "2026-11-20T21:00:00.000Z"], [7, "2026-11-21T01:30:00.000Z"], [3, "2026-11-21T21:00:00.000Z"]] as const) {
    await c.cmd("work.save", { positionId, employeeId, operation: "packing", qty });
    c.db.sqlite.prepare("update av2_work set created_at=?, norm='200', coefficient=? where position_id=? and qty=?")
      .run(created, String(qty / 200), positionId, qty);
  }
  const canceled = c.db.sqlite.prepare("select id from av2_work where position_id=? and qty=7").get(positionId)!;
  c.db.sqlite.prepare("insert into av2_corrections(id,work_id,reason,actor,created_at) values(?,?,?,?,?)")
    .run("report-cancellation", String(canceled.id), "Исправление", "fixture", "2026-11-21T15:00:00Z");
  const request = new Request("https://assembly.test/api/ritm/work-report?from=2026-11-21&to=2026-11-21");
  assert.equal((await ritmApi(request, c.db.store, c.db, "owner", {})).status, 403);
  const result = await (await ritmApi(request, c.db.store, c.db, "ritm-service", {})).json();
  assert.equal(result.ok, true);
  assert.deepEqual(result.events.map((event: Record<string, unknown>) => [event.qty,event.coefficient,event.positionId,event.supplyId]), [[12,"0.06",externalId,id]]);
  assert.equal(result.next, null);
});

test("the production catalog returns updated product details via the existing service identity", async t => {
  const original = catalog("SKU-A", "1");
  const c = await context([original]);
  t.after(() => c.db.sqlite.close());
  const call = (actor: string, includeProductDetails: boolean) => ritmApi(
    new Request("https://assembly.test/api/ritm/production-catalog", {
      method: "POST",
      body: JSON.stringify({ market: "OZON", articles: ["SKU-A"], includeProductDetails }),
    }), c.db.store, c.db, actor, {},
  );
  assert.equal((await call("owner", true)).status, 403);
  const before = await (await call("ritm-service", true)).json();
  assert.equal(before.productDetailsVersion, 1);
  assert.equal(before.entries[0].unitsPerBox, 100);
  const edited = { ...original, name: "Исправленная карточка", machine: "XEROX", unitsPerBox: 50 };
  c.db.sqlite.prepare("insert into av2_catalog_products values(?,?,?,?,?,?,?,?,?,?,?)")
    .run(edited.id, edited.market, edited.store, edited.sku, edited.sku, edited.machine, 0,
      JSON.stringify(edited), 1, "test", new Date().toISOString());
  const updated = await (await call("ritm-service", true)).json();
  assert.equal(updated.entries.length, 1);
  assert.equal(updated.entries[0].name, edited.name);
  assert.equal(updated.entries[0].machine, "XEROX");
  assert.equal(updated.entries[0].unitsPerBox, 50);
  assert.equal((await (await call("ritm-service", false)).json()).entries[0].name, undefined);
});

test("the production catalog reports audited geometry edits only for the requested card and current values", async t => {
  const first = { ...catalog("SKU-A(OZ)", "1"), aliases: ["SKU-A(OZ)", "SKU-A"], size: "100x20" };
  const second = { ...first, id: JSON.stringify(["OZON", "2", first.sku]), store: "2" };
  const wb = { ...catalog("SKU-A", "1"), id: JSON.stringify(["WB", "1", "SKU-A"]), market: "WB" as const, size: "100x40" };
  const c = await context([first, second, wb]);
  t.after(() => c.db.sqlite.close());

  const read = async (market: "OZON" | "WB", includeSizeEdits: boolean, includeProductDetails = true) => {
    const response = await ritmApi(new Request("https://assembly.test/api/ritm/production-catalog", {
      method: "POST",
      body: JSON.stringify({ market, articles: ["SKU-A", "SKU-A(OZ)"], includeProductDetails, includeSizeEdits }),
    }), c.db.store, c.db, "ritm-service", {});
    assert.equal(response.status, 200);
    return response.json();
  };
  const save = (product: CatalogEntry, revision: number) => c.cmd("catalog.save", {
    id: product.id, revision, importId: "TEST-CATALOG", product,
  });
  const before = await read("OZON", true);
  assert.equal(before.sizeEditsVersion, 1);
  assert(before.entries.every((entry: object) => !Object.hasOwn(entry, "sizeEditedAt")));
  assert(before.entries.every((entry: { editRevision: number }) => entry.editRevision === 0));

  const resized = { ...first, size: "100x30" };
  await save(resized, 0);
  const change = c.db.sqlite.prepare("select created_at from av2_quality_repairs where kind='catalog.edit' and entity_id=?")
    .get(`${first.id}:1`)?.created_at;
  assert.equal(typeof change, "string");
  await save({ ...resized, name: "Проверено" }, 1);
  await save({ ...wb, size: "100x50" }, 0);

  const ozon = await read("OZON", true);
  assert.deepEqual(ozon.entries.filter((row: { store: string }) => row.store === "1")
    .map((row: { size: string; sizeEditedAt?: string; editRevision: number }) => [row.size, row.sizeEditedAt, row.editRevision]),
  [["100x30", change, 2], ["100x30", change, 2]]);
  assert(ozon.entries.some((row: { store: string; size: string; sizeEditedAt?: string }) =>
    row.store === "2" && row.size === "100x20" && row.sizeEditedAt === undefined));
  const wildberries = await read("WB", true);
  assert.equal(wildberries.entries[0].size, "100x50");
  assert.equal(typeof wildberries.entries[0].sizeEditedAt, "string");
  for (const result of [await read("OZON", false), await read("OZON", true, false)]) {
    assert.equal(result.sizeEditsVersion, undefined);
    assert(result.entries.every((entry: object) => !Object.hasOwn(entry, "sizeEditedAt")));
    assert(result.entries.every((entry: object) => !Object.hasOwn(entry, "editRevision")));
  }

  await save({ ...resized, sheetsPerUnit: "5" }, 2);
  const sheetsChange = c.db.sqlite.prepare("select created_at from av2_quality_repairs where kind='catalog.edit' and entity_id=?")
    .get(`${first.id}:3`)?.created_at;
  const updatedSheets = (await read("OZON", true)).entries.filter((row: { store: string }) => row.store === "1");
  assert.equal(typeof sheetsChange, "string");
  assert(updatedSheets.every((row: { sheetsPerUnit: string; sizeEditedAt?: string; editRevision: number }) =>
    row.sheetsPerUnit === "5" && row.sizeEditedAt === sheetsChange && row.editRevision === 3));
  c.db.sqlite.prepare("update av2_catalog_products set data=json_set(data,'$.sheetsPerUnit',?) where entry_id=?")
    .run(resized.sheetsPerUnit, resized.id);
  const withoutMatchingAudit = await read("OZON", true);
  assert(withoutMatchingAudit.entries.every((entry: object) => !Object.hasOwn(entry, "sizeEditedAt")));
});

test("catalog saves signal Printing after commit only when the physical size or sheet count changes", async t => {
  const original = { ...catalog("SKU-A(OZ)", "1"), size: "22x16", printExtension: "CBI" };
  const c = await context([original]);
  t.after(() => c.db.sqlite.close());
  const changes: PrintingCatalogChange[] = [];
  const db = createDatabase(c.db.store, async change => {
    if (!change) return;
    const saved = c.db.sqlite.prepare("select revision,data from av2_catalog_products where entry_id=?").get(original.id);
    assert.equal(saved?.revision, change.editRevision);
    assert.equal(JSON.parse(String(saved?.data)).size, change.size);
    changes.push(change);
    if (change.editRevision === 3) throw new Error("Printing temporarily unavailable");
    return { status: "applied", report: { jobs: [], updated: 0, started: 0, blocked: 0 } };
  });
  const save = (product: CatalogEntry, revision: number, key = crypto.randomUUID()) =>
    db.command("catalog.save", { id: original.id, revision, importId: "TEST-CATALOG", product }, key, "owner");

  const formatted = { ...original, size: "22 × 16 см", sheetsPerUnit: "1,0" };
  assert.equal((await save(formatted, 0)).printingCatalogSync, undefined);
  await assert.rejects(save({ ...formatted, size: "22x30" }, 0), /изменена в другом окне/);
  assert.equal(changes.length, 0);

  const resized = { ...formatted, size: "22x30" };
  const key = crypto.randomUUID();
  const saved = await save(resized, 1, key);
  assert.equal(saved.printingCatalogSync, "applied");
  assert.deepEqual(saved.printingCatalogReport, { jobs: [], updated: 0, started: 0, blocked: 0 });
  assert.equal((await save(resized, 1, key)).revision, 2);
  assert.deepEqual(changes, [{
    market: "OZON", store: "1", article: "SKU-A(OZ)", size: "22x30", sheetsPerUnit: "1,0",
    machine: "2-GO", printExtension: "CBI", editRevision: 2,
  }]);

  const result = await save({ ...resized, sheetsPerUnit: "5" }, 2);
  assert.equal(result.printingCatalogSync, "pending");
  assert.equal(result.revision, 3);
  assert.equal(changes[1].sheetsPerUnit, "5");
});

test("Printing catalog signals retry transient failures and report incomplete geometry", async () => {
  const change: PrintingCatalogChange = {
    market: "WB", store: "1", article: "SKU-A", size: "", sheetsPerUnit: "1",
    machine: "2-GO", printExtension: "CBI", editRevision: 2,
  };
  let attempts = 0;
  const result = await syncPrintingCatalog({ fetch: async request => {
    assert.equal(request.url, "https://ritm-print-catalog.internal/sync");
    assert.equal(request.method, "POST");
    assert.deepEqual(await request.json(), change);
    attempts++;
    return attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ ok: true, status: "incomplete" });
  } }, change);
  assert.deepEqual(result, { status: "incomplete" });
  assert.equal(attempts, 2);
});

test("Printing catalog signals carry confirmed job results and reject malformed summaries", async () => {
  const change: PrintingCatalogChange = {
    market: "WB", store: "2", article: "SKU-A", size: "21 × 32", sheetsPerUnit: "2",
    machine: "2-GO", printExtension: "CBI", editRevision: 3,
  };
  const report = {
    jobs: [{
      kind: "supply", supplyId: "RITM_LOCAL_D1_ROLL_PRINTING:17", rowId: "17::source:3",
      title: "WB Коледино", department: "roll", outcome: "started", article: "SKU-A",
    }],
    updated: 0, started: 1, blocked: 0, complete: false,
  };
  const sync = (value: unknown) => syncPrintingCatalog({
    async fetch() { return Response.json({ok: true, status: "applied", report: value}); },
  }, change);
  assert.deepEqual(await sync(report), {status: "applied", report});
  assert.deepEqual(await sync({...report, started: 0}), {status: "applied"});
});

test("catalog reads use confirmed layout multiplicities by exact card and extension without writing them", async t => {
  const roll = { ...catalog("SKU-A", "1"), printExtension: "CBI", rollMultiplicity: "6", xeroxMultiplicity: "7" };
  const xerox = catalog("SKU-B", "2");
  const variant = { ...catalog("SKU-A(OZ)", "1"), printExtension: "CBI", rollMultiplicity: "8" };
  const c = await context([roll, xerox, variant]);
  t.after(() => c.db.sqlite.close());
  const requests: { article: string; extension: string }[][] = [];
  const layout: LayoutCatalogFetcher = { async fetch(request) {
    assert.equal(request.url, "https://ritm-layout.internal/catalog");
    assert.equal(request.method, "POST");
    const { rows } = await request.json() as { rows: (typeof requests)[number] };
    requests.push(rows);
    return Response.json({ ok: true, rows: [
      { article: "SKU-A", extension: "CBI", rollMultiple: 24, xeroxMultiple: -5 },
      { article: "SKU-A(OZ)", extension: "X", rollMultiple: 100 },
      { article: "SKU-B", extension: "", xeroxMultiple: 4 },
      { article: "SKU-LATE", extension: "X", xeroxMultiple: 18 },
      { article: "UNKNOWN", extension: "CBI", rollMultiple: 50 },
    ].filter(row => rows.some(key => key.article === row.article)) });
  } };
  const catalogRead = async (path: string, lookup = layout) => (await catalogApi(
    new Request(`https://assembly.test/api/catalog${path}`), c.db.store, c.db, "owner", undefined, undefined, lookup,
  )).json();
  const production = async (lookup = layout) => (await ritmApi(
    new Request("https://assembly.test/api/ritm/production-catalog", { method: "POST",
      body: JSON.stringify({ market: "OZON", articles: ["SKU-A", "SKU-A(OZ)", "SKU-B", "SKU-LATE", "UNKNOWN"] }) }),
    c.db.store, c.db, "ritm-service", { RITM_LOCAL_LAYOUT_CATALOG: lookup },
  )).json();
  const item = await catalogRead("/entry?sku=SKU-A&market=OZON&store=1");
  assert.deepEqual(requests[0], [{ article: "SKU-A", extension: "CBI" }]);
  assert.deepEqual([item.rollMultiplicity, item.xeroxMultiplicity, item.storedLayoutMultiplicities], ["24", "7", { rollMultiplicity: "6" }]);
  const list = await catalogRead("");
  assert.deepEqual(list.items.map((row: CatalogEntry) => [row.sku, row.rollMultiplicity, row.xeroxMultiplicity]),
    [["SKU-A", "24", "7"], ["SKU-A(OZ)", "8", ""], ["SKU-B", "", "4"]]);
  const before = await production();
  assert.deepEqual(new Map(before.entries.map((row: {article: string; rollMultiplicity: string; xeroxMultiplicity: string}) =>
    [row.article, [row.rollMultiplicity, row.xeroxMultiplicity]])),
    new Map([["SKU-A", ["24", "7"]], ["SKU-A(OZ)", ["8", ""]], ["SKU-B", ["", "4"]]]));

  const late = { ...catalog("SKU-LATE", "2"), printExtension: "X" };
  c.db.sqlite.prepare("insert into av2_catalog_products values(?,?,?,?,?,?,?,?,?,?,?)")
    .run(late.id, late.market, late.store, late.sku, late.sku, late.machine, 0,
      JSON.stringify(late), 1, "test", new Date().toISOString());
  const added = await production();
  assert.equal(added.entries.find((row: { article: string }) => row.article === "SKU-LATE")?.xeroxMultiplicity, "18");
  assert.equal((await catalogRead("/entry?sku=SKU-LATE&market=OZON&store=2")).xeroxMultiplicity, "18");
  const offline: LayoutCatalogFetcher = { async fetch() { throw new Error("disconnected"); } };
  assert.equal((await catalogRead("/entry?sku=SKU-A&market=OZON&store=1", offline)).rollMultiplicity, "6");
  assert.equal((await production(offline)).entries.find((row: { article: string }) => row.article === "SKU-A")?.rollMultiplicity, "6");
  assert.equal(c.db.sqlite.prepare("select json_extract(data, '$.rollMultiplicity') as value from av2_catalog_entries where entry_id=?")
    .get(roll.id)?.value, "6");
  assert.equal(c.db.sqlite.prepare("select count(*) as count from av2_quality_repairs").get()?.count, 0);
});

test("connection API keeps owner/origin checks and never accepts a client-provided source URL", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const unauth = await ritmApi(
    new Request("https://assembly.test/api/ritm/status"),
    c.db.store,
    c.db,
    "",
    env,
  );
  assert.equal(unauth.status, 401);
  const cross = await ritmApi(
    new Request("https://assembly.test/api/ritm/sync", {
      method: "POST",
      headers: {
        Origin: "https://evil.test",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    c.db.store,
    c.db,
    "owner",
    env,
  );
  assert.equal(cross.status, 403);
  const status = await syncRitm(
    c.db.store,
    c.db,
    {
      ...env,
      RITM_ASSEMBLY_V2_FEED_URL: "https://evil.test/api/assembly-v2/feed",
    },
    {
      fetcher: async () => {
        throw new Error("Must never fetch");
      },
    },
  );
  assert.equal(status.configured, false);
});

test("a source redirect never forwards the service signature or replaces existing supplies", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.sync();
  const before = await c.state();
  let requests = 0;
  const result = await syncRitm(c.db.store, c.db, env, {
    force: true,
    fetcher: async (url, init) => {
      requests++;
      assert.equal(String(url), env.RITM_ASSEMBLY_V2_FEED_URL);
      assert.equal(init?.redirect, "manual");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://untrusted.test/feed" },
      });
    },
  });
  assert.equal(requests, 1);
  assert.equal(result.status, "waiting");
  assert.match(result.message, /перенаправил/);
  assert.deepEqual(await c.state(), before);
});

test("замок поставки виден в новой версии и не снимается при попытке записи", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const locked = source();
  locked.locked = true;
  c.setFeed(feed([locked]));
  await c.sync();
  const s = await c.state();
  const group = s.supplies.find((x) => x.store === "1")!;
  assert.equal(group.sourceLocked, true);
  const state = await c.state(group.id);
  assert.equal(state.positions[0].ready, false);
  await assert.rejects(
    c.cmd("work.save", {
      positionId: state.positions[0].id,
      employeeId: "any",
      operation: "packing",
      qty: 1,
    }),
    /закрыта для сборки в РИТМ/,
  );
  assert.equal((await c.state(group.id)).works.length, 0);
});

test("layout extension moves update only matching primary WB/Ozon cards, once", async t => {
  const article="KS0023.A7869";
  const oz={...catalog(article+"(OZ)","1"),printExtension:"X",labelSha:"b".repeat(64)};
  const wb={...catalog(article,"1"),id:JSON.stringify(["WB","1",article]),market:"WB" as const,printExtension:"X"};
  const third={...catalog(article,"2"),printExtension:"CBI"};
  const c=await context([oz,wb,third]);
  t.after(()=>c.db.sqlite.close());
  const call=(actor:string,to="XP")=>ritmApi(new Request("https://assembly.test/api/ritm/production-extensions",{
    method:"POST",body:JSON.stringify({layoutEdit:{id:"move1",article,from:"X",to}})
  }),c.db.store,c.db,actor,{});
  assert.equal((await call("owner")).status,403);
  assert.equal((await call("ritm-service","??")).status,400);
  for(let i=0;i<2;i++)assert.deepEqual(await (await call("ritm-service")).json(),{ok:true,matched:3,updated:2});
  assert.equal((await call("ritm-service","CP")).status,409);
  const saved=c.db.sqlite.prepare("select data from av2_catalog_products").all().map(row=>JSON.parse(String(row.data)));
  assert.equal(saved.length,2);
  for(const entry of saved){
    const original=entry.market==="WB"?wb:oz;
    assert.deepEqual(entry,{...original,printExtension:"XP",editRevision:1,updatedAt:entry.updatedAt});
  }
});
