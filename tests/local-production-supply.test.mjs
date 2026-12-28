import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { cloudApi } from "../worker/cloud/runtime.js";
import { eventSignature } from "../worker/cloud/assemblyV2Events.js";
import { assemblyV2Feed } from "../worker/cloud/assemblyV2Feed.js";
import { feedSignature } from "../worker/cloud/ritmSupplyReadAuth.js";
import { localProductionSource } from "../worker/cloud/localProduction.js";
import { initializeLocalLayouts, layoutPrintingStatuses } from "../worker/cloud/localLayoutWorkflow.js";
import { readLayoutEvents } from "../worker/cloud/layout-workflow.js";
import { CloudStore } from "../worker/cloud/store.js";
import { validateApi } from "../agent/adapters.js";
import { localPrintingStateService } from "../scripts/local-printing-state-service.mjs";
import { readPositionTargets, readPrintingStateSnapshot, readSupplyLaunchDelivery, stageFeed } from "../deploy/zzz-staff-stage/runtime/staff-runtime.mjs";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";
import { LocalD1 } from "./helpers/d1-sqlite.mjs";

const owner = "fixture-office-owner";
const origin = "https://zzz.test:8571";
const assembly = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const assemblySecret = "db".repeat(32);
const feedSecret = "de".repeat(32);
const catalogPath = "/api/ritm/production-catalog";
const importAt = Date.now();
const base = {
  action: "create", explicitWriteApproval: true, operationId: randomUUID(), lockAfterCreate: true,
  name: "OZON Казань · локальный тест", lines: [
    { article: "TEST01.A0001", quantity: 12 },
    { article: "TEST02.A0002", quantity: 20 },
  ],
  planning: { readyAt: null, packingAt: null, shipAt: null },
  priority: "normal",
};

function setup(t, { expectedCatalogArticles } = {}) {
  const db = new LocalD1();
  t.after(() => db.close());
  db.db.exec(cloudSchemaStatements().join(";\n"));
  const env = {
    ...bindings, DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_OWNER_USER_IDS: owner,
    RITM_ASSEMBLY_V2_TARGET_URL: assembly, RITM_ASSEMBLY_V2_FEED_SECRET: assemblySecret,
    RITM_ZZZ_SUPPLY_SECRET: feedSecret,
  };
  const catalog = [
    { article: "TEST01.A0001", store: "1", machine: "2-GO", printExtension: "CBI", rollMultiplicity: "10",
      name: "Учебный рулон", size: "22x16", sheetsPerUnit: "2" },
    { article: "TEST02.A0002", store: "1", machine: "УФ планшет", printExtension: "U3",
      name: "Учебный бокс", size: "40x12", sheetsPerUnit: "1" },
  ];
  const wbCatalog = [];
  const outbound = [];
  async function fetcher(url, init) {
    assert.equal(url, assembly + catalogPath);
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.ok(["OZON", "WB"].includes(body.market));
    const articles = expectedCatalogArticles?.[body.market] ?? base.lines.map(line => line.article)
      .filter(article => body.market === "OZON" || !catalog.some(entry => entry.article === article));
    assert.deepEqual(body, { market: body.market, articles, includePhotos: true, includeProductDetails: true });
    const at = init.headers["x-assembly-v2-at"], nonce = init.headers["x-assembly-v2-nonce"];
    assert.match(at, /^\d{13}$/);
    assert.match(nonce, /^[a-f0-9-]{36}$/i);
    const bodyHash = createHash("sha256").update(init.body).digest("hex");
    assert.equal(init.headers["x-assembly-v2-signature"],
      createHmac("sha256", assemblySecret).update(JSON.stringify([1, "POST", catalogPath, at, nonce, bodyHash])).digest("hex"));
    outbound.push({ url, body });
    return Response.json({ ok: true, productDetailsVersion: 1, entries: body.market === "WB" ? wbCatalog : catalog });
  }
  const api = (request, envOverrides) => cloudApi(request, { ...env, ...envOverrides }, undefined, { fetcher });
  const ownerRequest = (path, input, acting = true) => new Request(origin + path, {
    method: input ? "POST" : "GET",
    headers: { ...(acting ? { "oai-authenticated-user-id": owner } : {}),
      ...(input ? { origin, "content-type": "application/json" } : {}),
    },
    ...(input ? { body: JSON.stringify(input) } : {}),
  });
  const open = (path, input) => api(ownerRequest(path, input));
  const signed = (path, secret = feedSecret, overrides) => {
    const at = String(Date.now()), nonce = randomUUID();
    return api(new Request(origin + path, { headers: {
      "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
      "x-assembly-v2-signature": feedSignature(secret, { path, at, nonce }),
    } }), overrides);
  };
  return { db, api, ownerRequest, open, signed, outbound, catalog, wbCatalog };
}

async function body(response, status = 200) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
}

const launchRequest = plan => ({
  action: "startPlan", explicitWriteApproval: true, operationId: plan.id, planRevision: plan.revision,
});
async function saveAndStart(open, input) {
  const { plan } = await body(await open("/api/roll-supplies", input));
  return body(await open("/api/roll-supplies", launchRequest(plan)));
}

test("Ozon plans publish base articles and use the exact approved layout for missing multiples", async t => {
  const [exact, wrongExtension] = base.lines.map(line => line.article);
  const legacy = "TEST03.A0003";
  const xerox = "TEST04.A0004";
  const requested = [
    { article: exact, quantity: 12 },
    { article: wrongExtension, quantity: 20 },
    { article: legacy, quantity: 30 },
    { article: xerox, quantity: 13 },
  ];
  const planned = [
    { article: exact, quantity: 20 },
    requested[1],
    requested[2],
    { article: xerox, quantity: 12 },
  ];
  const { db, api, ownerRequest, signed, catalog, outbound } = setup(t, {
    expectedCatalogArticles: { OZON: requested.map(line => line.article) },
  });
  catalog[0].rollMultiplicity = "";
  catalog[1].printExtension = "CP";
  catalog.push(
    { ...catalog[0], article: legacy, name: "Изделие с прежним макетом", rollMultiplicity: "10" },
    { ...catalog[1], article: xerox, machine: "XEROX", printExtension: "X", sheetsPerUnit: "2", xeroxMultiplicity: "" },
  );
  const layout = { DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await initializeLocalLayouts(layout, {
    capturedAt: "2026-12-04T06:24:00Z",
    rows: [
      { article: exact, extension: "CBI", rollMultiple: 10 },
      { article: wrongExtension, extension: "CBI" },
      { article: legacy, rollMultiple: 10 },
      { article: xerox, extension: "X", xeroxMultiple: 8 },
    ],
  });
  db.db.prepare(`INSERT INTO ritm_layout_deletions(article,extension,revision,command_id,deleted_at,deleted_by,snapshot)
    VALUES (?,'CBI',1,?,'2026-12-18T10:00:00Z','Сверка поставки','{"status":"designer"}')`).run(`${exact}(OZ)`, randomUUID());
  const open = (path, input) => api(ownerRequest(path, input), layout);
  const input = {
    ...base, operationId: randomUUID(), name: "OZON Уфа · макеты",
    lines: [
      { ...requested[0], article: `  ${exact}  (oZ)  ` },
      { ...requested[1], article: `${wrongExtension}(OZ)` },
      { ...requested[2], article: `${legacy} (oz)` },
      { ...requested[3], article: `${xerox}(OZ)` },
    ],
  };
  const route = "/api/roll-supplies";
  const { preview } = await body(await open(route + "/preview", input));
  assert.deepEqual(preview.lines.map(({ article, quantity }) => ({ article, quantity })), requested);
  assert.equal(preview.layoutCheck.readyCount, 3);
  assert.deepEqual(preview.layoutCheck.missing.map(({ article, extension }) => [article, extension]),
    [[wrongExtension, "CP"]]);
  const rollPreview = preview.lines.find(row => row.article === exact);
  const xeroxPreview = preview.lines.find(row => row.article === xerox);
  assert.equal(rollPreview.rollMultiplicity, 10);
  assert.equal(xeroxPreview.xeroxMultiplicity, 8);
  for (const [row, choices] of [[rollPreview, [["down", 10], ["up", 20]]], [xeroxPreview, [["down", 12], ["up", 16]]]]) {
    assert.deepEqual(row.rounding.choices.map(({ direction, quantity }) => [direction, quantity]), choices);
  }
  const write = { ...input, previewId: preview.id };
  assert.equal((await body(await open(route, write), 409)).error, "production_roll_rounding_required");
  const { plan } = await body(await open(route, {
    ...write, rollRounding: [{ article: `${exact} (oZ)`, direction: "up" }],
    xeroxRounding: [{ article: `${xerox}(OZ)`, direction: "down" }],
  }));
  const { plan: detail } = await body(await open(route + "/operations?planId=" + plan.id));
  assert.deepEqual(detail.input.lines, requested);
  assert.deepEqual(detail.input.rounding, { roll: [[exact, "up"]], xerox: [[xerox, "down"]] });
  assert.deepEqual(detail.lines.map(({ article, quantity }) => ({ article, quantity })), planned);
  assert.deepEqual((await body(await signed("/api/assembly-v2/feed", feedSecret, layout))).supplies, []);
  const { operation } = await body(await open(route, launchRequest(plan)));
  assert.equal(operation.status, "verified");
  assert.ok(outbound.length >= 2);
  assert.ok(outbound.every(entry => entry.body.market === "OZON"));

  const assemblyFeed = await body(await signed("/api/assembly-v2/feed", feedSecret, layout));
  const shipment = assemblyFeed.supplies.find(supply => supply.shipmentId === operation.shipmentId);
  assert.deepEqual(shipment.positions.map(({ sku, quantity }) => ({ article: sku, quantity }))
    .sort((a, b) => a.article.localeCompare(b.article)), planned);
  for (const [department, queue] of [
    ["roll", [[exact, 20, "CBI", false, 10], [legacy, 30, "CBI", false, 10]]],
    ["box", [[wrongExtension, 20, "CP", true, null], [xerox, 12, "X", false, 8]]],
  ]) {
    const prefix = "/api/printing-workspace-feed?department=" + department + "&since=" + importAt;
    const list = await body(await signed(prefix, feedSecret, layout));
    const { rows } = await body(await signed(prefix + `&supply=${list.supplies[0].id}&revision=${list.sourceRevision}`,
      feedSecret, layout));
    assert.deepEqual(rows.map(row => [row.article, row.plan, row.extension, row.layoutCheckPending === true, row.multiplicity]), queue);
  }
  const { rows: tasks } = await layoutPrintingStatuses(layout, new CloudStore(db));
  assert.deepEqual(tasks.filter(row => row.status === "designer").map(({ article, extension }) => [article, extension]),
    [[wrongExtension, "CP"]]);
  const [event, ...extra] = await readLayoutEvents(layout);
  assert.deepEqual(extra, []);
  assert.equal(event.source.id, operation.shipmentId);
  assert.deepEqual(event.articles, [{ article: wrongExtension, extension: "CP" }]);
});

test("an Ozon plan rejects duplicate base and suffixed articles before querying the catalog", async t => {
  const { open, outbound } = setup(t);
  const [line] = base.lines;
  const rejected = await body(await open("/api/roll-supplies/preview", {
    ...base, operationId: randomUUID(),
    lines: [line, { article: `${line.article.toLowerCase()} (oZ)`, quantity: 7 }],
  }), 400);
  assert.equal(rejected.error, "duplicate_supply_article");
  assert.deepEqual(outbound, []);
});

test("a WB plan leaves a terminal Ozon-like suffix in the exact article", async t => {
  const article = base.lines[0].article + "(OZ)";
  const { open, catalog, wbCatalog, signed } = setup(t, { expectedCatalogArticles: { WB: [article] } });
  wbCatalog.push({ ...catalog[0], article, rollMultiplicity: "1" });
  const input = {
    ...base, operationId: randomUUID(), name: "WB Уфа · точный артикул", lines: [{ article, quantity: 12 }],
  };
  const { preview } = await body(await open("/api/roll-supplies/preview", input));
  assert.equal(preview.lines[0].article, article);
  assert.equal(preview.acceptedRows, 1);
  const { operation } = await saveAndStart(open, { ...input, previewId: preview.id });
  assert.equal(operation.status, "verified");
  const { supplies } = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(supplies[0].positions.map(({ sku, quantity }) => [sku, quantity]), [[article, 12]]);
});

test("a manager can cancel only a still-skipped position without changing the saved production plan", async t => {
  const { db, api, open, ownerRequest, outbound, catalog } = setup(t);
  catalog[0].rollMultiplicity = "1";
  catalog[1].machine = "";
  const store = new CloudStore(db);
  const input = { ...base, operationId: randomUUID(), name: "OZON Казань · отмена пропуска" };
  const { preview } = await body(await open("/api/roll-supplies/preview", input));
  const { operation: created } = await saveAndStart(open, { ...input, previewId: preview.id });
  const accepted = input.lines[0], skipped = input.lines[1];
  assert.equal(created.rows, 1);
  assert.deepEqual(created.skippedLines.map(({ article, quantity }) => ({ article, quantity })), [skipped]);
  assert.equal(created.canCancelSkipped, true);

  const before = await localProductionSource(store);
  const calls = outbound.length;
  const deliveries = db.db.prepare("select count(*) as count from assembly_v2_supply_deliveries").get().count;
  const cancel = { action: "cancelSkipped", operationId: created.id, lines: [skipped], explicitWriteApproval: true };
  await body(await api(ownerRequest("/api/roll-supplies", cancel, false)), 401);
  assert.equal((await body(await open("/api/roll-supplies", { ...cancel, lines: [skipped, accepted] }), 409)).error,
    "production_skipped_changed");
  assert.equal((await body(await open("/api/roll-supplies", {
    ...cancel, lines: [{ ...skipped, quantity: skipped.quantity + 1 }],
  }), 409)).error, "production_skipped_changed");
  const status = async () => (await body(await open("/api/roll-supplies/status"))).production.operations
    .find(operation => operation.id === created.id);
  assert.equal((await status()).skippedLines.length, 1);

  const { operation } = await body(await open("/api/roll-supplies", cancel));
  assert.equal(operation.rows, 1);
  assert.deepEqual(operation.skippedLines, []);
  assert.equal(operation.canCancelSkipped, undefined);
  assert.deepEqual((await body(await open("/api/roll-supplies", cancel))).operation, operation);
  assert.deepEqual(await status(), operation);

  const after = await localProductionSource(store);
  assert.deepEqual(after.snapshot.value.supplies, before.snapshot.value.supplies);
  assert.deepEqual(after.snapshot.value.sheets, before.snapshot.value.sheets);
  assert.equal(after.savedRevision, before.savedRevision);
  assert.equal(db.db.prepare("select count(*) as count from assembly_v2_supply_deliveries").get().count, deliveries);
  assert.equal(outbound.length, calls);
});

test("a skipped line rounded down to zero can be cancelled by its saved quantity", async t => {
  const { open, catalog } = setup(t);
  catalog[0].rollMultiplicity = "18";
  const input = { ...base, operationId: randomUUID(), name: "OZON Казань · округление до нуля" };
  const { preview } = await body(await open("/api/roll-supplies/preview", input));
  const article = input.lines[0].article;
  const { operation: created } = await saveAndStart(open, {
    ...input, previewId: preview.id, rollRounding: [{ article, direction: "down" }],
  });
  assert.equal(created.rows, 1);
  assert.deepEqual(created.skippedLines.map(({ article, quantity }) => ({ article, quantity })), [{ article, quantity: 0 }]);

  const cancel = { action: "cancelSkipped", operationId: created.id, lines: [{ article, quantity: 0 }], explicitWriteApproval: true };
  assert.equal((await body(await open("/api/roll-supplies", { ...cancel, lines: [{ article, quantity: -1 }] }), 400)).error,
    "production_skipped_invalid");
  const { operation } = await body(await open("/api/roll-supplies", cancel));
  assert.equal(operation.rows, 1);
  assert.deepEqual(operation.skippedLines, []);
  assert.deepEqual((await body(await open("/api/roll-supplies", cancel))).operation, operation);
});

test("the normal supply and stock forms save unconfirmed layouts with the exact source and original plan", async t => {
  const { db, api, ownerRequest, signed, catalog } = setup(t);
  const layout = { DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  catalog[0].rollMultiplicity = "";
  await initializeLocalLayouts(layout, {
    capturedAt: "2026-12-04T06:24:00Z", rows: [{ article: catalog[1].article }],
  });
  const open = (path, input) => api(ownerRequest(path, input), layout);
  const { preview } = await body(await open("/api/roll-supplies/preview", base));
  assert.equal(preview.acceptedRows, 2);
  assert.deepEqual(preview.layoutCheck.missing.map(row => row.article), [catalog[0].article]);
  const created = await saveAndStart(open, { ...base, previewId: preview.id });
  assert.equal(created.operation.status, "verified");
  assert.equal(created.layoutRequestPending, undefined);
  const input = { destination: "warehouse", lines: base.lines };
  const stock = await body(await open("/api/stocks/preview", input));
  assert.equal(stock.preview.changes[0].layoutMultiplicityPending, true);
  const stockId = randomUUID();
  const savedStock = await body(await open("/api/stocks", {
    operationId: stockId, expectedFingerprint: stock.preview.fingerprint, input,
  }));
  assert.equal(savedStock.operation.status, "verified");
  const { rows } = await layoutPrintingStatuses(layout, new CloudStore(db));
  const task = rows.find(row => row.article === catalog[0].article);
  assert.equal(task.status, "designer");
  assert.deepEqual(task.sources.map(source => source.kind).sort(), ["stock", "supply"]);
  const stockPrintingId = `ritm-stock-${stockId}:1`;
  assert.ok(task.sources.find(source => source.kind === "stock").printingIds.includes(stockPrintingId));
  const supplyPrintingId = task.sources.find(source => source.kind === "supply").printingIds.find(id => id.includes("ROLL_PRINTING"));
  assert.ok(supplyPrintingId);
  for (const [prefix, id] of [
    ["/api/printing-workspace-feed?department=roll&since=" + importAt, supplyPrintingId],
    ["/api/printing-workspace-feed?department=roll&stock=1", stockPrintingId],
  ]) {
    const list = await body(await signed(prefix, feedSecret, layout));
    const detail = await body(await signed(prefix + `&supply=${id}&revision=${list.sourceRevision}`, feedSecret, layout));
    assert.deepEqual(detail.rows.map(row => [row.article, row.plan, row.layoutMultiplicityPending]),
      [[catalog[0].article, base.lines[0].quantity, true]]);
  }
  assert.equal((await readLayoutEvents(layout)).length, 1);
});

test("the session describes office production without changing its authentication mode", async t => {
  const { api, ownerRequest, open, outbound } = setup(t);
  const local = await body(await open("/api/runtime"));
  assert.equal(local.localProduction, true);
  assert.equal(local.mode, "cloud");
  assert.equal(local.role, "owner");
  const hosted = await body(await api(ownerRequest("/api/runtime"), { RITM_LOCAL_D1_PRODUCTION: "false" }));
  assert.equal(hosted.localProduction, undefined);
  assert.deepEqual(outbound, []);
});

test("supply and stock previews bind a manager's machine to a confirmed missing catalog card", async t => {
  const { db, api, ownerRequest, signed, catalog } = setup(t);
  const layout = { DB: db, RITM_LOCAL_D1_PRODUCTION: "true", RITM_LOCAL_LAYOUTS: "true" };
  await initializeLocalLayouts(layout, { capturedAt: "2026-12-04T06:24:00Z", rows: [{ article: catalog[0].article }] });
  catalog[0].rollMultiplicity = "2";
  const absent = catalog.pop();
  const manual = { article: absent.article, department: "box", machine: "XEROX", extension: "za" };
  const open = (path, input) => api(ownerRequest(path, input), layout);
  const previewSupply = input => open("/api/roll-supplies/preview", input);
  const saveSupply = input => open("/api/roll-supplies", input);
  const previewStock = input => open("/api/stocks/preview", input);
  const saveStock = (input, preview, operationId = randomUUID()) => open("/api/stocks", {
    operationId, input, expectedFingerprint: preview.fingerprint,
  });
  const input = { destination: "warehouse", lines: base.lines };

  const { preview: initialSupply } = await body(await previewSupply(base));
  assert.equal(initialSupply.lines[1].catalogMissing, true);
  assert.equal(initialSupply.lines[1].department, null);
  assert.equal((await body(await saveSupply({ ...base, previewId: initialSupply.id }), 409)).error, "missing_catalog_route_required");
  assert.equal((await body(await previewSupply({ ...base, manualRoutes: [{ ...manual, department: "roll" }] }), 400)).error,
    "missing_catalog_route_invalid");
  assert.equal((await body(await previewSupply({ ...base, manualRoutes: [{ ...manual, extension: "" }] }), 400)).error,
    "missing_catalog_route_invalid");
  assert.equal((await body(await previewSupply({ ...base, manualRoutes: [{ ...manual, article: catalog[0].article }] }), 409)).error,
    "production_routing_changed");

  const routedSupply = {
    ...base,
    lines: base.lines.map(line => line.article === absent.article ? { ...line, article: `${line.article}(OZ)` } : line),
    manualRoutes: [{ ...manual, article: ` ${manual.article} (oZ) ` }],
  };
  const { preview: finalSupply } = await body(await previewSupply(routedSupply));
  const routed = finalSupply.lines[1];
  assert.equal(routed.article, absent.article);
  assert.deepEqual([routed.machine, routed.department, routed.extension, routed.catalogMissing, routed.layoutCheckPending],
    ["XEROX", "box", "ZA", true, true]);
  assert.equal(routed.sheetsInProduct, null);
  assert.equal((await body(await saveSupply({ ...routedSupply, previewId: initialSupply.id }), 409)).error, "production_preview_required");

  const { preview: initialStock } = await body(await previewStock(input));
  assert.equal((await body(await saveStock(input, initialStock))).notSaved, true);
  const routedStock = { ...input, manualRoutes: [{ ...manual, department: "roll", machine: "2-GO" }] };
  const { preview: finalStock } = await body(await previewStock(routedStock));
  assert.equal(finalStock.changes[1].action, "insert");
  assert.equal((await body(await saveStock(routedStock, initialStock))).notSaved, true);

  catalog.push(absent);
  assert.equal((await body(await saveSupply({ ...routedSupply, previewId: finalSupply.id }), 409)).error, "production_routing_changed");
  assert.equal((await body(await saveStock(routedStock, finalStock))).notSaved, true);
  catalog.pop();

  const savedSupply = await saveAndStart(open, { ...routedSupply, previewId: finalSupply.id });
  const stockId = randomUUID();
  const savedStock = await body(await saveStock(routedStock, finalStock, stockId));
  assert.equal(savedSupply.operation.status, "verified");
  assert.equal(savedStock.operation.status, "verified");
  const { rows } = await layoutPrintingStatuses(layout, new CloudStore(db));
  const task = rows.find(row => row.article === absent.article);
  assert.deepEqual(task.sources.map(source => source.kind).sort(), ["stock", "supply"]);
  const boxSupply = task.sources.find(source => source.kind === "supply").printingIds.find(id => id.includes("BOX_PRINTING"));
  const stockSupply = `ritm-stock-${stockId}:1`;
  for (const [prefix, id, machine] of [
    [`/api/printing-workspace-feed?department=box&since=${importAt}`, boxSupply, "XEROX"],
    ["/api/printing-workspace-feed?department=roll&stock=1", stockSupply, "2-GO"],
  ]) {
    const list = await body(await signed(prefix, feedSecret, layout));
    const detail = await body(await signed(prefix + `&supply=${id}&revision=${list.sourceRevision}`, feedSecret, layout));
    const item = detail.rows.find(row => row.article === absent.article);
    assert.deepEqual([item.plan, item.machine, item.catalogMissing, item.layoutCheckPending],
      [base.lines[1].quantity, machine, true, true]);
    assert.equal(item.extension, "ZA");
    assert.equal(item.sheetsInProduct, null);
    assert.equal(item.multiplicity, null);
  }
});

test("the stock preview uses the exact WB card only when OZON has no card", async t => {
  const { catalog, wbCatalog, open, signed, outbound } = setup(t);
  catalog[0].rollMultiplicity = "6";
  const item = catalog.pop();
  wbCatalog.push({ ...item, name: "Изделие WB", store: "2" });
  const input = { destination: "urgent", lines: base.lines };
  const { preview } = await body(await open("/api/stocks/preview", input));
  assert.equal(preview.changes[0].catalogMarket, undefined);
  assert.equal(preview.changes[1].catalogMarket, "WB");
  assert.equal(preview.changes[1].catalogMissing, undefined);
  assert.equal(preview.changes[1].stockDetails.name, "Изделие WB");
  assert.deepEqual(outbound.map(call => call.body.market), ["OZON", "WB"]);
  const operationId = randomUUID();
  const saved = await body(await open("/api/stocks", { operationId, input, expectedFingerprint: preview.fingerprint }));
  assert.equal(saved.operation.status, "verified");
  const prefix = "/api/printing-workspace-feed?department=box&stock=1";
  const { sourceRevision } = await body(await signed(prefix));
  const { rows } = await body(await signed(`${prefix}&supply=ritm-stock-${operationId}:2&revision=${sourceRevision}`));
  assert.deepEqual(rows.map(row => [row.article, row.catalogMarket, row.store, row.size, row.plan]),
    [[item.article, "WB", "2", "40 × 12", base.lines[1].quantity]]);
});

test("local Arkady reports delivery availability without using the imported Bitrix queue", async t => {
  const { db, api, ownerRequest, open, outbound } = setup(t);
  const store = new CloudStore(db);
  const queued = { id: "hosted-event", status: "pending", department: "roll", message: "Historical notification" };
  await store.withScope(scope => {
    scope.meta("bitrixNotificationsEnabled", true);
    scope.putOperation("bitrix-notification", queued);
  });
  const settings = await body(await open("/api/bitrix-settings"));
  assert.equal(settings.mode, "local");
  assert.equal(settings.configured, false);
  assert.equal(settings.enabled, false);
  assert.equal(settings.pending, 0);
  await body(await api(ownerRequest("/api/bitrix-settings", undefined, false)), 401);
  await body(await open("/api/bitrix-settings", { enabled: true }), 409);
  await body(await open("/api/bitrix-setup/test", {}), 409);
  await body(await open("/api/arkady/local-tick", {}), 403);
  assert.equal(await store.readMeta("bitrixNotificationsEnabled"), true);
  assert.deepEqual((await store.scope()).operations.get("bitrix-notification:hosted-event").value, queued);
  assert.deepEqual(outbound, []);
});

test("the signed feeds clear stale layout checks for an existing U3 supply and stock row", async t => {
  const { db, open, signed, catalog } = setup(t);
  catalog[0].rollMultiplicity = "2";
  const store = new CloudStore(db);
  const { preview } = await body(await open("/api/roll-supplies/preview", base));
  const { operation: supply } = await saveAndStart(open, { ...base, previewId: preview.id });
  const input = { destination: "warehouse", lines: base.lines };
  const stock = await body(await open("/api/stocks/preview", input));
  const stockId = randomUUID();
  await body(await open("/api/stocks", { operationId: stockId, expectedFingerprint: stock.preview.fingerprint, input }));
  await store.withScope(scope => {
    const operation = scope.operations.get(`local-production-supply:${supply.id}`).value;
    operation.lines.find(row => row.extension === "U3").layoutCheckPending = true;
    scope.putOperation("local-production-supply", operation);
    const state = scope.meta("localStockState");
    const batch = state.lists.find(list => list.batchId === stockId && list.department === "box");
    batch.orders.find(row => row.extension === "U3").layoutCheckPending = true;
    scope.meta("localStockState", state);
  });
  for (const [prefix, find] of [
    [`/api/printing-workspace-feed?department=box&since=${importAt}`, group => group.shipmentId === supply.shipmentId],
    ["/api/printing-workspace-feed?department=box&stock=1", group => group.id === `ritm-stock-${stockId}:2`],
  ]) {
    const list = await body(await signed(prefix));
    const id = list.supplies.find(find).id;
    const detail = await body(await signed(prefix + `&supply=${id}&revision=${list.sourceRevision}`));
    const item = detail.rows.find(row => row.extension === "U3");
    assert.equal(item.layoutCheckPending, false);
    assert.equal(item.plan, base.lines[1].quantity);
    assert.deepEqual([item.taken, item.printed, item.cut], [0, 0, 0]);
  }
});

test("local stock requests keep their own plans and progress even when their articles are identical", async t => {
  const { db, api, ownerRequest, open, signed } = setup(t);
  let positions = [];
  const RITM_LOCAL_PRINTING_STATE = {
    async fetch(url) {
      if (url === "https://ritm-print-state.internal/snapshot") return new Response(null, { status: 404 });
      if (url === "https://ritm-print-state.internal/revision") return Response.json({ revision: `${positions.length}:0` });
      assert.equal(url, "https://ritm-print-state.internal/positions");
      return Response.json({ positions });
    },
  };
  const stockApi = (path, input) => api(ownerRequest(path, input), { RITM_LOCAL_PRINTING_STATE });
  const reportPath = "/api/printing?view=production-report";
  const stockFeed = (department, suffix = "") => signed("/api/printing-workspace-feed?stock=1&department=" + department + suffix);
  for (const department of ["roll", "box"]) {
    const list = await body(await stockFeed(department));
    assert.deepEqual(list.supplies.map(supply => [supply.destination, supply.count, supply.kind]), [
      ["warehouse", 0, "stock"], ["urgent", 0, "stock"],
    ]);
  }
  const input = { destination: "warehouse", lines: base.lines };
  await body(await api(ownerRequest("/api/stocks/preview", input, false)), 401);
  const { preview } = await body(await open("/api/stocks/preview", input));
  const create = {
    operationId: randomUUID(), expectedFingerprint: preview.fingerprint,
    input: { ...input, rounding: [{ article: base.lines[0].article, direction: "up" }] },
  };
  assert.equal((await body(await open("/api/stocks", { ...create, expectedFingerprint: "different" }))).notSaved, true);
  const first = await body(await open("/api/stocks", create));
  assert.equal(first.operation.status, "verified");
  assert.equal(first.operation.batchName, "Запасы склад · Заявка №1");
  assert.deepEqual(await body(await open("/api/stocks", create)), first);
  const readBatch = async (department, opId = create.operationId) => {
    const list = await body(await stockFeed(department));
    assert.equal(list.stockMode, "local");
    const supplyId = `ritm-stock-${opId}:${department === "roll" ? 1 : 2}`;
    assert.ok(list.supplies.some(supply => supply.id === supplyId));
    const query = "&supply=" + supplyId;
    await body(await stockFeed(department, query + "&revision=" + (list.sourceRevision - 1)), 409);
    const detail = await body(await stockFeed(department, query + "&revision=" + list.sourceRevision));
    assert.equal(detail.stockMode, "local");
    assert.equal(detail.createdAt, list.supplies.find(supply => supply.id === supplyId).createdAt);
    return { supplyId, ...detail };
  };
  const roll = await readBatch("roll");
  const box = await readBatch("box");
  assert.equal(roll.createdAt, first.operation.updatedAt);
  assert.equal(box.createdAt, first.operation.updatedAt);
  assert.deepEqual(roll.rows.map(row => [row.article, row.plan, row.rolls]), [[base.lines[0].article, 20, []]]);
  assert.deepEqual(box.rows.map(row => [row.article, row.plan, row.printed, row.cut]), [[base.lines[1].article, 20, 0, 0]]);
  positions = [roll, box].map(({ supplyId, rows: [row] }, index) => ({
    department: index ? "box" : "roll", supplyId, rawUid: row.rawUid, article: row.article, plan: 20,
    printed: 20, cut: index ? 20 : 19,
  }));
  const repeat = { ...create, operationId: randomUUID() };
  assert.equal((await body(await open("/api/stocks", repeat))).operation.batchName, "Запасы склад · Заявка №2");
  const nextRoll = await readBatch("roll", repeat.operationId);
  const nextBox = await readBatch("box", repeat.operationId);
  const beforeClose = await body(await stockApi(reportPath));
  assert.equal(beforeClose.productionRevision, (await body(await stockApi("/api/printing/revision"))).revision);
  for (const [plan, previous, next] of [[beforeClose.stockRoll, roll, nextRoll], [beforeClose.stockBox, box, nextBox]]) {
    assert.deepEqual(plan.orders.map(row => row.rawUid), [previous.rows[0].rawUid, next.rows[0].rawUid]);
  }
  await new CloudStore(db).withScope(scope => {
    const state = scope.meta("localStockState");
    for (const list of state.lists) if (list.batchId === first.operation.id) delete list.createdAt;
    scope.meta("localStockState", state);
  });
  assert.equal((await readBatch("box")).createdAt, first.operation.updatedAt);
  for (const [next, old] of [[nextRoll, roll], [nextBox, box]]) {
    assert.notEqual(next.rows[0].rawUid, old.rows[0].rawUid);
    assert.equal(next.rows[0].plan, 20);
    assert.equal(next.rows[0].printed, 0);
    assert.equal(next.rows[0].cut, 0);
  }
  const { ready, entries, active } = await body(await stockApi("/api/stocks/history"));
  assert.deepEqual(ready.map(row => row.department), ["box"]);
  assert.deepEqual(entries.filter(row => row.batchName === first.operation.batchName)
    .map(row => [row.department, row.print, row.cut]), [["box", "done", "done"], ["roll", "done", "partial"]]);
  assert.equal(active.filter(row => row.batchName === "Запасы склад · Заявка №2" && row.cut === "not_started").length, 2);
  positions[0].cut = 20;
  const completed = await body(await stockApi("/api/stocks/history"));
  assert.equal(completed.ready.length, 2);
  const items = completed.ready.map(({ id }) => ({ entryId: id, operationId: randomUUID() }));
  positions[0].cut = 19; // A changed position must not be closed with the previous UI's proof.
  const partialClose = await body(await stockApi("/api/stocks/close/batch", { items }));
  assert.deepEqual(partialClose.results.map(row => row.status), ["verified", "not_saved"]);
  positions[0].cut = 20;
  const { operation } = await body(await stockApi("/api/stocks/close", items[1]));
  assert.equal(operation.status, "verified");
  assert.deepEqual(await body(await stockApi("/api/stocks/close", items[1])), { ok: true, operation });
  for (const [department, { rows: [row] }] of [["roll", roll], ["box", box]]) {
    const detail = await readBatch(department);
    assert.deepEqual(detail.rows, []);
    assert.deepEqual(detail.archivedUids, [row.rawUid]);
    assert.equal(detail.createdAt, first.operation.updatedAt);
  }
  assert.deepEqual((await readBatch("roll", repeat.operationId)).rows, nextRoll.rows);
  assert.deepEqual((await readBatch("box", repeat.operationId)).rows, nextBox.rows);
  const afterClose = await body(await stockApi(reportPath));
  assert.notEqual(afterClose.productionRevision, beforeClose.productionRevision);
  assert.equal(afterClose.productionRevision, (await body(await stockApi("/api/printing/revision"))).revision);
  assert.deepEqual(afterClose.stockRoll.orders.map(row => row.rawUid), [nextRoll.rows[0].rawUid]);
  assert.deepEqual(afterClose.stockBox.orders.map(row => row.rawUid), [nextBox.rows[0].rawUid]);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-stock'").get().count, 2);
});

test("stock article priority survives preview, save, receipt retries and both Printing feeds", async t => {
  const { open, signed, db } = setup(t);
  const initial = { destination: "urgent", lines: base.lines };
  const input = {
    ...initial,
    lines: base.lines.map((line, index) => ({ ...line, urgent: index === 0 })),
  };
  const { preview: oldPreview } = await body(await open("/api/stocks/preview", initial));
  const { preview } = await body(await open("/api/stocks/preview", input));
  assert.notEqual(oldPreview.fingerprint, preview.fingerprint);
  assert.deepEqual(oldPreview.changes.map(row => Object.hasOwn(row, "urgent")), [false, false]);
  assert.deepEqual(preview.changes.map(row => [row.article, row.urgent]),
    [[base.lines[0].article, true], [base.lines[1].article, false]]);
  const operationId = randomUUID();
  const save = {
    operationId, expectedFingerprint: oldPreview.fingerprint,
    input: { ...input, rounding: [{ article: base.lines[0].article, direction: "up" }] },
  };
  assert.equal((await body(await open("/api/stocks", save))).notSaved, true);
  save.expectedFingerprint = preview.fingerprint;
  const receipt = await body(await open("/api/stocks", save));
  assert.equal(receipt.operation.status, "verified");
  assert.equal(receipt.operation.batchName, "Срочные 2 этаж · Заявка №1");
  assert.deepEqual(await body(await open("/api/stocks", save)), receipt);
  await body(await open("/api/stocks", { ...save, input: { ...save.input, lines: base.lines } }), 409);

  for (const [department, sheet, index] of [["roll", 1, 0], ["box", 2, 1]]) {
    const listPath = "/api/printing-workspace-feed?stock=1&department=" + department;
    const list = await body(await signed(listPath));
    const id = `ritm-stock-${operationId}:${sheet}`;
    assert.equal(list.supplies.find(group => group.id === id)?.destination, initial.destination);
    const detail = await body(await signed(listPath + `&supply=${id}&revision=${list.sourceRevision}`));
    assert.deepEqual(detail.rows.map(row => [row.article, row.urgent]), [[base.lines[index].article, index === 0]]);
  }
  const store = new CloudStore(db);
  const { lists } = await store.readMeta("localStockState");
  assert.deepEqual(lists.filter(list => list.batchId === operationId).map(list => list.orders[0].urgent).sort(),
    [false, true]);
  const history = await body(await open("/api/stocks/history"));
  const flags = new Map(history.active.map(row => [row.article, row.urgent]));
  assert.equal(flags.get(base.lines[0].article), true);
  assert.equal(flags.get(base.lines[1].article), false);
});

test("stock preview rejects invalid or conflicting urgency values before reading the catalog", async t => {
  const { open, outbound } = setup(t);
  const article = base.lines[0].article;
  const invalid = await body(await open("/api/stocks/preview", {
    destination: "warehouse", lines: [{ article, quantity: 5, urgent: "true" }],
  }), 400);
  assert.equal(invalid.error, "local_stock_priority_invalid");
  const conflicting = await body(await open("/api/stocks/preview", {
    destination: "warehouse", lines: [
      { article, quantity: 5, urgent: true }, { article: article.toLowerCase() + "(OZ)", quantity: 5, urgent: false },
    ],
  }), 400);
  assert.equal(conflicting.error, "local_stock_priority_conflict");
  assert.equal(outbound.length, 0);
});

test("local stock bootstrap accepts verified sources only and never replaces plans after the first local write", async t => {
  const { db, api, ownerRequest, signed } = setup(t);
  const H = { roll: "1vzLLRe7oi4IlvzIaWZd08dte7byCkqeXVAL4iSFqhOg", box: "1VWIy6t3cIJzTMHgtwkiZKUbzjHf1TBSDNV1TJSrUMaI" };
  const target = {
    roll: [{ gid: 119710351, name: "Запасы склад" }, { gid: 805775441, name: "Срочные 2 этаж" }],
    box: [{ gid: 122063726, name: "Запасы склад" }, { gid: 1669332875, name: "Срочные 2 этаж" }],
  };
  const archiveSource = department => {
    const [{ gid, name }] = target[department];
    const source = { spreadsheetId: H[department], sheetId: gid, sheetName: name, sourceId: department + "-printing" };
    return { status: "available", workspaceReady: true, sheets: target[department], orders: [
      { ...source, row: 17, rawUid: "legacy-active-" + department, article: base.lines[department === "roll" ? 0 : 1].article,
        quantity: 20, planningPrinted: 15, planningCut: 5, machine: "2-GO" },
      { ...source, rawUid: "legacy-archived-" + department, archived: true },
    ] };
  };
  const seed = { at: Date.now() - 5_000, value: { stockBox: archiveSource("box"), stockRoll: archiveSource("roll") } };
  const stockApi = (path, input, data = seed) => api(ownerRequest(path, input), { RITM_LOCAL_STOCK_SEED: JSON.stringify(data) });
  const list = "/api/printing-workspace-feed?stock=1&department=roll";
  const detail = list + "&supply=" + H.roll + ":" + target.roll[0].gid;
  const signedApi = (path, data = seed) => {
    const at = String(Date.now()), nonce = randomUUID();
    return api(new Request(origin + path, { headers: {
      "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
      "x-assembly-v2-signature": feedSignature(feedSecret, { path, at, nonce }),
    } }), { RITM_LOCAL_STOCK_SEED: JSON.stringify(data) });
  };
  const inactive = structuredClone(seed);
  inactive.value.stockRoll.workspaceReady = false;
  await body(await signedApi(list, inactive), 503);
  const accidental = structuredClone(seed);
  accidental.value.stockRoll.orders[0].rawUid = accidental.value.stockRoll.orders[1].rawUid;
  await body(await signedApi(list, accidental), 503);
  const listContents = await body(await signedApi(detail));
  assert.deepEqual(listContents.archivedUids, ["legacy-archived-roll"]);
  assert.deepEqual(listContents.rows.map(row => [row.rawUid, row.plan, row.printed, row.cut, row.rolls]),
    [["legacy-active-roll", 20, 15, 5, null]]);
  assert.equal(await new CloudStore(db).readMeta("localStockState"), null);
  const input = { destination: "warehouse", lines: base.lines };
  const { preview } = await body(await stockApi("/api/stocks/preview", input));
  assert.deepEqual(preview.changes.map(row => row.action), ["insert", "insert"]);
  const write = await body(await stockApi("/api/stocks", {
    operationId: randomUUID(), expectedFingerprint: preview.fingerprint,
    input: { ...input, rounding: [{ article: base.lines[0].article, direction: "up" }] },
  }));
  assert.equal(write.operation.status, "verified");
  const replacement = structuredClone(seed);
  replacement.value.stockRoll.orders[0].quantity = 3;
  const after = await body(await signedApi(detail, replacement));
  assert.deepEqual(after.rows.map(row => [row.rawUid, row.plan, row.printed, row.cut]), [["legacy-active-roll", 20, 15, 5]]);
  replacement.at = Date.now();
  replacement.addedStockUids = ["imported-later", "import-row-collision"];
  const oldOrder = replacement.value.stockRoll.orders[0];
  replacement.value.stockRoll.orders[0] = { ...oldOrder, rawUid: "import-row-collision", article: "NEW02.A0002" };
  replacement.value.stockRoll.orders.push({ ...oldOrder, row: 19,
    rawUid: "imported-later", article: "NEW01.A0003", quantity: 25, planningPhysicalUnits: false,
    planningPrinted: 0, planningCut: 0 });
  const added = await body(await signedApi(detail, replacement));
  assert.deepEqual(added.rows.map(row => [row.rawUid, row.plan, row.printed, row.cut, row.rolls]),
    [["legacy-active-roll", 20, 15, 5, null], ["imported-later", 25, 0, 0, []]]);
  assert.ok(added.sourceRevision > after.sourceRevision);
  const noSeed = await body(await signed(detail));
  assert.equal(noSeed.rows[0].plan, 20);
  const batch = await body(await signedApi(list + "&supply=ritm-stock-" + write.operation.id + ":1", replacement));
  assert.deepEqual(batch.rows.map(row => [row.article, row.plan, row.printed, row.cut]),
    [[base.lines[0].article, 20, 0, 0]]);
});

test("Main local archive exposes verified imported sheets and keeps local plans and journals", async t => {
  const { api, ownerRequest } = setup(t);
  const sheet = { sourceId: "box-printing", spreadsheetId: "confirmed-source-book-12345", sheetId: 607,
    name: "OZON Москва · подтверждённый срез", sourceName: "Бокс" };
  const imported = { sheets: [sheet], supplies: [{ ...sheet, sheetName: sheet.name, row: 5,
    rawUid: "checked-original-row", article: "TEST02.A0002", quantity: 18 }], events: [], cutEvents: [] };
  const { supplies } = await body(await api(ownerRequest("/api/printing"), {
    RITM_LOCAL_STOCK_SEED: JSON.stringify({ operationalUpdate: { archive: imported } }),
  }));
  assert.deepEqual(supplies.map(order => [order.rawUid, order.quantity]), [["checked-original-row", 18]]);
});

test("the current UI API plans a supply with its area, then launches both print feeds and Assembly exactly once", async t => {
  const { db, api, ownerRequest, open, signed, outbound } = setup(t);
  const previewPath = "/api/roll-supplies/preview";
  const writePath = "/api/roll-supplies";
  await body(await api(ownerRequest(previewPath, base, false)), 401);
  await body(await open(writePath, base), 409);
  assert.equal(outbound.length, 0, "invalid and unsigned requests cannot query the catalog");
  const initial = await body(await open("/api/printing"));
  assert.deepEqual(initial.supplies, []);
  const statusBeforeCreating = await body(await open("/api/roll-supplies/status"));
  assert.equal(statusBeforeCreating.ok, true);
  assert.equal(statusBeforeCreating.production.available, true);
  assert.equal(statusBeforeCreating.available, false);
  const { preview } = await body(await open(previewPath, base));
  assert.equal(preview.acceptedRows, 2);
  assert.deepEqual(preview.lines[0].rounding.choices.map(choice => [choice.direction, choice.quantity]), [
    ["down", 10], ["up", 20],
  ]);
  const input = { ...base, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }] };
  await body(await open(writePath, { ...base, previewId: preview.id }), 409);
  const { plan } = await body(await open(writePath, input));
  assert.equal(plan.rows, 2);
  assert.equal(plan.quantity, 40);
  assert.deepEqual(Object.entries(plan.area).map(([key, { area, missing }]) => [key, area.toFixed(3), missing]),
    [["total", "2.368", 0], ["roll", "1.408", 0], ["box", "0.960", 0]]);
  assert.deepEqual(await body(await open(writePath, input)), { ok: true, plan });
  const planPath = writePath + "/operations?planId=" + plan.id;
  assert.equal((await body(await open(planPath))).plan.lines.length, 2);
  await body(await api(ownerRequest(planPath, null, false)), 401);
  assert.deepEqual((await body(await open(writePath + "/status"))).production.plans, [plan]);
  assert.deepEqual((await body(await open("/api/printing"))).supplies, []);
  assert.deepEqual((await body(await signed("/api/assembly-v2/feed"))).supplies, []);
  for (const department of ["roll", "box"])
    assert.deepEqual((await body(await signed("/api/printing-workspace-feed?department=" + department))).supplies, []);
  assert.equal((await new CloudStore(db).readMeta("localProductionRevision")) ?? null, null);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='layout-intake'").get().count, 0);
  const launch = launchRequest(plan);
  await body(await open(writePath, { ...launch, planRevision: plan.revision + 1 }), 409);
  await body(await api(ownerRequest(writePath, launch, false)), 401);
  const response = await open(writePath, launch);
  assert.equal(response.headers.get("x-ritm-supply-started"), "1");
  const { operation } = await body(response);
  assert.equal(operation.status, "verified");
  assert.deepEqual(await body(await open(writePath, launch)), { ok: true, operation });
  await body(await open(writePath, input), 409);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-production-supply'").get().count, 1);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM assembly_v2_supply_deliveries").get().count, 0);
  const status = await body(await open("/api/roll-supplies/status"));
  assert.equal(status.production.available, true);
  assert.equal(status.production.operations.length, 1);
  assert.deepEqual(status.production.plans, []);
  const snapshot = validateApi(await body(await open("/api/printing?refresh=1")), "printing");
  assert.deepEqual(snapshot.supplies.map(row => [row.article, row.quantity, row.sourceId]), [
    ["TEST01.A0001", 20, "roll-printing"], ["TEST02.A0002", 20, "box-printing"],
  ]);
  const feed = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(feed.activeShipmentIds, [operation.shipmentId]);
  assert.equal(feed.supplies[0].locked, true);
  assert.equal(feed.supplies[0].createdAt, operation.updatedAt);
  assert.equal(feed.supplies[0].positions.length, 2);
  for (const order of snapshot.supplies) {
    const department = order.sourceId.split("-")[0];
    const endpoint = "/api/printing-workspace-feed?department=" + department;
    const queue = await body(await signed(endpoint + "&since=" + importAt));
    assert.equal(queue.supplies.length, 1);
    const [item] = queue.supplies;
    assert.equal(item.id, `${order.spreadsheetId}:${order.sheetId}`);
    assert.equal(item.sourceUrl, "");
    const { rows } = await body(await signed(endpoint + "&supply=" + item.id + "&revision=" + queue.sourceRevision));
    assert.deepEqual(rows.map(row => [row.id, row.article, row.plan, row.printed, row.cut, row.url]),
      [[`${order.uid}:${order.row}`, order.article, 20, 0, 0, ""]]);
    assert.ok(rows[0].areaPerPiece > 0);
  }
  assert.ok(outbound.length >= 2);
  assert.ok(outbound.every(entry => entry.url === assembly + catalogPath));
  for (const endpoint of ["/api/printing-workspace-write", "/api/assembly-v2/refresh", "/api/assembly-v2/stock-catalog-sync"]) {
    const blocked = await body(await open(endpoint, {}), 503);
    assert.equal(blocked.error, "local_production_route_unavailable");
  }
  const future = Date.now() + 600_000;
  const path = "/api/assembly-v2/feed", at = String(future), nonce = randomUUID();
  const later = new CloudStore(db, { now: () => future });
  const retried = await body(await assemblyV2Feed(new Request(origin + path, { headers: {
    "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
    "x-assembly-v2-signature": feedSignature(feedSecret, { path, at, nonce }),
  } }), { RITM_LOCAL_D1_PRODUCTION: "true", RITM_ZZZ_SUPPLY_SECRET: feedSecret }, later));
  assert.ok(future - retried.sourceRevision < 60_000);
  assert.equal(Date.parse(retried.sourceAt), retried.sourceRevision);
  assert.equal(retried.supplies[0].createdAt, operation.updatedAt);
});

test("catalog changes after preview and unsupported local actions never write a shipment", async t => {
  const { db, open, catalog } = setup(t);
  const next = { ...base, operationId: randomUUID() };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  catalog[0].rollMultiplicity = "4";
  const error = await body(await open("/api/roll-supplies", {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "down" }],
  }), 409);
  assert.equal(error.error, "production_routing_changed");
  await body(await open("/api/roll-supplies", { action: "append" }), 409);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-production-supply'").get().count, 0);
});

test("editing a plan refreshes its area and an obsolete plan cannot enter production", async t => {
  const { db, open, signed, catalog } = setup(t);
  const path = "/api/roll-supplies";
  const input = {
    ...base, operationId: randomUUID(), lines: base.lines.map(line => ({ ...line, quantity: 20 })),
  };
  catalog[1].size = "";
  const { preview } = await body(await open(path + "/preview", input));
  const { plan } = await body(await open(path, { ...input, previewId: preview.id }));
  assert.deepEqual(plan.area.box, { area: null, missing: 1 });
  catalog[1].size = "40×12";
  assert.equal((await body(await open(path, launchRequest(plan)), 409)).error, "local_supply_plan_changed");
  assert.equal((await body(await open(path + "/operations?planId=" + plan.id))).plan.revision, plan.revision);

  const edited = { ...input, lines: [{ ...input.lines[0], quantity: 30 }, input.lines[1]] };
  const { preview: next } = await body(await open(path + "/preview", edited));
  const change = { ...edited, previewId: next.id, expectedPlanRevision: plan.revision };
  const { plan: revised } = await body(await open(path, change));
  assert.equal(revised.id, plan.id);
  assert.equal(revised.revision, plan.revision + 1);
  assert.deepEqual(await body(await open(path, change)), { ok: true, plan: revised });
  assert.equal(revised.area.total.area.toFixed(3), "3.072");
  assert.equal(revised.area.total.missing, 0);
  await body(await open(path, { ...change, name: "OZON другой состав" }), 409);
  await body(await open(path, launchRequest(plan)), 409);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM cloud_operations WHERE kind='local-production-supply'").get().count, 0);
  assert.deepEqual((await body(await signed("/api/assembly-v2/feed"))).supplies, []);
  const { operation } = await body(await open(path, launchRequest(revised)));
  assert.equal(operation.id, revised.id);
  assert.deepEqual((await body(await open("/api/printing"))).supplies.map(row => row.quantity), [30, 20]);
});

test("launch delivery requires the print plans and confirmed Assembly quantities for this exact shipment", async t => {
  const { db, api, open, ownerRequest } = setup(t);
  const [assemblyDb, printDb] = [new LocalD1(), new LocalD1()];
  t.after(() => { assemblyDb.close(); printDb.close(); });
  assemblyDb.db.exec(`CREATE TABLE av2_supplies(id TEXT, origin_shipment_id TEXT, is_demo INTEGER, source_active INTEGER);
    CREATE TABLE av2_positions(supply_id TEXT, plan INTEGER, source_active INTEGER, external_id TEXT);`);
  printDb.db.exec(`CREATE TABLE printing_supplies(id TEXT, status TEXT, kind TEXT, retired INTEGER);
    CREATE TABLE printing_positions(supply_id TEXT, plan INTEGER, stock_archived INTEGER);`);
  const input = { ...base, operationId: randomUUID(), lines: base.lines.map(line => ({ ...line, quantity: 20 })) };
  const { preview } = await body(await open("/api/roll-supplies/preview", input));
  const { operation } = await saveAndStart(open, { ...input, previewId: preview.id });
  const snapshot = await localProductionSource(new CloudStore(db));
  const printOrders = snapshot.snapshot.value.supplies;
  const readLaunch = async () => (await body(await api(ownerRequest("/api/roll-supplies/operations?launchId=" + operation.id), {
    RITM_LOCAL_POSITION_TARGETS: { fetch: (url, init) => readSupplyLaunchDelivery(new Request(url, init), assemblyDb, printDb) },
  }))).launch;
  for (const { printingSupplyId } of printOrders) {
    printDb.db.prepare("INSERT INTO printing_supplies VALUES (?,'open','supply',0)").run(printingSupplyId);
    printDb.db.prepare("INSERT INTO printing_positions VALUES (?,20,0)").run(printingSupplyId);
  }
  assert.equal((await readLaunch()).delivered, false);
  assemblyDb.db.prepare("INSERT INTO av2_supplies VALUES ('work',?,0,1)").run(operation.shipmentId);
  assemblyDb.db.prepare("INSERT INTO av2_positions VALUES ('work',20,1,?)").run(operation.shipmentId + "|one");
  assemblyDb.db.prepare("INSERT INTO av2_positions VALUES ('work',19,1,?)").run(operation.shipmentId + "|two");
  assert.equal((await readLaunch()).delivered, false);
  assemblyDb.db.prepare("UPDATE av2_positions SET plan=20").run();
  assert.equal((await readLaunch()).delivered, true);
  printDb.db.prepare("UPDATE printing_supplies SET retired=1 WHERE id=?").run(printOrders[0].printingSupplyId);
  assert.equal((await readLaunch()).delivered, false);
});

test("retiring a local supply removes its whole roster, retains position history and is safe to retry", async t => {
  const { db, open, api, ownerRequest, signed, outbound } = setup(t);
  const store = new CloudStore(db);
  const path = "/api/roll-supplies";
  async function create() {
    const input = { ...base, operationId: randomUUID() };
    const { preview } = await body(await open(path + "/preview", input));
    const { operation } = await saveAndStart(open, {
      ...input, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }],
    });
    return operation;
  }
  const { shipmentId, name } = await create();
  const { snapshot: before } = await localProductionSource(store);
  const reportPath = "/api/printing?view=production-report";
  const beforeReport = await body(await open(reportPath));
  assert.equal(beforeReport.productionRevision, (await body(await open("/api/printing/revision"))).revision);
  assert.ok(beforeReport.supplies.some(row => row.assemblyShipmentId === shipmentId));
  const input = { action: "deleteSupply", explicitWriteApproval: true, operationId: randomUUID(), shipmentId, name };
  const observed = "/api/assembly-v2/feed";
  const { sourceRevision } = await body(await signed(observed));
  await body(await api(ownerRequest(path, input, false)), 401);
  await body(await open(path, { ...input, explicitWriteApproval: false }), 400);
  await body(await open(path, { ...input, name: "Другая поставка" }), 404);
  assert.equal((await body(await signed(observed))).supplies[0].shipmentId, shipmentId);

  const requested = outbound.length;
  const result = await body(await open(path, input));
  assert.equal(result.operation.mode, "local");
  assert.equal(result.operation.status, "verified");
  assert.deepEqual(result.operation.steps.map(row => row.department), ["roll", "box"]);
  assert.deepEqual(await body(await open(path, input)), result);
  assert.deepEqual(await body(await open(path, {
    action: "resume", explicitWriteApproval: true, operationId: input.operationId,
  })), result);
  await body(await open(path, { ...input, operationId: randomUUID() }), 409);

  const writer = await body(await open(path + "/status"));
  assert.equal(writer.production.canDeleteSupply, true);
  assert.deepEqual(writer.production.supplies, []);
  assert.equal(writer.production.operations[0].action, "deleteSupply");
  assert.deepEqual((await body(await open("/api/printing"))).supplies, []);
  const afterReport = await body(await open(reportPath));
  assert.deepEqual(afterReport.supplies, []);
  assert.deepEqual(afterReport.sheets, []);
  assert.notEqual(afterReport.productionRevision, beforeReport.productionRevision);
  assert.equal(afterReport.productionRevision, (await body(await open("/api/printing/revision"))).revision);
  const after = await body(await signed(observed));
  assert.ok(after.sourceRevision > sourceRevision);
  assert.deepEqual(after.activeShipmentIds, []);
  assert.deepEqual(after.supplies, []);
  assert.deepEqual(after.retiredShipmentIds, [shipmentId]);
  for (const order of before.value.supplies) {
    const queuePath = "/api/printing-workspace-feed?department=" + order.sourceId.split("-")[0];
    const list = await body(await signed(queuePath));
    assert.deepEqual(list.supplies, []);
    assert.deepEqual(list.retiredSupplyIds, [order.printingSupplyId]);
    await body(await signed(queuePath + "&supply=" + order.printingSupplyId), 404);
  }
  const { snapshot: history } = await localProductionSource(store, { includeRetired: true });
  assert.deepEqual(history.value.supplies, before.value.supplies);
  assert.deepEqual(history.value.sheets, before.value.sheets);
  assert.equal(outbound.length, requested);

  const next = await create();
  assert.notEqual(next.shipmentId, shipmentId);
  const resumed = await body(await signed(observed));
  assert.deepEqual(resumed.activeShipmentIds, [next.shipmentId]);
  assert.deepEqual(resumed.retiredShipmentIds, [shipmentId]);
});

test("a confirmed line can leave both plans without removing its original printing identity", async t => {
  const { db, open, signed, api, ownerRequest } = setup(t);
  const store = new CloudStore(db);
  const endpoint = "/api/roll-supplies";
  const input = { ...base, operationId: randomUUID(), lines: base.lines.map(line => ({ ...line, quantity: 20 })) };
  const { preview } = await body(await open(endpoint + "/preview", input));
  await saveAndStart(open, { ...input, previewId: preview.id });
  const { snapshot: before } = await localProductionSource(store);
  const box = before.value.supplies.find(order => order.sourceId === "box-printing");
  const { sourceId, spreadsheetId, sheetId, uid, sheetName: name, article, quantity: expectedQuantity } = box;
  const retire = { action: "removeItem", operationId: randomUUID(), explicitWriteApproval: true,
    sourceId, spreadsheetId, sheetId, uid, name, article, expectedQuantity };
  await body(await api(ownerRequest(endpoint, retire, false)), 401);
  await body(await open(endpoint, { ...retire, expectedQuantity: expectedQuantity + 1 }), 409);
  const expectedId = `${box.assemblyShipmentId}|box:${sheetId}|uid:${box.rawUid}|${article}`;
  const reply = await body(await api(ownerRequest(endpoint, retire), { RITM_LOCAL_POSITION_TARGETS: {
    async fetch(_url, init) {
      const request = JSON.parse(init.body);
      assert.deepEqual(request.shipmentIds, [box.assemblyShipmentId]);
      assert(request.supplyIds.includes(box.printingSupplyId));
      return Response.json({
        assembly: [{ shipmentId: box.assemblyShipmentId, positionId: expectedId, title: name,
          market: "OZON", store: "1", plan: expectedQuantity }],
        printing: [{ supplyId: box.printingSupplyId, rowId: box.printingPositionId, rawUid: box.rawUid,
          department: "box", title: name, store: "1", plan: expectedQuantity }],
      });
    },
  } }));
  assert.equal(reply.operation.status, "verified");
  assert.deepEqual(await body(await open(endpoint, retire)), reply);
  assert.deepEqual(await body(await open(endpoint + "/operations?removalId=" + retire.operationId)), reply);
  const print = await body(await signed("/api/printing-workspace-feed?department=box"));
  assert.deepEqual(print.supplies, []);
  assert.deepEqual(print.retiredPositions, [{ department: "box", supplyId: box.printingSupplyId,
    rowId: box.printingPositionId, rawUid: box.rawUid, article }]);
  const feed = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(feed.retiredPositionIds, [expectedId]);
  assert.equal(feed.supplies[0].positions.length, 1);
  assert.equal(feed.supplies[0].positions[0].sourceId, "roll-printing");
  const report = await body(await open("/api/printing"));
  assert.deepEqual(report.supplies.map(order => order.sourceId), ["roll-printing"]);
  const { snapshot: history } = await localProductionSource(store, { includeRetired: true });
  assert.deepEqual(history.value.supplies, before.value.supplies);
});

test("the signed Printing deadline projection reads current and imported production dates by physical supply", async t => {
  const { db, api, open, signed, ownerRequest } = setup(t);
  const store = new CloudStore(db);
  const deadline = "2026-12-10T12:00:00.000Z";
  const override = "2026-12-11T13:00:00.000Z";
  const shipping = "2026-12-12T08:00:00.000Z";
  const input = {
    ...base, operationId: randomUUID(), planning: { readyAt: deadline, packingAt: null, shipAt: shipping },
    lines: base.lines.map(line => ({ ...line, quantity: 20 })),
  };
  const { preview } = await body(await open("/api/roll-supplies/preview", input));
  await saveAndStart(open, { ...input, previewId: preview.id });
  const { snapshot } = await localProductionSource(store);
  const [rollOrder, boxOrder] = ["roll-printing", "box-printing"].map(source =>
    snapshot.value.supplies.find(order => order.sourceId === source));
  const shipmentId = rollOrder.assemblyShipmentId;
  const name = input.name;
  const legacyBox = { sourceId: "box-printing", spreadsheetId: "verified-archive-box-book", sheetId: 19, name };
  const legacyRoll = { sourceId: "roll-printing", spreadsheetId: "verified-archive-roll-book", sheetId: 81, name };
  const collidingBox = { ...legacyBox, sheetId: 21 };
  const secondBox = { ...collidingBox, spreadsheetId: "verified-another-box-book" };
  const linkedBox = { ...legacyBox, sheetId: 31 };
  const conflictedBox = { ...legacyBox, sheetId: 32, assemblyShipmentId: shipmentId };
  const linkedShipment = "RITM-SUPPLY-" + randomUUID();
  const differentShipment = "RITM-SUPPLY-" + randomUUID();
  await store.withScope(async scope => {
    await store.saveSnapshot("printing", {
      sheets: [legacyBox, legacyRoll, collidingBox, secondBox, linkedBox, conflictedBox],
      supplies: [
        { ...linkedBox, assemblyShipmentId: linkedShipment },
        { ...conflictedBox, assemblyShipmentId: differentShipment },
      ],
    }, scope.lease);
    scope.meta("productionPlanning", [{ deadlines: {
      "sheet:box-printing:19": { readyAt: override, shipAt: shipping },
      "sheet:box-printing:21": { readyAt: override },
      "shipment:RITM-ROLL-81": { shipAt: shipping },
      [`shipment:${linkedShipment}`]: { readyAt: deadline },
    } }]);
  });
  const path = department => `/api/printing-workspace-feed?department=${department}&deadlines=1`;
  const read = async department => Object.fromEntries(
    (await body(await signed(path(department)))).deadlines.map(({ id, readyAt }) => [id, readyAt]));
  assert.deepEqual(await read("roll"), { [rollOrder.printingSupplyId]: deadline });
  assert.deepEqual(await read("box"), {
    [`${legacyBox.spreadsheetId}:19`]: override,
    [`${linkedBox.spreadsheetId}:31`]: deadline,
    [boxOrder.printingSupplyId]: deadline,
  });

  await store.withScope(scope => {
    const [saved] = scope.meta("productionPlanning");
    saved.deadlines[`shipment:${shipmentId}`] = { readyAt: override };
    saved.deadlines["shipment:RITM-ROLL-81"] = { readyAt: deadline };
    scope.meta("productionPlanning", [saved]);
  });
  assert.deepEqual(await read("roll"), {
    [`${legacyRoll.spreadsheetId}:81`]: deadline, [rollOrder.printingSupplyId]: override,
  });
  await store.withScope(scope => {
    const [saved] = scope.meta("productionPlanning");
    saved.deadlines[`shipment:${shipmentId}`] = { readyAt: null, shipAt: shipping };
    scope.meta("productionPlanning", [saved]);
  });
  assert.deepEqual(await read("roll"), { [`${legacyRoll.spreadsheetId}:81`]: deadline });
  await body(await api(ownerRequest(path("box"))), 403);
  await body(await signed(path("box"), assemblySecret), 403);
  for (const bad of [path("cutter"), path("box") + "&stock=1", path("box") + "&department=box", path("roll").replace("deadlines=1", "deadlines=0")]) {
    await body(await signed(bad), 400);
  }
  await body(await signed(path("box"), feedSecret, { RITM_LOCAL_D1_PRODUCTION: "false" }), 503);
});

test("retirement freezes actual print and assembly IDs when an imported line changed department", async t => {
  const { db, api, ownerRequest, signed } = setup(t);
  const downstream = new LocalD1();
  t.after(() => downstream.close());
  const name = "OZON Москва · тест", article = "TEST01.A0001", quantity = 15;
  const shipmentId = "RITM-SUPPLY-" + randomUUID();
  const roll = { sourceId: "roll-printing", spreadsheetId: "fixture-archive-roll-book", sheetId: 81, name, assemblyShipmentId: shipmentId };
  const box = { sourceId: "box-printing", spreadsheetId: "fixture-archive-box-book", sheetId: 19, name, assemblyShipmentId: shipmentId };
  const order = { ...box, sheetName: name, row: 5, uid: "19::now", rawUid: "now", article, quantity,
    shop: "1", shopCatalogStatus: "matched", printProgress: quantity, cutProgress: quantity };
  const store = new CloudStore(db);
  await store.withScope(async scope => {
    await store.saveSnapshot("printing", { sheets: [roll, box], supplies: [order], events: [], cutEvents: [] }, scope.lease);
    scope.meta("productionSupplies", [{ id: shipmentId, name, parts: [roll, box].map(part => ({
      documentId: part.spreadsheetId, sheetId: part.sheetId, department: part.sourceId.split("-")[0],
    })) }]);
  });
  downstream.db.exec(`create table av2_supplies(id,title,market,store,source_active,origin_shipment_id,is_demo);
    create table av2_positions(id,supply_id,external_id,sku,plan);
    create table av2_quality_repairs(id,kind);
    create table printing_supplies(id,name,kind,department,retired);
    create table printing_positions(supply_id,row_id,payload,plan,stock_archived);
    insert into av2_supplies values(1,'${name}','OZON','1',1,'${shipmentId}',0),(2,'${name}','OZON','1',1,'RITM-ROLL-899',0);
    insert into av2_positions values(1,1,'${shipmentId}|uid:old|${article}','${article}',15),
      (2,2,'RITM-ROLL-899|uid:old|${article}','${article}',15),
      (3,1,'${shipmentId}|manual:test|${article}','${article}',15);
    insert into printing_supplies values('${roll.spreadsheetId}:81','${name}','supply','roll',0);
    insert into printing_positions values('${roll.spreadsheetId}:81','81::old:6',
      '{"article":"${article}","rawUid":"old","catalogStore":"1","printed":15,"cut":15}',15,0)`);
  const env = { RITM_LOCAL_POSITION_TARGETS: {
    fetch: (url, init) => readPositionTargets(new Request(url, init), downstream, downstream),
  } };
  const remove = { action: "removeItem", operationId: randomUUID(), explicitWriteApproval: true, sourceId: box.sourceId,
    spreadsheetId: box.spreadsheetId, sheetId: box.sheetId, uid: order.uid, name, article, expectedQuantity: quantity };
  const request = () => ownerRequest("/api/roll-supplies", remove);
  await body(await api(request(), { RITM_LOCAL_POSITION_TARGETS: { fetch: () => new Response(null, { status: 503 }) } }), 503);
  for (const [change, restore] of [
    ["update av2_supplies set store='2' where id=1", "update av2_supplies set store='1' where id=1"],
    ["update av2_positions set plan=16 where id=1", "update av2_positions set plan=15 where id=1"],
    ["update printing_positions set plan=16", "update printing_positions set plan=15"],
    ["insert into av2_positions select 4,1,replace(external_id,'old','other'),sku,plan from av2_positions where id=1",
      "delete from av2_positions where id=4"],
  ]) {
    downstream.db.exec(change);
    await body(await api(request(), env), 409);
    downstream.db.exec(restore);
    assert.equal((await body(await api(ownerRequest("/api/printing")))).supplies.length, 1);
  }
  const result = await body(await api(request(), env));
  assert.equal(result.operation.status, "verified");
  assert.equal((await body(await api(ownerRequest("/api/printing")))).supplies.length, 0);
  downstream.db.exec("update av2_positions set external_id=replace(external_id,'old','new')");
  assert.deepEqual(await body(await api(request(), env)), result);
  const feed = await body(await signed("/api/assembly-v2/feed", assemblySecret));
  assert.deepEqual(feed.retiredPositionIds, [shipmentId + "|uid:old|" + article,
    ...[shipmentId,"RITM-ROLL-81","RITM-BOX-19"].map(id => id + "|box:19|uid:now|" + article)].sort());
  const print = await body(await signed("/api/printing-workspace-feed?department=roll"));
  assert.deepEqual(print.retiredPositions, [{ department: "roll", supplyId: roll.spreadsheetId + ":81",
    rawUid: "old", rowId: "81::old:6", article }]);
  const original = await body(await signed("/api/printing-workspace-feed?department=box"));
  assert.deepEqual(original.retiredPositions, [{ department: "box", supplyId: box.spreadsheetId + ":19",
    rawUid: "now", rowId: "19::now:5", article }]);
});

test("an imported supply can be retired by its confirmed identity across local feeds", async t => {
  const { db, api, ownerRequest, signed, outbound } = setup(t);
  const store = new CloudStore(db);
  const name = "OZON СПБ · перенесённая поставка";
  const shipmentId = "RITM-SUPPLY-" + randomUUID();
  const peerId = "RITM-SUPPLY-" + randomUUID();
  const roll = { sourceId: "roll-printing", spreadsheetId: "verified-archive-roll-book", sheetId: 81, name, assemblyShipmentId: shipmentId };
  const box = { sourceId: "box-printing", spreadsheetId: "verified-archive-box-book", sheetId: 19, name, assemblyShipmentId: shipmentId };
  const sameTitle = { ...roll, spreadsheetId: "verified-another-roll-book", assemblyShipmentId: peerId };
  const order = (sheet, rawUid) => ({ ...sheet, sheetName: sheet.name,
    printingSupplyId: `${sheet.spreadsheetId}:${sheet.sheetId}`, row: 5, rawUid, uid: `${sheet.sheetId}::${rawUid}`,
    article: "TEST01.A0001", quantity: 24, printProgress: 24, cutProgress: 24 });
  const archived = { sheets: [roll, sameTitle], supplies: [order(roll, "roll-done"), order(sameTitle, "peer")], events: [], cutEvents: [] };
  await store.withScope(async scope => {
    await store.saveSnapshot("printing", archived, scope.lease);
    scope.meta("productionSupplies", [{ id: shipmentId, name, parts: [
      { department: "roll", documentId: roll.spreadsheetId, sheetId: roll.sheetId },
      { department: "box", documentId: box.spreadsheetId, sheetId: box.sheetId },
    ] }]);
    scope.meta("productionPlanning", [{ deadlines: { [`shipment:${shipmentId}`]: { readyAt: "2026-12-11T13:00:00.000Z" } } }]);
  });
  const localEnv = { RITM_LOCAL_STOCK_SEED: JSON.stringify({ operationalUpdate: { archive: {
    sheets: [box], supplies: [order(box, "box-done")], events: [], cutEvents: [],
  } } }) };
  const open = (path, input) => api(ownerRequest(path, input), localEnv);
  const listPath = "/api/roll-supplies/status";
  const preflight = await body(await open(listPath));
  assert.deepEqual(preflight.production.importedSupplies.find(supply => supply.id === shipmentId)?.parts,
    [{ department: "roll", documentId: roll.spreadsheetId, sheetId: 81 }, { department: "box", documentId: box.spreadsheetId, sheetId: 19 }]);
  assert.equal((await body(await open("/api/printing"))).supplies.length, 3);
  const deadlinePath = "/api/printing-workspace-feed?department=box&deadlines=1";
  assert.deepEqual((await body(await signed(deadlinePath, feedSecret, localEnv))).deadlines, [
    { id: `${box.spreadsheetId}:19`, readyAt: "2026-12-11T13:00:00.000Z" },
  ]);

  const removal = { action: "removeItem", explicitWriteApproval: true, operationId: randomUUID(),
    sourceId: box.sourceId, spreadsheetId: box.spreadsheetId, sheetId: box.sheetId, name,
    uid: "19::box-done", article: "TEST01.A0001", expectedQuantity: 24 };
  const removed = await body(await open("/api/roll-supplies", removal));
  assert.equal(removed.operation.status, "verified");
  assert.deepEqual((await body(await open("/api/printing"))).supplies.map(row => row.rawUid), ["roll-done", "peer"]);
  const positionFeed = await body(await signed("/api/assembly-v2/feed", assemblySecret, localEnv));
  assert.deepEqual(positionFeed.retiredPositionIds,
    ["RITM-BOX-19", shipmentId].map(id => `${id}|box:19|uid:box-done|TEST01.A0001`).sort());
  const printingFeed = await body(await signed("/api/printing-workspace-feed?department=box", feedSecret, localEnv));
  assert.deepEqual(printingFeed.retiredPositions, [{
    department: "box", supplyId: `${box.spreadsheetId}:19`, rowId: "19::box-done:5", rawUid: "box-done", article: "TEST01.A0001",
  }]);

  const input = { action: "deleteSupply", explicitWriteApproval: true, operationId: randomUUID(), shipmentId, name };
  await body(await open("/api/roll-supplies", { ...input, name: "Другая поставка" }), 404);
  const retired = await body(await open("/api/roll-supplies", input));
  assert.equal(retired.operation.status, "verified");
  assert.equal(retired.operation.rows, 2);
  assert.deepEqual(await body(await open("/api/roll-supplies", input)), retired);
  const status = await body(await open(listPath));
  assert.deepEqual(status.production.importedSupplies.map(supply => supply.id), [peerId]);
  const report = await body(await open("/api/printing"));
  assert.deepEqual(report.sheets.map(sheet => sheet.spreadsheetId), [sameTitle.spreadsheetId]);
  assert.deepEqual(report.supplies.map(row => row.rawUid), ["peer"]);
  assert.deepEqual((await store.snapshot("printing")).value, archived);

  const assemblyFeed = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(assemblyFeed.retiredShipmentIds, ["RITM-BOX-19", shipmentId]);
  assert.deepEqual((await body(await signed("/api/printing-workspace-feed?department=roll"))).retiredSupplyIds, [`${roll.spreadsheetId}:81`]);
  assert.deepEqual((await body(await signed("/api/printing-workspace-feed?department=box"))).retiredSupplyIds, [`${box.spreadsheetId}:19`]);
  assert.deepEqual((await body(await signed(deadlinePath, feedSecret, localEnv))).deadlines, []);
  assert.deepEqual(outbound, []);
});

test("native Printing totals update the Main report after local create and correction", async t => {
  const { api, ownerRequest, open } = setup(t);
  const print = new LocalD1();
  t.after(() => print.close());
  print.db.exec(`
    CREATE TABLE printing_import(singleton INTEGER PRIMARY KEY, ready INTEGER NOT NULL);
    CREATE TABLE printing_supplies(id TEXT PRIMARY KEY, department TEXT NOT NULL);
    CREATE TABLE printing_positions(supply_id TEXT, row_id TEXT, payload TEXT, plan REAL, printed REAL,
      cut REAL, cut_available REAL, revision INTEGER, PRIMARY KEY(supply_id,row_id));
    INSERT INTO printing_import VALUES (1,1);
  `);
  const service = localPrintingStateService(async () => print);
  let correctDuringRead = false;
  const printingRequests = [];
  const env = { RITM_LOCAL_PRINTING_STATE: { fetch: async url => {
    printingRequests.push(new URL(url).pathname);
    const response = url.endsWith("/snapshot")
      ? await readPrintingStateSnapshot(print, new Request(url))
      : await service(new Request(url));
    if (correctDuringRead && url.endsWith("/snapshot")) {
      correctDuringRead = false;
      print.db.prepare("UPDATE printing_positions SET cut=0,cut_available=18,revision=2").run();
    }
    return response;
  } } };
  const read = path => api(ownerRequest(path), env).then(response => body(response));
  const next = { ...base, operationId: randomUUID(), lockAfterCreate: false };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  await saveAndStart(open, {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }],
  });
  const reportPath = "/api/printing?view=production-report";
  const initial = await read(reportPath);
  assert.deepEqual(printingRequests, ["/snapshot"]);
  assert.equal(initial.localPrinting.state, "ready");
  assert.equal(initial.localPrinting.missing, 2);
  const [row] = initial.supplies;
  assert.equal(row.printProgress, null);
  const group = row.printingSupplyId, position = row.printingPositionId;
  print.db.prepare("INSERT INTO printing_supplies VALUES (?,'roll')").run(group);
  print.db.prepare("INSERT INTO printing_positions VALUES (?,?,?,20,18,12,6,1)")
    .run(group, position, JSON.stringify({ article: row.article, rawUid: row.rawUid }));
  const changed = await read(reportPath);
  assert.equal(changed.localPrinting.applied, 1);
  assert.equal(changed.localPrinting.missing, 1);
  assert.deepEqual(changed.supplies.slice(0, 1).map(r => [r.printProgress, r.cutProgress]), [[18, 12]]);
  const before = await read("/api/printing/revision");
  assert.equal(changed.productionRevision, before.revision);
  correctDuringRead = true;
  const overlapping = await read(reportPath);
  assert.equal(overlapping.productionRevision, before.revision);
  assert.equal(overlapping.supplies[0].cutProgress, 12);
  assert.equal(overlapping.stale, changed.stale);
  assert.equal(overlapping.refreshInProgress, undefined);
  const after = await read("/api/printing/revision");
  assert.notEqual(after.revision, before.revision);
  assert.notEqual(overlapping.productionRevision, after.revision);
  const corrected = await read(reportPath);
  assert.equal(corrected.productionRevision, after.revision);
  assert.deepEqual(corrected.supplies.slice(0, 1).map(r => [r.printProgress, r.cutProgress]), [[18, 0]]);
  print.db.prepare("UPDATE printing_import SET ready=0").run();
  const offline = await read(reportPath);
  assert.equal(offline.stale, true);
  assert.match(offline.staleReason, /факты печати и порезки/);
  assert.equal(offline.supplies[0].printProgress, null);
  assert.equal((await read("/api/printing")).stale, false);
  assert.equal((await service(new Request("https://ritm-print-state.internal/positions", { method: "POST" }))).status, 404);
  assert.equal((await readPrintingStateSnapshot(print, new Request("https://ritm-print-state.internal/snapshot?for=elsewhere"))).status, 404);
});

test("the report applies signed Assembly work to a new local shipment once on an empty journal baseline", async t => {
  const { api, open, signed } = setup(t);
  const next = { ...base, operationId: randomUUID(), lockAfterCreate: false };
  const { preview } = await body(await open("/api/roll-supplies/preview", next));
  const { operation } = await saveAndStart(open, {
    ...next, previewId: preview.id, rollRounding: [{ article: "TEST01.A0001", direction: "up" }],
  });
  const feed = await body(await signed("/api/assembly-v2/feed"));
  const before = (await body(await open("/api/printing/revision"))).revision;
  const position = feed.supplies[0].positions.find(row => row.sku === "TEST01.A0001");
  const id = "av2:" + randomUUID();
  const route = "/api/assembly-v2/events";
  const payload = JSON.stringify({ format: "assembly-v2-events", version: 1, events: [{
    kind: "work", id, eventId: id, shipmentId: operation.shipmentId, positionId: position.positionId,
    sku: position.sku, employeeId: "fixture-worker", employee: "Учебный сборщик", operation: "packing", qty: 3,
    norm: 30, coefficient: 0.1, createdAt: new Date().toISOString(),
  }] });
  for (let replay = 0; replay < 2; replay++) {
    const at = String(Date.now()), nonce = randomUUID();
    const response = await api(new Request(origin + route, { method: "POST", body: payload, headers: {
      "content-type": "application/json", "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
      "x-assembly-v2-signature": eventSignature(assemblySecret, { path: route, at, nonce, body: payload }),
    } }));
    assert.deepEqual((await body(response)).acceptedIds, [id]);
  }
  const report = await body(await open("/api/printing?view=production-report"));
  const after = (await body(await open("/api/printing/revision"))).revision;
  assert.notEqual(after, before);
  assert.equal(report.productionRevision, after);
  assert.deepEqual(report.supplies.map(row => [row.article, row.packed]), [["TEST01.A0001", 3], ["TEST02.A0002", 0]]);
  assert.equal(report.assemblyV2.events, 1);
});

test("shipment editor preserves ids, updates both signed feeds and rejects stale changes",async t=>{
 const expected={OZON:base.lines.map(l=>l.article)};
 const {db,open,api,ownerRequest,signed,catalog}=setup(t,{expectedCatalogArticles:expected});
 const path="/api/roll-supplies", input={...base,name:"OZON Москва (1 магазин)",operationId:randomUUID()};
 catalog[0].rollMultiplicity="";
 const {preview}=await body(await open(path+"/preview",input));
 await saveAndStart(open,{...input,previewId:preview.id});
 const shipmentId="RITM-SUPPLY-"+input.operationId;
 const info=()=>open(path,{action:"shipmentInfo",shipmentId}).then(r=>body(r));
 const {stamp}=await info();
 const prefix="/api/printing-workspace-feed?department=roll&since="+importAt;
 const feed=async()=>{const list=await body(await signed(prefix));const supply=list.supplies[0];return {supply,...await body(await signed(prefix+"&supply="+supply.id+"&revision="+list.sourceRevision))}};
 const first=await feed(), row=first.rows[0],article=row.article;
 const assembly=async()=>(await body(await signed("/api/assembly-v2/feed"))).supplies[0];
 const pos=(await assembly()).positions.find(p=>p.sku===article);
 const facts={RITM_CONTROL_FACTS:{fetch:async()=>Response.json({printing:[{supply:first.supply.id,rowId:row.id,plan:12,printed:6,cut:0,article}],assembly:[{shipment:shipmentId,position:pos.positionId,sku:article,market:"OZON",store:"1",plan:12,boxed:0,packed:0,sent:0}]})}};
 const patch={action:"amendShipment",shipmentId,stamp,operationId:randomUUID(),explicitWriteApproval:true};
 const changes=[{article,uid:row.id.slice(0,row.id.lastIndexOf(":")),sourceId:"roll-printing",before:12,quantity:18,urgent:true}];
 const submit=data=>api(ownerRequest(path,data),facts);
 assert.ok(!(await submit({...patch,changes:[{...changes[0],quantity:2}]})).ok);
 const competingStore=new CloudStore(db);
 const lease=await competingStore.acquire();
 const pending=submit({...patch,changes});
 await new Promise(resolve=>setTimeout(resolve,150));
 await competingStore.release(lease);
 await body(await pending);
 const competingLease=await competingStore.acquire();
 try { await body(await submit({...patch,changes})); }
 finally { await competingStore.release(competingLease); }
 assert.ok(!(await submit({...patch,operationId:randomUUID(),changes})).ok);
 const changed=await feed();
 assert.ok(changed.supply.shipmentEdit);
 assert.deepEqual(changed.rows.map(r=>[r.id,r.plan,r.urgent]),[[row.id,18,true]]);
 assert.equal((await assembly()).positions.find(p=>p.sku===article).quantity,18);
 const state=await info();
 assert.equal(state.history.length,1);
 await body(await submit({...patch,stamp:state.stamp,operationId:randomUUID(),meta:{name:"OZON Москва (1 магазин)",market:"OZON",shop:"1",urgent:true,planning:base.planning}}));
 assert.match((await feed()).supply.name,/🔥/);
 expected.OZON=["EXTRA.A0123"];
 catalog.splice(0,2,{...catalog[0],article:expected.OZON[0]});
 await body(await submit({...patch,stamp:(await info()).stamp,operationId:randomUUID(),add:[{article:expected.OZON[0],quantity:5}]}));
 const final=await feed();
 assert.equal(final.rows.length,2);
 assert.ok(final.rows[1].addedAt);
 assert.equal((await assembly()).positions.length,3);
});

test("shipment editor changes marketplace and store only against confirmed catalog cards",async t=>{
 const expected={OZON:base.lines.map(l=>l.article),WB:base.lines.map(l=>l.article)};
 const {open,api,ownerRequest,signed,catalog,wbCatalog}=setup(t,{expectedCatalogArticles:expected});
 const path="/api/roll-supplies",input={...base,name:"OZON Москва (1 магазин)",operationId:randomUUID()};
 catalog[0].rollMultiplicity="";
 wbCatalog.push(...catalog.map(c=>({...c,store:"2",name:"WB "+c.name})));
 const {preview}=await body(await open(path+"/preview",input));
 await saveAndStart(open,{...input,previewId:preview.id});
 const shipmentId="RITM-SUPPLY-"+input.operationId;
 const {stamp}=await body(await open(path,{action:"shipmentInfo",shipmentId}));
 const assembly=async()=>(await body(await signed("/api/assembly-v2/feed"))).supplies[0];
 const original=await assembly();
 const facts={printing:[],assembly:[]};
 for(const dept of ["roll","box"]){
 const prefix="/api/printing-workspace-feed?department="+dept+"&since="+importAt;
 const list=await body(await signed(prefix));const supply=list.supplies[0];
 const {rows}=await body(await signed(prefix+"&supply="+supply.id+"&revision="+list.sourceRevision));
 const r=rows[0],p=original.positions.find(o=>o.sku===r.article);
 facts.printing.push({supply:supply.id,rowId:r.id,plan:r.plan,printed:0,cut:0,article:r.article});
 facts.assembly.push({shipment:shipmentId,position:p.positionId,sku:p.sku,market:"OZON",store:"1",plan:r.plan,boxed:0,packed:0,sent:0});
 }
 const meta={name:"WB Москва (2 магазин)",market:"WB",shop:"2",urgent:false,planning:base.planning};
 const submit=()=>api(ownerRequest(path,{action:"amendShipment",shipmentId,stamp,operationId:randomUUID(),explicitWriteApproval:true,meta}),{RITM_CONTROL_FACTS:{fetch:async()=>Response.json(facts)}});
 facts.assembly[0].worked=1;
 assert.ok(!(await submit()).ok);
 facts.assembly[0].worked=0;
 await body(await submit());
 const next=await assembly();
 assert.ok(next.identityRevision);
 assert.equal(next.market,"WB");
 assert.deepEqual(next.positions.map(p=>p.store),["2","2"]);
 assert.deepEqual(next.positions.map(p=>p.positionId),original.positions.map(p=>p.positionId));
});

test("legacy shipment deadlines save with a different roster in Printing and Assembly", async t => {
  const { db, open, api, signed, ownerRequest } = setup(t);
  const store = new CloudStore(db);
  const path = "/api/roll-supplies";
  const shipmentId = "RITM-SUPPLY-" + randomUUID();
  const name = "OZON СПБ 1й магазин (23.11.26)";
  const sheets = ["roll", "box"].map((department, index) => ({
    name, sourceId: department + "-printing", sheetId: index + 10,
    spreadsheetId: "legacy-production-document-" + department, assemblyShipmentId: shipmentId,
  }));
  const rows = sheets.map((sheet, index) => ({
    ...sheet, sheetName: name, uid: sheet.sheetId + "::original", rawUid: "original", row: 9,
    article: base.lines[index].article, quantity: base.lines[index].quantity, shop: "1",
    shopCatalogStatus: "matched", machine: index ? "УФ планшет" : "2-GO",
    extension: index ? "U3" : "CBI", productionTabComplete: true,
  }));
  await store.withScope(scope => store.saveSnapshot("printing", { sheets, supplies: rows }, scope.lease));
  const info = () => open(path, { action: "shipmentInfo", shipmentId }).then(response => body(response));
  const before = await info();
  assert.equal(before.imported, true);
  const readyAt = "2026-12-25T10:37:00.000Z";
  const packingAt = "2026-12-28T10:37:00.000Z";
  const shipAt = "2026-12-29T10:37:00.000Z";
  const meta = { name, market: "OZON", shop: "1", urgent: false, planning: { readyAt, packingAt, shipAt } };
  const patch = {
    action: "amendShipment", shipmentId, stamp: before.stamp, operationId: randomUUID(),
    explicitWriteApproval: true, meta,
  };
  let factsReads = 0;
  const submit = payload => api(ownerRequest(path, payload), { RITM_CONTROL_FACTS: {
    fetch: async () => {
      factsReads++;
      return Response.json({ printing: [{ supply: sheets[1].spreadsheetId + ":11" }], assembly: [] });
    },
  } });
  assert.equal((await submit({ ...patch, meta: { ...meta, planning: base.planning } })).status, 409);
  assert.equal((await submit({ ...patch, meta: { ...meta, planning: { readyAt: shipAt, shipAt: readyAt } } })).status, 409);
  assert.equal(factsReads, 0);
  assert.equal((await submit({ ...patch, meta: { ...meta, name: "OZON СПБ (1 магазин)" } })).status, 409);
  assert.equal(factsReads, 1);
  assert.deepEqual((await body(await submit(patch))).summary, ["Изменены сроки"]);
  assert.deepEqual((await body(await submit(patch))).summary, ["Изменены сроки"]);
  assert.equal((await submit({ ...patch, operationId: randomUUID() })).status, 409);
  assert.equal(factsReads, 1);
  const after = await info();
  assert.equal(after.imported, true);
  assert.equal(after.name, name);
  assert.deepEqual(after.planning, meta.planning);
  assert.deepEqual(after.history.map(entry => entry.summary), [["Изменены сроки"]]);
  const { planning } = await body(await open("/api/production-planning"));
  assert.deepEqual(planning.deadlines["shipment:" + shipmentId], meta.planning);
  const assembly = await body(await signed("/api/assembly-v2/feed"));
  assert.deepEqual(assembly.importedDeadlines, [{ shipmentId, ...meta.planning }]);
  assert.deepEqual(assembly.supplies, []);
  const officeFeed = stageFeed(assembly, [shipmentId], importAt);
  assert.deepEqual(officeFeed.importedDeadlines, assembly.importedDeadlines);
  assert.deepEqual(officeFeed.activeShipmentIds, [shipmentId]);
  for (const [index, department] of ["roll", "box"].entries()) {
    const { deadlines } = await body(await signed("/api/printing-workspace-feed?department=" + department + "&deadlines=1"));
    assert.deepEqual(deadlines, [{ id: sheets[index].spreadsheetId + ":" + sheets[index].sheetId, readyAt }]);
  }
  assert.deepEqual((await localProductionSource(store)).snapshot.value.supplies, []);
  assert.deepEqual((await store.snapshot("printing")).value.supplies, rows);
});

test("an edited archive keeps physical keys, both live feeds and one copy in the report",async t=>{
 const {db,open,api,signed,ownerRequest}=setup(t);
 const store=new CloudStore(db), path="/api/roll-supplies",shipmentId="RITM-SUPPLY-"+randomUUID();
 const name="OZON Красноярск (1 магазин)";
 const sheet={name,sourceId:"roll-printing",sheetId:12345,spreadsheetId:"legacy-production-document",assemblyShipmentId:shipmentId};
 const row={...sheet,sheetName:name,uid:"12345::original",rawUid:"original",row:9,article:"TEST01.A0001",quantity:12,
   shop:"1",shopCatalogStatus:"matched",machine:"2-GO",extension:"CBI",plannedArea:12,areaKnown:true,printProgress:12,cutProgress:12,productionTabComplete:true};
 await store.withScope(async scope=>store.saveSnapshot("printing",{sheets:[sheet],supplies:[row]},scope.lease));
 const info=()=>open(path,{action:"shipmentInfo",shipmentId}).then(r=>body(r));
 const {stamp}=await info();
 const fact={shipment:shipmentId,position:shipmentId+"|uid:original|TEST01.A0001",sku:row.article,market:"OZON",store:"1",plan:12,boxed:6,packed:6,worked:1,allocated:1,sent:0,cartonConflict:1};
 const facts={RITM_CONTROL_FACTS:{fetch:async()=>Response.json({printing:[{supply:sheet.spreadsheetId+":12345",rowId:row.uid+":9",plan:12,printed:12,cut:12,article:row.article}],assembly:[fact]})}};
 const submit=payload=>api(ownerRequest(path,{action:"amendShipment",shipmentId,operationId:randomUUID(),explicitWriteApproval:true,...payload}),facts);
 const meta={name:"OZON Красноярск новый (1 магазин)",market:"OZON",shop:"1",urgent:false,planning:base.planning};
 assert.equal((await submit({stamp,meta})).status,409);
 fact.cartonConflict=0;
 await body(await submit({stamp,meta}));
 const next=await info();
 assert.equal(next.imported,false);
 assert.equal(next.name,meta.name);
 await body(await submit({stamp:next.stamp,changes:[{sourceId:row.sourceId,article:row.article,uid:row.uid,before:12,quantity:18,urgent:true}]}));
 const list=await body(await signed("/api/printing-workspace-feed?department=roll&since="+importAt));
 assert.deepEqual(list.supplies.map(s=>[s.id,s.name]),[[sheet.spreadsheetId+":12345",meta.name]]);
 const feed=await body(await signed("/api/assembly-v2/feed"));
 assert.deepEqual(feed.supplies.flatMap(s=>s.positions.map(p=>[p.positionId,p.quantity])),[[fact.position,18]]);
 const report=await body(await open("/api/printing?view=production-report"));
 assert.deepEqual(report.supplies.map(o=>[o.uid,o.quantity,o.sheetName]),[[row.uid,18,meta.name]]);
 assert.equal((await store.snapshot("printing")).value.supplies[0].quantity,12);
});
