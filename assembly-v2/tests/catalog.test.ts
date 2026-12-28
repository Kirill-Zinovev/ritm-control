import { validateLabelPrint } from "../src/label-print";
import { catalogDetail, resolveCatalogPositions } from "../server/catalog-store";
import { labelsApi } from "../server/labels-api";
import { arkadyWbIntakeApi } from "../server/arkady-wb-intake";
import { hmac } from "../server/access";
import worker, { type Env } from "../server/worker";
import { arkadyWbIntakePath, catalogArticleForMarket, catalogPrintSections, catalogSectionSuggestion, type ManagedProduct } from "../shared/catalog-editor";
import { prepareRitmImport } from "../server/ritm-import";
import { bootstrap } from "./fixtures";
import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import ExcelJS from "exceljs";
import { openDatabase } from "../server/local-db";
import { createDatabase } from "../server/database";
import { catalogApi, type FileStore } from "../server/catalog-api";
import { api } from "../server/api";
import { catalogRouteChanges } from "../server/catalog-route-changes";
import type { CatalogRouteReviewServices } from "../server/catalog-route-review";
import {
  capacity,
  catalogKey,
  catalogVersion,
  digest,
  missingPrintExtension,
  photoAllowed,
} from "../shared/catalog";
import type {
  CatalogEntry,
  CatalogManifest,
  CatalogPhoto,
  CatalogBundle,
  CatalogPage,
} from "../shared/catalog";
import { cellText, parseCatalog } from "../shared/catalog-excel";
import type { Snapshot, SupplyImport } from "../shared/model";
import { fixture } from "./fixtures";
import { effectiveWorkNorms } from "../shared/work-norm";
import type { CatalogFamilyDetail, CatalogGroupedPage } from "../shared/catalog-family";

const fakeFiles = (): FileStore => {
  const files = new Map<
    string,
    { body: Uint8Array<ArrayBuffer>; contentType: string }
  >();
  return {
    async get(key) {
      return files.get(key) ?? null;
    },
    async put(key, body, contentType) {
      files.set(key, { body: new Uint8Array(body), contentType });
    },
  };
};
const entry = (
  market: "WB" | "OZON" = "OZON",
  store = "1",
  norm: number | null = 100,
): CatalogEntry => ({
  id: JSON.stringify([market, store, "SKU-A"]),
  market,
  store,
  sku: "SKU-A",
  aliases: ["SKU-A", "EXPLICIT-ALIAS"],
  name: "Тестовый товар",
  barcode: "0012345678901",
  kind: "Наклейки",
  category: "Наклейки",
  machine: "2-GO",
  packaging: "П.17х22",
  size: "A5",
  sheetsPerUnit: "1",
  printFolder: "Порезка",
  catalogDepartment: "Красное здание",
  boxType: "М",
  unitsPerBox: norm,
  rollMultiplicity: "15",
  xeroxMultiplicity: "",
  capacitySource: norm ? "consistent" : "review",
  photoId: null,
  issues: norm ? [] : ["Вместимость короба требует проверки"],
  rows: [
    {
      sheet: market,
      row: 2,
      raw: { article: "SKU-A", store },
      refs: { article: `${market}!A2` },
    },
  ],
});
async function bundle(
  entries: CatalogEntry[],
  photos: CatalogPhoto[] = [],
): Promise<CatalogBundle> {
  const chunks: CatalogBundle["chunks"] = [];
  for (const [kind, data] of [
    ["entries", entries],
    ["photos", photos],
  ] as const) {
    if (!data.length) continue;
    const json = JSON.stringify(data);
    chunks.push({
      meta: { kind, part: 0, count: data.length, digest: await digest(json) },
      data: json,
    });
  }
  const bytes = new TextEncoder().encode("test-source");
  const manifest: CatalogManifest = {
    version: catalogVersion,
    sources: await Promise.all(
      (["base", "photos"] as const).map(async (role) => ({
        role,
        name: `${role}.xlsx`,
        bytes: bytes.length,
        sha256: await digest(bytes),
      })),
    ),
    entries: entries.length,
    photos: photos.length,
    sourceRows: entries.length,
    capacityConflicts: 0,
    userCorrections: 0,
    chunks: chunks.map((c) => c.meta),
    decision: "fixture",
  };
  return { id: await digest(JSON.stringify(manifest)), manifest, chunks };
}
async function context() {
  const db = await openDatabase();
  const files = fakeFiles();
  const call = async (path: string, body?: unknown) => {
    const response = await catalogApi(
      new Request(`https://assembly.test/api/catalog${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers:
          body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      db.store,
      db,
      "owner",
      files,
    );
    return {
      status: response.status,
      value: (await response.json()) as Record<string, unknown>,
    };
  };
  const upload = async (b: CatalogBundle, activate = true) => {
    assert.equal(
      (await call("/import/start", { id: b.id, manifest: b.manifest })).status,
      200,
    );
    for (const source of b.manifest.sources) {
      const r = await catalogApi(
        new Request(
          `https://assembly.test/api/catalog/source?import=${b.id}&role=${source.role}`,
          { method: "POST", body: "test-source" },
        ),
        db.store,
        db,
        "owner",
        files,
      );
      assert.equal(r.status, 200);
    }
    for (const c of b.chunks)
      assert.equal(
        (await call("/import/chunk", { id: b.id, ...c.meta, data: c.data }))
          .status,
        200,
      );
    if (activate)
      assert.equal((await call("/import/activate", { id: b.id })).status, 200);
  };
  return { db, call, files, upload };
}

test("print areas wait for a machine for mixed extensions and never guess on conflicts", () => {
  const rules = catalogPrintSections([
    { machine: "УФ", printExtension: " CP " },
    { machine: "Xerox", printExtension: "cp" },
    { machine: "2-GO", printExtension: "CP" },
    { machine: "УФ-планшет", printExtension: "FP" },
    { machine: "DTF", printExtension: "fp" },
    { machine: "УФ белый", printExtension: "CPB" },
    { machine: "", printExtension: "UNKNOWN" },
    { machine: "УФ", printExtension: "#REF!" },
  ]);
  const area = (code:string, machine = "") => catalogSectionSuggestion(code, machine, rules).section;
  assert.deepEqual(rules.map(row=>row.extension), ["CP", "CPB", "FP", "X"]);
  assert.equal(area("CP"), "");
  assert.equal(area("cp", "УФ"), "Рулонная печать");
  assert.equal(area(" CP ", "Xerox"), "Бокс");
  assert.equal(area("fp"), "Бокс");
  assert.equal(area("cpb"), "Рулонная печать");
  assert.equal(area("CPB", "Xerox"), "");
  assert.equal(area("FP", "УФ"), "");
  assert.equal(area("FP", "незнакомый станок"), "");
  assert.equal(area("X"), "Бокс");
  assert.equal(area("X", "DTF"), "");
  assert.equal(area("NEW"), "");
  assert.equal(area("NEW", "2-GO"), "Рулонная печать");
  assert.equal(area("", "XEROX"), "");
});

test("catalog filters effective print extensions before pagination and respects other filters", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  function product(sku: string, fields: Partial<CatalogEntry> = {}): CatalogEntry {
    const row = { ...entry(), ...fields, sku };
    return { ...row, id: JSON.stringify([row.market, row.store, sku]), aliases: fields.aliases ?? [sku] };
  }
  await c.upload(await bundle([
    ...Array.from({ length: 31 }, (_, i) => product(`A-${i}`, { printExtension: "FP" })),
    product("SKU-LEGACY", { aliases: ["SKU-LEGACY", "OLD-KEY"] }),
    product("SKU-EXPLICIT", { printExtension: "U3", store: "2", machine: "XEROX" }),
    product("SKU-EMPTY", { printExtension: "" }),
  ]));
  c.db.sqlite.prepare("insert into av2_print_extensions (sku,extension) values (?,?),(?,?)")
    .run("OLD-KEY", "U3", "SKU-EMPTY", "FP");

  async function list(params: Record<string, string>) {
    const response = await catalogApi(
      new Request(`https://assembly.test/api/catalog?${new URLSearchParams(params)}`),
      c.db.store, c.db, "manager", c.files,
    );
    assert.equal(response.status, 200);
    return await response.json() as CatalogPage;
  }

  const filtered = await list({ printExtension: "U3", page: "4" });
  assert.equal(filtered.page, 0);
  assert.equal(filtered.total, 2);
  assert.deepEqual(filtered.items.map((row) => [row.sku, row.printExtension]), [
    ["SKU-EXPLICIT", "U3"], ["SKU-LEGACY", "U3"],
  ]);
  assert.deepEqual(filtered.printExtensions, ["FP", "U3"]);
  assert.deepEqual(filtered.machines, ["2-GO", "XEROX"]);
  const options = await c.call("/options");
  assert.equal(options.status, 200);
  assert.deepEqual(options.value.machines, filtered.machines);
  assert.deepEqual(options.value.printSections, [
    { extension: "FP", section: "Рулонная печать" },
    { extension: "U3", section: "" },
    { extension: "X", section: "Бокс" },
  ]);
  const scoped = await list({ printExtension: "U3", machine: "XEROX", store: "2", q: "EXPLICIT", missingLabel: "1" });
  assert.deepEqual(scoped.items.map((row) => row.sku), ["SKU-EXPLICIT"]);
  assert.deepEqual((await list({ printExtension: missingPrintExtension })).items.map((row) => row.sku), ["SKU-EMPTY"]);
});

test("grouped catalog keeps every marketplace and store identity across filters and pages", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  function product(sku: string, fields: Partial<CatalogEntry> = {}): CatalogEntry {
    const row = { ...entry(fields.market, fields.store), ...fields, sku };
    return { ...row, id: JSON.stringify([row.market, row.store, sku]), aliases: fields.aliases ?? [sku] };
  }
  const wb = product("MAIN.A1", { market: "WB", barcode: "1234567890123", wbExport: { id: "987654321", barcodes: ["5432109876543"] },
    printExtension: "X", machine: "XEROX" });
  const oz = product("MAIN.A1(OZ)", { barcode: "OZN1234567890", printExtension: undefined, machine: "XEROX" });
  const oz2 = product("MAIN.A1 (OZ)", { store: "2", barcode: "OZN2345678901", printExtension: "X", machine: "2-GO" });
  const literalWb = product("LITERAL(OZ)", { market: "WB" });
  const literalOz = product("LITERAL(OZ)", { market: "OZON" });
  const sameAliasNotSameProduct = product("OTHER", { market: "WB", aliases: ["MAIN.A1", "OTHER"] });
  const b = await bundle([
    ...Array.from({ length: 31 }, (_, i) => product(`A-${String(i).padStart(2, "0")}`)),
    wb, oz, oz2, literalWb, literalOz, sameAliasNotSameProduct,
  ]);
  await c.upload(b);
  c.db.sqlite.prepare("insert into av2_print_extensions (sku,extension) values (?,?)").run(oz.sku, "X");

  async function grouped(params: Record<string, string> = {}) {
    const r = await c.call("?" + new URLSearchParams({ grouped: "1", ...params }));
    assert.equal(r.status, 200, JSON.stringify(r.value));
    return r.value as unknown as CatalogGroupedPage;
  }
  const page = await grouped();
  assert.equal(page.total, 35);
  assert.equal(page.memberTotal, 37);
  assert.equal(page.items.length, 30);
  assert.equal(page.filtersIncluded, true);
  const withoutOptions = await grouped({ catalogOptions: "0" });
  assert.equal(withoutOptions.filtersIncluded, false);
  assert.deepEqual(withoutOptions.items, page.items);
  assert.equal(withoutOptions.total, page.total);
  assert.equal(withoutOptions.memberTotal, page.memberTotal);
  assert.deepEqual(withoutOptions.machines, []);
  assert.deepEqual(withoutOptions.printExtensions, []);
  const last = await grouped({ page: "997" });
  assert.equal(last.page, 1);
  assert.equal(last.items.length, 5);
  assert.equal(new Set([...page.items, ...last.items].map(r => r.family.baseSku)).size, 35);

  const scoped = await grouped({ q: oz2.barcode, market: "OZON", store: "2", printExtension: "X" });
  assert.equal(scoped.total, 1);
  assert.equal(scoped.memberTotal, 3);
  const family = scoped.items[0].family;
  assert.equal(family.baseSku, wb.sku);
  assert.deepEqual(family.members.map(member => [member.market, member.store]), [["WB", "1"], ["OZON", "1"], ["OZON", "2"]]);
  assert.deepEqual(new Set(family.members.map(member => member.id)), new Set([wb.id, oz.id, oz2.id]));
  assert.equal(family.members.find(member => member.id === oz.id)?.printExtension, "X");
  assert.ok(family.conflicts.some(conflict => conflict.field === "machine"));
  assert.ok(!family.conflicts.some(conflict => conflict.field === "printExtension" || conflict.field === "barcode"));
  assert.equal((await grouped({ q: "987654321" })).items[0].family.members.length, 3);
  assert.equal((await grouped({ q: "5432109876543", missingLabel: "1" })).items[0].family.members.length, 3);
  assert.deepEqual((await grouped({ q: "main.a1" })).items.map(item => item.family.baseSku), ["MAIN.A1", "OTHER"]);
  assert.equal((await grouped({ q: "MAIN.A1", market: "OZON", review: "1", missingLabel: "1" })).memberTotal, 3);
  assert.equal((await grouped({ q: "UNAVAILABLE.ARTICLE", page: "999" })).total, 0);
  assert.equal((await grouped({ review: "1", q: wb.sku, market: "WB" })).items[0].family.baseSku, wb.sku);

  const detail = await c.call("/family?" + new URLSearchParams({ import: b.id, id: oz.id }));
  assert.equal(detail.status, 200, JSON.stringify(detail.value));
  const familyDetail = detail.value as unknown as CatalogFamilyDetail;
  assert.equal(familyDetail.members.length, 3);
  assert.deepEqual(new Set(familyDetail.members.map(member => member.id)), new Set([wb.id, oz.id, oz2.id]));
  assert.equal(familyDetail.members.find(member => member.id === oz.id)?.barcode, oz.barcode);
  const literal = await c.call("/family?" + new URLSearchParams({ import: b.id, id: literalWb.id }));
  assert.equal(literal.status, 200);
  assert.deepEqual((literal.value as unknown as CatalogFamilyDetail).members.map(member => member.id), [literalWb.id]);
  const normal = await c.call("?" + new URLSearchParams({ market: "OZON", store: "2", q: oz2.barcode }));
  assert.equal(normal.status, 200);
  const old = normal.value as unknown as CatalogPage;
  assert.equal(old.total, 1);
  assert.equal(old.items[0].id, oz2.id);

  let layoutRequests = 0;
  const layoutCatalog = { async fetch(request: Request) {
    layoutRequests++;
    const body = await request.json() as { rows: { article: string; extension: string }[] };
    return Response.json({ ok: true, rows: body.rows.map(row => ({ ...row, rollMultiple: 42 })) });
  } };
  const withLayout = async (path: string) => catalogApi(
    new Request("https://assembly.test/api/catalog" + path),
    c.db.store, c.db, "owner", c.files, undefined, layoutCatalog,
  );
  const groupedWithLayout = await withLayout("?grouped=1&q=MAIN.A1");
  assert.equal(groupedWithLayout.status, 200);
  assert.equal(layoutRequests, 0, "group listing does not wait on a remote layout service");
  const groupedBody = await groupedWithLayout.json() as CatalogGroupedPage;
  assert.equal(groupedBody.items.find(item => item.family.baseSku === wb.sku)?.family.members[0].rollMultiplicity, "15");
  const storedFamily = await withLayout("/family?" + new URLSearchParams({ import: b.id, base: wb.sku, stored: "1" }));
  assert.equal(storedFamily.status, 200);
  const stored = await storedFamily.json() as CatalogFamilyDetail;
  assert.equal(stored.layoutPending, true);
  assert.equal(layoutRequests, 0, "opening saved family fields must not wait on layout lookup");
  assert.deepEqual(stored.members.map(member => member.id), familyDetail.members.map(member => member.id));
  assert.equal(stored.members.find(member => member.id === wb.id)?.rollMultiplicity, "15");
  const detailedWithLayout = await withLayout("/family?" + new URLSearchParams({ import: b.id, id: oz.id }));
  assert.equal(detailedWithLayout.status, 200);
  assert.equal(layoutRequests, 1);
  const detailedBody = await detailedWithLayout.json() as CatalogFamilyDetail;
  assert.equal(detailedBody.members[0].rollMultiplicity, "42");
  assert.equal(detailedBody.members[0].storedLayoutMultiplicities?.rollMultiplicity, "15");
  const legacyWithLayout = await withLayout("?q=MAIN.A1");
  assert.equal(legacyWithLayout.status, 200);
  assert.equal(layoutRequests, 2, "legacy list callers continue to receive layout data");
});

test("route review is read-only and saves exact current print decisions with the card audit", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const product = { ...entry(), printExtension: "CBI" };
  const otherStore = { ...entry("OZON", "2"), printExtension: "CBI" };
  const catalog = await bundle([product, otherStore]);
  await c.upload(catalog);
  const beforeRevision = await c.db.revision();
  const draft = { machine: "XEROX", printExtension: "X", rollMultiplicity: "15", xeroxMultiplicity: "8", sheetsPerUnit: "2" };
  const common = { from: "roll", to: "box", fromCode: "CBI", toCode: "X" };
  const supply = { ...common, id: '["supply","roll:1","row-a"]', kind: "supply", name: "Поставка",
    sourceSupplyId: "roll:1", sourceRowId: "row-a", targetSupplyId: "box:1", quantity: 101,
    step: 4, lower: 100, upper: 104, multiplicity: 8, sheetsPerUnit: 2 };
  const stock = { ...common, id: '["stock","roll-stock:1","row-b"]', kind: "stock", name: "Запасы",
    sourceSupplyId: "roll-stock:1", sourceRowId: "row-b", sourceRawUid: "uid-b", targetSupplyId: "box-stock:2",
    quantity: 200, sourceRevision: 17, step: 4, multiplicity: 8, sheetsPerUnit: 2 };
  const blocked = { ...common, id: '["stock","roll-stock:1","uid-c"]', kind: "stock", name: "Запасы",
    sourceSupplyId: "roll-stock:1", sourceRowId: "uid-c", quantity: 8, blocked: "printing_started" };
  let sourceRevision = 3;
  let previewCalls = 0;
  const services: CatalogRouteReviewServices = { fetcher: { async fetch(request) {
    assert.equal(request.url, "https://ritm-catalog-route.internal/preview");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    assert.deepEqual(await request.json(), { sku: product.sku, market: product.market, store: product.store,
      before: { machine: "2-GO", printExtension: "CBI" }, after: draft });
    previewCalls++;
    return Response.json({ status: "ready", rows: [{ ...supply, sourceRevision }, stock, blocked] });
  } } };
  const previewRequest = (revision = 0) => new Request("https://assembly.test/api/catalog/route-preview", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: product.id, expectedRevision: revision, draft }),
  });
  const preview = (actor = "owner", revision = 0) => catalogApi(previewRequest(revision), c.db.store, c.db, actor,
    undefined, undefined, undefined, services);
  assert.equal((await preview("")).status, 401);
  assert.deepEqual(await (await catalogApi(previewRequest(), c.db.store, c.db, "owner")).json(), { status: "unavailable" });
  assert.equal((await preview("owner", 42)).status, 409);
  assert.equal(previewCalls, 0);
  const current = await (await preview()).json();
  assert.match(current.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(current.rows.map((row: { id: string }) => row.id), [supply.id, stock.id, blocked.id]);
  assert.equal(await c.db.revision(), beforeRevision);

  const db = createDatabase(c.db.store, undefined, services);
  const payload = { id: product.id, revision: 0, importId: catalog.id, product: { ...product, ...draft } };
  const choices = [{ id: supply.id, quantity: 104 }, { id: stock.id, quantity: 200 }];
  const save = (token = current.token, selected = choices, key = crypto.randomUUID(), actor = "owner") =>
    db.command("catalog.save", { ...payload, routeConfirmation: { token, choices: selected } }, key, actor);
  await assert.rejects(() => db.command("catalog.save", payload, crypto.randomUUID(), "owner"), /Проверьте поставки и запасы/);
  await assert.rejects(() => save(current.token, [{ ...choices[0], quantity: 105 }, choices[1]]), /кратность/);
  await assert.rejects(() => save(current.token, [choices[0], { id: blocked.id, quantity: 8 }]), /недоступно/);
  await assert.rejects(() => save(current.token, choices, crypto.randomUUID(), "other-actor"), /Список заданий изменился/);
  sourceRevision++;
  await assert.rejects(() => save(), /Список заданий изменился/);
  assert.equal(await c.db.revision(), beforeRevision);
  const refreshed = await (await preview()).json();
  const key = crypto.randomUUID();
  const result = await save(refreshed.token, choices, key);
  const afterSavePreviewCalls = previewCalls;
  assert.equal(result.revision, 1);
  assert.deepEqual(await save(refreshed.token, choices, key), result);
  assert.equal(previewCalls, afterSavePreviewCalls);
  assert.equal((await preview()).status, 409);
  assert.equal((await catalogDetail(c.db.store, catalog.id, otherStore.id))?.printExtension, "CBI");
  const feed = await catalogRouteChanges(new Request("https://assembly.test/api/ritm/catalog-route-changes", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cursor: null }),
  }), c.db.store);
  const { changes } = await feed.json();
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].routeConfirmation, { token: refreshed.token, choices: [
    { ...common, id: supply.id, kind: "supply", sourceSupplyId: supply.sourceSupplyId, sourceRowId: supply.sourceRowId,
      sourceRevision, targetSupplyId: supply.targetSupplyId, originalQuantity: 101, quantity: 104 },
    { ...common, id: stock.id, kind: "stock", sourceSupplyId: stock.sourceSupplyId, sourceRowId: stock.sourceRowId,
      sourceRawUid: stock.sourceRawUid, sourceRevision: stock.sourceRevision, targetSupplyId: stock.targetSupplyId,
      originalQuantity: 200, quantity: 200 },
  ] });
});

test("reapply uses the saved route, validates selected quantities and publishes immutable retry-safe decisions", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const product = { ...entry(), printExtension: "CBI", rollMultiplicity: "" };
  const catalog = await bundle([product]);
  await c.upload(catalog);
  const catalogRevision = await c.db.revision();
  const moved = { id: '["supply","box:1","row-a"]', kind: "supply", name: "Поставка",
    sourceSupplyId: "box:1", sourceRowId: "row-a", targetSupplyId: "roll:1",
    from: "box", to: "roll", fromMachine: "XEROX", fromCode: "X", toCode: "CBI",
    quantity: 10, step: 6, lower: 6, upper: 12, multiplicity: 6, sheetsPerUnit: 1 };
  const adjusted = { id: '["supply","roll:2","row-b"]', kind: "supply", name: "Другая поставка",
    sourceSupplyId: "roll:2", sourceRowId: "row-b", targetSupplyId: "roll:2",
    from: "roll", to: "roll", fromMachine: "2-GO", fromCode: "CBI", toCode: "CBI",
    quantity: 12, step: 6, multiplicity: 6, sheetsPerUnit: 1, sourceRevision: 7 };
  const unselected = { ...adjusted, id: '["supply","roll:2","row-c"]', sourceRowId: "row-c" };
  let sourceRevision = 0;
  let calls = 0;
  const services: CatalogRouteReviewServices = {
    layouts: { async fetch() { return Response.json({ ok: true, rows: [{ article: product.sku, extension: "CBI", rollMultiple: 6 }] }); } },
    fetcher: { async fetch(request) {
      assert.deepEqual(await request.json(), { sku: product.sku, market: product.market, store: product.store,
        before: { machine: "2-GO", printExtension: "CBI" }, after: {
          machine: "2-GO", printExtension: "CBI", rollMultiplicity: "6",
          xeroxMultiplicity: product.xeroxMultiplicity, sheetsPerUnit: product.sheetsPerUnit,
        }, reapply: true });
      calls++;
      return Response.json({ status: "ready", rows: [{ ...moved, sourceRevision }, adjusted, unselected] });
    } },
  };
  const invoke = (path: string, input?: unknown, service = services, actor = "manager") => catalogApi(
    new Request(`https://assembly.test/api/catalog/${path}`, input === undefined ? undefined : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }), c.db.store, c.db, actor, undefined, undefined, undefined, service);
  const card = { id: product.id, expectedRevision: 0 };
  const preview = async () => (await invoke("route-preview", { ...card, reapply: true })).json();
  const first = await preview();
  assert.equal(first.status, "ready");
  assert.equal(first.rows[0].fromMachine, "XEROX");
  assert.equal((await (await invoke("options")).json()).routeReapply, true);
  assert.equal((await c.call("/options")).value.routeReapply, undefined);
  const choices = [{ id: moved.id, quantity: 12 }, { id: adjusted.id, quantity: 18 }];
  const apply = (token: string, edits = choices, actor = "manager") =>
    invoke("route-reapply", { ...card, token, choices: edits }, services, actor);
  assert.equal((await apply(first.token, [], "manager")).status, 409);
  assert.equal((await apply(first.token, [{ ...choices[0], quantity: 10 }])).status, 409);
  assert.equal((await apply(first.token, [{ ...choices[1], quantity: 12 }])).status, 409);
  assert.equal((await apply(first.token, choices, "other-manager")).status, 409);
  sourceRevision++;
  assert.equal((await apply(first.token)).status, 409);
  const refreshed = await preview();
  const [submitted, duplicate] = await Promise.all([apply(refreshed.token), apply(refreshed.token, [...choices].reverse())]);
  assert.deepEqual(await submitted.json(), { status: "submitted", count: 2 });
  assert.deepEqual(await duplicate.json(), { status: "submitted", count: 2 });
  assert.equal(await c.db.revision(), catalogRevision);
  const saved = await catalogDetail(c.db.store, catalog.id, product.id);
  assert.equal(saved?.printExtension, product.printExtension);
  assert.equal(saved?.machine, product.machine);
  assert.equal(saved?.rollMultiplicity, product.rollMultiplicity);
  const afterSubmitCalls = calls;
  assert.equal((await apply(refreshed.token)).status, 200);
  assert.equal(calls, afterSubmitCalls);
  const page = async (cursor: string | null) => (await catalogRouteChanges(new Request(
    "https://assembly.test/api/ritm/catalog-route-changes", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cursor, limit: 1 }),
    }), c.db.store)).json();
  const firstPage = await page(null);
  const secondPage = await page(firstPage.nextCursor);
  assert.equal(firstPage.hasMore, true);
  assert.equal(secondPage.hasMore, false);
  assert.equal((await page(secondPage.nextCursor)).changes.length, 0);
  const changes = [...firstPage.changes, ...secondPage.changes];
  assert.deepEqual(changes.map(change => [change.reapply, change.revision, change.currentRevision,
    change.before.machine, change.after.machine, change.routeConfirmation.choices[0].quantity]),
  [[true, 0, 0, "XEROX", "2-GO", 12], [true, 0, 0, "2-GO", "2-GO", 18]]);
  assert.equal(changes[0].routeConfirmation.choices[0].originalQuantity, 10);
  assert.equal(changes[0].routeConfirmation.choices[0].sourceRevision, 1);
});

function intakePng() {
  const chunk = (name: string, data: Buffer = Buffer.alloc(0)) => {
    const body = Buffer.concat([Buffer.from(name, "ascii"), data]);
    const result = Buffer.alloc(body.length + 8);
    result.writeUInt32BE(data.length);
    result.set(body, 4);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
    }
    result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 4 + body.length);
    return result;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(696);
  ihdr.writeUInt32BE(480, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc(697 * 480))), chunk("IEND"),
  ]);
}

test("Аркадий готовит карточку WB по точному артикулу и подтверждает её с файлами одной записью", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.upload(await bundle([
    { ...entry("WB", "1"), packaging: "20 × 20", name: "Проверенный товар" },
    { ...entry("OZON", "2"), name: "Чужой маркетплейс" },
  ]));
  const revision = await c.db.revision();
  const invoke = (body: unknown, actor = "ritm-service", files: FileStore | undefined = c.files) =>
    arkadyWbIntakeApi(new Request("https://assembly.test" + arkadyWbIntakePath, {
      method: "POST", body: JSON.stringify(body),
    }), c.db.store, c.db, actor, files);
  const draft = { store: "2", barcode: "0098765432100", article: "sku-a" };
  assert.equal((await invoke({ action: "prepare", draft }, "owner")).status, 403);
  const prepared = await invoke({ action: "prepare", draft });
  assert.equal(prepared.status, 200);
  const preview = await prepared.json();
  assert.equal(preview.mode, "create");
  assert.equal(preview.source, "same-article");
  assert.deepEqual(preview.draft, { article: "SKU-A", name: "Проверенный товар", packaging: "20 × 20",
    store: "2", barcode: "0098765432100" });
  assert.deepEqual(preview.missing, []);
  assert.equal(await c.db.revision(), revision);
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_catalog_media").get()?.n, 0);
  const image = intakePng();
  const photo = { filename: "photo.png", mimeType: "image/png", content: image.toString("base64") };
  const label = { ...photo, filename: "wb-label.png" };
  const confirm = { action: "confirm", draft: { ...draft, photo, label }, approvedBy: "owner-1",
    approvalId: crypto.randomUUID(), fingerprint: preview.fingerprint };
  assert.equal((await invoke({ ...confirm, draft: { ...draft, photo: { ...photo, mimeType: "image/jpeg" } } })).status, 400);
  assert.equal((await invoke({ ...confirm, draft: { ...draft, name: "Новое название" } })).status, 409);
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_catalog_media").get()?.n, 0);
  const [first, replay] = await Promise.all([invoke(confirm), invoke(confirm)]);
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(replay.status, 200, await replay.clone().text());
  const saved = await first.json();
  assert.deepEqual(await replay.json(), saved);
  assert.equal(saved.entryId, JSON.stringify(["WB", "2", "SKU-A"]));
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()?.n, 1);
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_catalog_media").get()?.n, 1);
  assert.equal((await invoke({ ...confirm, approvedBy: "owner-2" })).status, 409);
  assert.equal((await invoke({ ...confirm, draft: { ...draft, label } })).status, 409);
  const checked = await (await invoke({ action: "prepare", draft: { store: draft.store, barcode: draft.barcode } })).json();
  assert.equal(checked.mode, "update");
  assert.equal(checked.hasPhoto, true);
  assert.equal(checked.hasLabel, true);
  const media = await catalogApi(new Request(`https://assembly.test/api/catalog/media?sha256=${await digest(image)}`),
    c.db.store, c.db, "owner", c.files);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), image);
  assert.equal((await invoke({ action: "prepare", draft: { ...draft, article: "SKU-X" } })).status, 409);
  const packagingDraft = { ...draft, packaging: "30 × 20" };
  const packaging = await (await invoke({ action: "prepare", draft: packagingDraft })).json();
  assert.equal((await invoke({ action: "confirm", draft: packagingDraft, approvedBy: "owner-1",
    approvalId: crypto.randomUUID(), fingerprint: packaging.fingerprint })).status, 409);
});

test("переход Аркадия по штрихкоду открывает ровно одну карточку в заданном магазине", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const barcode = "0012345678901";
  const wb = entry("WB", "2");
  assert.equal((await c.call(`/entry?market=WB&store=2&barcode=${barcode}`)).status, 409);
  const ozonCode = "OZN1234567890";
  const ozonCard = { ...entry("OZON", "1"), barcode: ozonCode };
  const data = await bundle([entry("OZON", "2"), ozonCard, wb]);
  await c.upload(data);
  const before = await c.db.revision();
  const exact = await c.call(`/entry?market=WB&store=2&barcode=${barcode}`);
  assert.equal(exact.status, 200);
  assert.equal(exact.value.status, "found");
  assert.deepEqual(exact.value.entry, { ...wb, importId: data.id, photo: null,
    photoUrl: null, kindCorrection: "", printExtension: "" });
  assert.deepEqual((await c.call(`/entry?market=WB&store=1&barcode=${barcode}`)).value,
    { status: "missing", importId: data.id });
  const ozon = await c.call(`/entry?market=OZON&store=2&barcode=${barcode}`);
  assert.equal((ozon.value.entry as CatalogEntry).id, entry("OZON", "2").id);
  const prefixed = await c.call(`/entry?market=OZON&store=1&barcode=${ozonCode}`);
  assert.equal((prefixed.value.entry as CatalogEntry).id, ozonCard.id);
  assert.equal((await c.call(`/entry?market=WB&store=1&barcode=${ozonCode}`)).status, 400);
  assert.equal((await c.call(`/entry?market=WB&barcode=${barcode}`)).status, 400);
  assert.equal((await c.call("/entry?market=WB&store=2&barcode=123456+789")).status, 400);
  assert.equal((await c.call(`/entry?market=unsupported&store=2&barcode=${barcode}`)).status, 400);
  assert.equal((await c.call(`/entry?market=WB&store=2&barcode=${barcode.slice(2)}`)).value.status, "missing");
  assert.equal(await c.db.revision(), before);
  const duplicate = { ...wb, id: JSON.stringify(["WB", "2", "SKU-B"]), sku: "SKU-B", aliases: ["SKU-B"] };
  await c.upload(await bundle([wb, duplicate]));
  assert.equal((await c.call(`/entry?market=WB&store=2&barcode=${barcode}`)).status, 409);
});

test("подтверждение черновика Аркадия сохраняет один товар на магазин при одновременной записи", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const data = await bundle([entry("OZON", "1")]);
  await c.upload(data);
  const barcode = "0012345678901";
  const save = (sku: string, shop = "2") => c.db.command("catalog.save", {
    create: true, revision: 0, importId: data.id, barcodeHandoff: true,
    product: { ...entry("WB", shop), sku, aliases: [sku], barcode },
  }, crypto.randomUUID(), "owner");
  const results = await Promise.allSettled([save("SKU-C"), save("SKU-D")]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.match(String(rejected.reason), /штрихкодом уже есть/);
  const exact = await c.call(`/entry?market=WB&store=2&barcode=${barcode}`);
  assert.equal(exact.value.status, "found");
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()?.n, 1);
  await save("SKU-E", "1");
  assert.equal((await c.call(`/entry?market=WB&store=1&barcode=${barcode}`)).value.status, "found");
  await c.upload(await bundle([entry("WB", "1")]));
  await assert.rejects(save("SKU-STALE"), /Версия справочника изменилась/);
});

test("ссылка из отгрузки открывает карточку по артикулу, магазину и маркетплейсу", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const entries = [entry("WB", "1"), entry("WB", "2"), entry("OZON", "2")];
  await c.upload(await bundle(entries));
  for (const original of entries) {
    const sku = original.market === "OZON" ? "SKU-A(OZ)" : "EXPLICIT-ALIAS";
    const result = await c.call("/entry?" + new URLSearchParams({ sku, market: original.market, store: original.store }));
    assert.equal(result.status, 200);
    assert.equal(result.value.id, original.id);
  }
  assert.equal((await c.call("/entry?sku=SKU-A&market=OZON&store=1")).status, 404);
  assert.equal((await c.call("/entry?sku=SKU-A&market=WB")).status, 409);
});

test("suggests exact article families and finds templates beyond the first page", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const card = (sku: string, market: "WB"|"OZON" = "OZON", store = "1"): CatalogEntry => ({
    ...entry(market,store), id:JSON.stringify([market,store,sku]), sku, aliases:[sku],
  });
  const target = card("CT0001.A7431");
  const source = card("CT0001.A5589");
  const distant = card("CT0001.Z9999","WB","2");
  const wrongFamily = card("CT00010.A5589");
  const entries = [source,target,distant,wrongFamily,
    ...Array.from({length:31},(_,i)=>card(`CT0001.P${String(i).padStart(2,"0")}`))];
  await c.upload(await bundle(entries));
  const query = "/fill?market=OZON&store=1&family=1&sku=ct0001.a7431";
  const first = await c.call(query);
  assert.equal(first.status,200);
  assert.equal(first.value.hasMore,true);
  const rows = first.value.cards as {sku:string;id:string;barcode?:string}[];
  assert.equal(rows[0].id,source.id);
  assert.equal(rows.length,30);
  assert.ok(rows.every(row=>row.sku.startsWith("CT0001.") && row.sku!==target.sku && row.barcode===undefined));
  const filtered = await c.call(query + "&q=z9999");
  assert.equal(filtered.value.hasMore,false);
  assert.deepEqual((filtered.value.cards as {id:string}[]).map(row=>row.id),[distant.id]);
  const exact = await c.call(query.replace("&family=1",""));
  assert.deepEqual((exact.value.cards as {id:string}[]).map(row=>row.id),[target.id]);
});

test("saved-card templates keep marketplace variants and filter empty production fields before the limit", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const card = (sku: string, market: "WB"|"OZON" = "OZON", store = "1"): CatalogEntry => ({
    ...entry(market,store), id:JSON.stringify([market,store,sku]), sku, aliases:[sku],
  });
  const blank = (sku: string): CatalogEntry => ({
    ...card(sku), kind:"", machine:"", printExtension:"", packaging:"", size:"", sheetsPerUnit:"", printFolder:"",
    catalogDepartment:"", boxType:"", unitsPerBox:null, capacitySource:"review", rollMultiplicity:"", xeroxMultiplicity:"",
  });
  const target = card("CT0001.A7431(OZ)");
  const sameMarket = card(target.sku,"OZON","2");
  const sameSku = card("CT0001.A7431","WB","1");
  const packaging = { ...blank("CT0001.Z8000"), packaging:"П.17х22" };
  const overlay = blank("CT0001.Z9000");
  const extension = { ...blank("CT0001.Z9999"), printExtension:undefined };
  const blanks = Array.from({length:36},(_,index) => blank(`CT0001.A${String(index).padStart(3,"0")}`));
  const bad = { ...blank("CT0001.A301"), machine:"#REF!", kind:"#N/A", sheetsPerUnit:"0",
    rollMultiplicity:"1,2.3", xeroxMultiplicity:"#VALUE!", packaging:"\t\n \u00a0" };
  const data = await bundle([target,sameMarket,sameSku,packaging,overlay,extension,...blanks,bad,card("CT00010.Z9000")]);
  await c.upload(data);
  await c.db.command("catalog.save",{id:overlay.id,create:false,revision:0,importId:data.id,
    product:{...overlay,packaging:"П.20х30",name:"Упаковка из правки"}},crypto.randomUUID(),"owner");
  c.db.sqlite.prepare("insert into av2_print_extensions(sku,extension) values(?,?)").run(extension.sku,"X");
  const before = await c.db.revision();
  const query = "/fill?" + new URLSearchParams({ family:"1", production:"1", exclude:target.id,
    sku:target.sku, market:target.market, store:target.store });
  const result = await c.call(query);
  assert.equal(result.status,200);
  assert.equal(result.value.hasMore,false);
  assert.deepEqual((result.value.cards as {id:string; name:string}[]).map(row=>row.id),
    [sameMarket.id,sameSku.id,packaging.id,overlay.id,extension.id]);
  const search = await c.call(query + "&q=" + encodeURIComponent("Упаковка из правки"));
  assert.deepEqual(search.value.cards,[{ id:overlay.id,sku:overlay.sku,market:"OZON",store:"1",name:"Упаковка из правки" }]);
  const old = await c.call(query.replace("&production=1",""));
  assert.equal(old.value.hasMore,true);
  assert.equal((old.value.cards as {id:string}[])[0].id,blanks[0].id);
  assert.equal(await c.db.revision(),before);
});

test("вместимость: конфликт остаётся null; подтверждение 700 относится только к конкретному OZON", () => {
  const raw = {
    article: "SS0031.A7484(OZ)",
    store: "1",
    unitsPerBoxNumber: "700",
    unitsPerBoxText: "550 М",
    boxType: "М",
  };
  assert.deepEqual(capacity(raw, "OZON"), {
    value: 700,
    source: "user",
    conflict: false,
  });
  assert.equal(capacity(raw, "WB").value, null);
  assert.equal(capacity({ ...raw, store: "2" }, "OZON").value, null);
  assert.equal(capacity({ ...raw, article: "OTHER" }, "OZON").value, null);
  assert.equal(
    capacity({ ...raw, article: "OTHER", unitsPerBoxText: "700М" }, "OZON")
      .value,
    700,
  );
});
test("Excel cached values, identifiers and safe photo domains", () => {
  assert.equal(cellText(2.037267056639e12), "2037267056639");
  assert.equal(cellText("0012345"), "0012345");
  assert.equal(cellText({ formula: "UNKNOWN()", result: 700 }), "700");
  assert.equal(cellText({ error: "#N/A" }), "#N/A");
  assert.equal(
    photoAllowed(
      "https://basket-23.wbbasket.ru/vol4099/part409941/409941190/images/big/1.webp",
    ),
    true,
  );
  for (const url of [
    "http://basket-1.wbbasket.ru/vol1/part1/1/images/1.webp",
    "https://basket-1.wbbasket.ru.evil.test/vol1/part1/1/images/1.webp",
    "https://127.0.0.1/1.png",
    "https://basket-1.wbbasket.ru/private",
  ])
    assert.equal(photoAllowed(url), false);
});
test("полный Excel parser различает два столбца Артикул и сохраняет дубликаты и ошибки", async () => {
  const base = new ExcelJS.Workbook();
  for (const market of ["WB", "OZON"] as const) {
    const s = base.addWorksheet(market);
    s.addRow(
      market === "WB"
        ? [
            "Артикул",
            "Артикул (oz)",
            "Баркод",
            "Баркод (OZ)",
            "Название",
            "Вид",
            "Вид товара",
            "Папка печати",
            "Кто печатает",
            "Кол-во листов",
            "Размер",
            "Упаковка",
            "Вид станка по умолчанию",
            "Тип короба",
            "Кол-во вида",
            "В коробке",
            "Кратность рулонная",
            "Кратность Xerox",
            "фото",
            "магазин",
          ]
        : [
            "Артикул",
            "Артикул",
            "Наименование",
            "Баркод",
            "Вид",
            "Кол-во листов",
            "Размер",
            "Упаковка",
            "Вид товара",
            "Папка печати",
            "Тип короба",
            "Кол-во вида",
            "В коробке",
            "фото",
            "станок",
            "магазин",
            "Кратность рулонная",
            "Кратность Xerox",
          ],
    );
    if (market === "WB") {
      s.addRow([
        "WB-A",
        "OZ-A",
        "001234",
        "",
        "#N/A",
        "Наклейки",
        "Наклейки",
        "Порезка",
        "Цех",
        1,
        "A5",
        "П.17х22",
        "2-GO",
        "М",
        100,
        "100 М",
        15,
        "",
        "",
        "1",
      ]);
      s.addRow([
        "WB-A",
        "OZ-A",
        "001234",
        "",
        "#N/A",
        "Наклейки",
        "Наклейки",
        "Порезка",
        "Цех",
        1,
        "A5",
        "П.17х22",
        "2-GO",
        "М",
        200,
        "200 М",
        15,
        "",
        "",
        "1",
      ]);
    } else
      s.addRow([
        "OZ-A",
        "WB-A",
        "Товар",
        "OZN123",
        "Наклейки",
        1,
        "A5",
        "П.17х22",
        "Наклейки",
        "Порезка",
        "М",
        300,
        "300 М",
        "",
        "2-GO",
        "1",
        15,
        "",
      ]);
  }
  const pictures = new ExcelJS.Workbook();
  const p = pictures.addWorksheet("Фото");
  p.addRow(["Артикул", "Магазин", "Ссылки на фото", "ссылка"]);
  const image = "https://basket-1.wbbasket.ru/vol1/part1/1/images/big/1.webp";
  p.addRow(["WB-A", 1, image, image]);
  const parsed = await parseCatalog(
    { name: "base.xlsx", bytes: new Uint8Array(await base.xlsx.writeBuffer()) },
    {
      name: "photos.xlsx",
      bytes: new Uint8Array(await pictures.xlsx.writeBuffer()),
    },
  );
  const entries = parsed.chunks
    .filter((c) => c.meta.kind === "entries")
    .flatMap((c) => JSON.parse(c.data)) as CatalogEntry[];
  assert.equal(entries.length, 2);
  const wb = entries.find((e) => e.market === "WB")!;
  const oz = entries.find((e) => e.market === "OZON")!;
  assert.equal(wb.rows.length, 2);
  assert.equal(wb.unitsPerBox, null);
  assert.equal(wb.name, "");
  assert.equal(wb.barcode, "001234");
  assert.equal(oz.unitsPerBox, 300);
  assert.ok(oz.photoId);
  assert.ok(oz.aliases.includes("WB-A"));
});
test("пакеты повторяемы, повреждённый пакет отклоняется, включение только полного импорта", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const b = await bundle([entry()]);
  await c.upload(b, false);
  const chunk = b.chunks[0];
  assert.equal(
    (
      await c.call("/import/chunk", {
        id: b.id,
        ...chunk.meta,
        data: chunk.data,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await c.call("/import/chunk", {
        id: b.id,
        ...chunk.meta,
        data: chunk.data + " ",
      })
    ).status,
    409,
  );
  assert.equal((await c.call("")).value.total, 0);
  assert.equal((await c.call("/import/activate", { id: b.id })).status, 200);
  assert.equal((await c.call("")).value.total, 1);
  const rev = await c.db.revision();
  await c.call("/import/activate", { id: b.id });
  assert.equal(await c.db.revision(), rev);
  const incomplete = await bundle([entry("WB")]);
  await c.call("/import/start", {
    id: incomplete.id,
    manifest: incomplete.manifest,
  });
  assert.equal(
    (await c.call("/import/activate", { id: incomplete.id })).status,
    409,
  );
  assert.equal((await c.call("")).value.total, 1);
});
test("рынок и магазин изолированы; старая версия RITM и нормы вложений неизменны после обновления каталога", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const photo: CatalogPhoto = {
    id: '["SKU-A","1"]',
    sku: "SKU-A",
    store: "1",
    primary: "https://basket-1.wbbasket.ru/vol1/part1/1/images/big/1.webp",
    urls: ["https://basket-1.wbbasket.ru/vol1/part1/1/images/big/1.webp"],
    sources: [],
  };
  const first = await bundle(
    [
      { ...entry(), photoId: photo.id },
      entry("WB", "1", 200),
      entry("OZON", "2", 300),
    ],
    [photo],
  );
  await c.upload(first);
  const source: SupplyImport = {
    ...fixture,
    externalId: "TEST-CATALOG-SUPPLY",
    store: "1",
    positions: [
      {
        ...fixture.positions[0],
        externalId: "TEST-CATALOG-POS",
        sku: "EXPLICIT-ALIAS",
        unitsPerBox: null,
      },
    ],
  };
  const cmd = (action: string, payload: Record<string, unknown>) =>
    c.db.command(action, payload, crypto.randomUUID(), "owner");
  await cmd("supply.import", source as unknown as Record<string, unknown>);
  await cmd("employee.create", { name: "Тест: Сборщик" });
  const snapshot = () => c.db.snapshot(null) as Promise<Snapshot>;
  let s = await snapshot();
  const p = s.positions[0];
  assert.equal(p.unitsPerBox, 100);
  assert.equal(p.department, source.positions[0].department);
  assert.equal(p.barcode, source.positions[0].barcode);
  assert.equal(p.catalog?.kind, "Наклейки");
  assert.equal(p.catalog?.photoId, photo.id);
  const carton = String(
    (await cmd("carton.create", { supplyId: s.selectedSupplyId })).cartonId,
  );
  await cmd("work.save", {
    positionId: p.id,
    employeeId: s.employees[0].id,
    operation: "packing",
    qty: 10,
    cartonId: carton,
  });
  const beforeCatalogChange = await snapshot();
  assert.equal(
    beforeCatalogChange.cartons[0].items[0].catalogImportId,
    first.id,
  );
  assert.equal(
    beforeCatalogChange.cartons[0].items[0].photoId,
    p.catalog?.photoId,
  );
  await c.upload(await bundle([entry("OZON", "1", 400)]));
  await cmd("supply.import", source as unknown as Record<string, unknown>);
  s = await snapshot();
  assert.equal(s.positions[0].id, p.id);
  assert.equal(s.positions[0].unitsPerBox, 100);
  assert.equal(s.positions[0].catalogImportId, first.id);
  assert.equal(s.cartons[0].items[0].unitsPerBox, 100);
  assert.equal(s.cartons[0].fill, 0.1);
  assert.equal(s.cartons[0].items[0].photoId, p.catalog?.photoId);
  // A new supply obtains the new version; source IDs, barcode and department remain authoritative.
  await cmd("supply.import", {
    ...source,
    externalId: "TEST-CATALOG-SUPPLY-2",
  });
  s = await snapshot();
  assert.equal(s.positions[0].unitsPerBox, 400);
  assert.equal(catalogKey(" explicit-alias "), "EXPLICIT-ALIAS");
});
test("неоднозначный alias не выбирает первую карточку, спорная норма не запрещает запись работы", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const a = entry("OZON", "1", null);
  const b = {
    ...entry(),
    id: JSON.stringify(["OZON", "1", "SKU-B"]),
    sku: "SKU-B",
    aliases: ["SKU-B", "EXPLICIT-ALIAS"],
  };
  await c.upload(await bundle([a, b]));
  const supply = {
    ...fixture,
    externalId: "TEST-CONFLICT",
    store: "1",
    positions: [
      {
        ...fixture.positions[0],
        externalId: "TEST-1",
        sku: "SKU-A",
        unitsPerBox: 700,
      },
      {
        ...fixture.positions[1],
        externalId: "TEST-2",
        sku: "EXPLICIT-ALIAS",
        unitsPerBox: null,
      },
    ],
  };
  const cmd = (action: string, payload: Record<string, unknown>) =>
    c.db.command(action, payload, crypto.randomUUID(), "owner");
  await cmd("supply.import", supply);
  await cmd("employee.create", { name: "Тест: Имя" });
  const s = (await c.db.snapshot(null)) as Snapshot;
  assert.ok(s.positions.every((p) => p.unitsPerBox === null));
  assert.equal(
    s.positions.find((p) => p.sku === "EXPLICIT-ALIAS")!.catalogImportId,
    null,
  );
  const p = s.positions.find((p) => p.sku === "SKU-A")!;
  await cmd("work.save", {
    positionId: p.id,
    employeeId: s.employees[0].id,
    operation: "packing",
    qty: 1,
  });
  const carton = String(
    (await cmd("carton.create", { supplyId: s.selectedSupplyId })).cartonId,
  );
  await assert.rejects(
    cmd("allocation.add", { positionId: p.id, cartonId: carton, qty: 1 }),
    /норм/,
  );
});
test("фотографии: только сохранённые CDN-ссылки; кэш ограничен; чужой origin и нет доступа отклоняются", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const url = "https://basket-1.wbbasket.ru/vol1/part1/1/images/big/1.webp";
  const photo: CatalogPhoto = {
    id: '["SKU-A","1"]',
    sku: "SKU-A",
    store: "1",
    primary: url,
    urls: [url],
    sources: [],
  };
  await c.upload(await bundle([{ ...entry(), photoId: photo.id }], [photo]));
  let fetches = 0;
  const remote = (async (input: RequestInfo | URL) => {
    assert.equal(input, url);
    fetches++;
    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { "Content-Type": "image/webp" },
    });
  }) as typeof fetch;
  const active = (await c.call("")).value.active as { id: string };
  const request = () =>
    new Request(
      `https://assembly.test/api/catalog/photo?import=${active.id}&id=${encodeURIComponent(photo.id)}`,
    );
  assert.equal(
    (await catalogApi(request(), c.db.store, c.db, "owner", c.files, remote))
      .status,
    200,
  );
  assert.equal(
    (await catalogApi(request(), c.db.store, c.db, "owner", c.files, remote))
      .status,
    200,
  );
  assert.equal(fetches, 1);
  c.db.sqlite.exec(
    "with recursive n(x) as (select 1 union all select x+1 from n where x<255) insert into av2_photo_cache(id) select 'test-slot-'||x from n",
  );
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_photo_cache").get()!.n,
    256,
  );
  const another: CatalogPhoto = {
    ...photo,
    id: '["SKU-B","1"]',
    sku: "SKU-B",
    primary: url.replace("1.webp", "2.webp"),
    urls: [url.replace("1.webp", "2.webp")],
  };
  const newer = await bundle([{ ...entry(), photoId: another.id }], [another]);
  await c.upload(newer);
  const newRequest = () =>
    new Request(
      `https://assembly.test/api/catalog/photo?import=${newer.id}&id=${encodeURIComponent(another.id)}`,
    );
  let uncachedFetches = 0;
  const uncachedRemote = (async () => {
    uncachedFetches++;
    return new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "image/webp" },
    });
  }) as typeof fetch;
  await catalogApi(
    newRequest(),
    c.db.store,
    c.db,
    "owner",
    c.files,
    uncachedRemote,
  );
  await catalogApi(
    newRequest(),
    c.db.store,
    c.db,
    "owner",
    c.files,
    uncachedRemote,
  );
  assert.equal(uncachedFetches, 2);
  assert.equal(
    c.db.sqlite.prepare("select count(*) n from av2_photo_cache").get()!.n,
    256,
  );
  assert.equal(
    (await catalogApi(request(), c.db.store, c.db, "", c.files, remote)).status,
    401,
  );
  const origin = await catalogApi(
    new Request("https://assembly.test/api/catalog/import/start", {
      method: "POST",
      headers: { Origin: "https://evil.test" },
    }),
    c.db.store,
    c.db,
    "owner",
    c.files,
  );
  assert.equal(origin.status, 403);
  const fallback = await catalogApi(
    newRequest(),
    c.db.store,
    c.db,
    "owner",
    c.files,
    (async () => {
      throw new Error("Source rejects datacenter requests");
    }) as typeof fetch,
  );
  assert.equal(fallback.status, 302);
  assert.equal(fallback.headers.get("location"), another.primary);
  assert.equal(fallback.headers.get("referrer-policy"), "no-referrer");
});

test("смена каталога между чтением и импортом поставки повторяет план на новой ревизии", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  await c.upload(await bundle([entry()]));
  const newer = await bundle([entry("OZON", "1", 400)]);
  await c.upload(newer, false);
  let race = true;
  const db = createDatabase({
    ...c.db.store,
    async batch(statements) {
      if (
        race &&
        statements.some((s) => s.sql.includes("insert into av2_positions"))
      ) {
        race = false;
        assert.equal(
          (await c.call("/import/activate", { id: newer.id })).status,
          200,
        );
      }
      return c.db.store.batch(statements);
    },
  });
  const supply: SupplyImport = {
    ...fixture,
    externalId: "TEST-RACE-CATALOG",
    store: "1",
    positions: [
      {
        ...fixture.positions[0],
        externalId: "TEST-POS",
        sku: "SKU-A",
        unitsPerBox: null,
      },
    ],
  };
  await db.command(
    "supply.import",
    supply as unknown as Record<string, unknown>,
    crypto.randomUUID(),
    "owner",
  );
  const state = (await db.snapshot(null)) as Snapshot;
  assert.equal(state.positions[0].unitsPerBox, 400);
  assert.equal(state.positions[0].catalogImportId, newer.id);
});
test("предыдущую версию каталога можно восстановить без изменения истории поставки", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const a = await bundle([entry()]),
    b = await bundle([entry("OZON", "1", 200)]);
  await c.upload(a);
  await c.upload(b);
  await c.upload(a);
  assert.equal(((await c.call("")).value.active as { id: string }).id, a.id);
  await c.upload(b);
  assert.equal(((await c.call("")).value.active as { id: string }).id, b.id);
});


test("Аркадий редактирует точную карточку по подписи, версии и одному ID подтверждения", async (t) => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const first = entry("OZON", "1");
  first.sheetsPerUnit = "";
  first.rows[0].raw.sheetsPerUnit = "#N/A";
  const second = { ...entry("OZON", "2"), machine: "XEROX" };
  const imported = await bundle([first, second, entry("WB", "1")]);
  await c.upload(imported);
  const path = "/api/ritm/arkady-catalog";
  const origin = "https://assembly.test";
  const signingKey = "a7".repeat(32);
  type Result = { results: Record<string, unknown>[] };
  type Prepared = {
    bind(...args: (string | number | null)[]): Prepared;
    all(): Promise<Result>;
    execute(): Result;
  };
  const prepare = (sql: string, args: (string | number | null)[] = []): Prepared => {
    const execute = () => ({ results: c.db.sqlite.prepare(sql).all(...args) });
    return { bind: (...next) => prepare(sql, next), all: async () => execute(), execute };
  };
  const env: Env = {
    AV2_OWNER_USER_ID: "test-owner",
    RITM_ASSEMBLY_V2_FEED_SECRET: signingKey,
    DB: {
      prepare,
      async batch(statements: Prepared[]) {
        c.db.sqlite.exec("BEGIN");
        try {
          const results = statements.map(statement => statement.execute());
          c.db.sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          c.db.sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const request = (body: string, headers: Record<string, string> = {}) =>
    new Request(origin + path, { method: "POST", headers, body });
  const signed = async (input: Record<string, unknown>, nonce = crypto.randomUUID()) => {
    const body = JSON.stringify(input), at = String(Date.now());
    const signature = await hmac(signingKey, JSON.stringify([1, "POST", path, at, nonce, await digest(body)]));
    return worker.fetch(request(body, {
      "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce, "x-assembly-v2-signature": signature,
    }), env);
  };
  const read = { action: "read", market: "OZON", article: first.sku };
  assert.equal((await worker.fetch(request(JSON.stringify(read)), env)).status, 401);
  assert.equal((await worker.fetch(request(JSON.stringify(read), { "oai-authenticated-user-id": "test-owner" }), env)).status, 403);
  const sharedNonce = crypto.randomUUID();
  const page = await signed(read, sharedNonce);
  assert.equal(page.status, 200);
  const { entries, fieldOptions } = await page.json();
  assert.deepEqual(entries.map((row: { store: string }) => row.store), ["1", "2"]);
  assert.deepEqual(fieldOptions.machine, ["2-GO", "XEROX"]);
  assert.equal(entries[0].fields.rollMultiplicity, "15");
  assert(!Object.hasOwn(entries[0], "rows"));
  assert.equal((await signed(read, sharedNonce)).status, 409);
  assert.deepEqual((await (await signed({ ...read, article: "EXPLICIT-ALIAS" })).json()).entries, []);
  const { fields: _fields, ...identity } = entries[0];
  const apply = { action: "apply", ...identity, field: "rollMultiplicity", value: 10,
    approvalId: crypto.randomUUID(), approvedBy: "test-owner" };
  assert.equal((await signed({ ...apply, field: "sku" })).status, 400);
  assert.equal((await signed({ ...apply, store: "2" })).status, 409);
  const applied = await signed(apply);
  assert.equal(applied.status, 200);
  assert.deepEqual(await applied.json(), { ok: true, entryId: first.id, revision: 1 });
  assert.equal((await signed(apply)).status, 200);
  assert.equal((await signed({ ...apply, revision: 1, value: 11 })).status, 409);
  assert.equal((await signed({ ...apply, value: 11, approvalId: crypto.randomUUID() })).status, 409);
  const audits = c.db.sqlite.prepare("select actor,\"before\",\"after\" from av2_quality_repairs where kind='catalog.edit'").all();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, "ritm-owner:test-owner");
  const before = JSON.parse(String(audits[0].before));
  const after = JSON.parse(String(audits[0].after));
  assert.deepEqual(after, {
    ...before, rollMultiplicity: "10", editRevision: 1, updatedAt: after.updatedAt, sheetCountSourceError: true,
  });
  assert.deepEqual(effectiveWorkNorms(after, []), effectiveWorkNorms(before, []));
  const reloaded = await (await signed({ ...read, store: "1" })).json();
  assert.equal(reloaded.entries[0].fields.rollMultiplicity, "10");
  assert.equal((await catalogDetail(c.db.store, imported.id, second.id))?.rollMultiplicity, "15");
  assert.equal(JSON.parse(String(c.db.sqlite.prepare("select data from av2_catalog_entries where entry_id=?").get(first.id)!.data)).rollMultiplicity, "15");
  const outcomes = await Promise.all([90, 120].map(value => signed({
    ...apply, revision: 1, field: "packingNorm", value, approvalId: crypto.randomUUID(),
  })));
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()!.n, 2);
});

test("редактор: обновляет сборку, сохраняет выработку, исходный Excel и правки после нового импорта", async t => {
  const c=await context();t.after(()=>c.db.sqlite.close());
  const original=entry(),first=await bundle([original]);await c.upload(first);
  const f=await bootstrap(c.db);
  c.db.sqlite.prepare("update av2_positions set sku=?,catalog_import_id=?,catalog_entry_id=? where id=?").run(original.sku,first.id,original.id,f.a.id);
  const save=(product:ManagedProduct,revision:number,create=false,key=crypto.randomUUID(),importId=first.id)=>c.db.command('catalog.save',{id:create?null:product.id,create,revision,importId,product},key,'owner');
  await save({...original,workNorms:{packing:100,cut:200,assembly:150}},0);
  await f.cmd('work.save',{positionId:f.a.id,employeeId:f.employee.id,operation:'packing',qty:10});
  await f.cmd('allocation.add',{positionId:f.a.id,qty:10,newCarton:true});
  const workBefore=c.db.sqlite.prepare('select * from av2_work').all();
  const d=await catalogDetail(c.db.store,first.id,original.id) as ManagedProduct;
  const edited={...d,name:'Новое название',barcode:'00009999',unitsPerBox:200,workNorms:{packing:200,cut:300,assembly:150}};
  const key=crypto.randomUUID();await save(edited,1,false,key);await save(edited,1,false,key);
  assert.deepEqual(c.db.sqlite.prepare('select * from av2_work').all(),workBefore);
  assert.equal(c.db.sqlite.prepare('select name from av2_positions where id=?').get(f.a.id)!.name,'Новое название');
  assert.equal(c.db.sqlite.prepare('select units_per_box from av2_allocations').get()!.units_per_box,200);
  assert.equal(JSON.parse(String(c.db.sqlite.prepare('select data from av2_catalog_entries where entry_id=?').get(original.id)!.data)).name,original.name);
  await assert.rejects(save({...edited,name:'Устаревшее окно'},1),/другом окне/);
  await f.cmd('work.save',{positionId:f.a.id,employeeId:f.employee.id,operation:'packing',qty:10});
  const works=c.db.sqlite.prepare('select qty,coefficient from av2_work order by rowid').all();assert.equal(works[0].coefficient,'0.1');assert.equal(works[1].coefficient,'0.05');
  const fresh={...entry('WB','2'),sku:'NEW-001',id:JSON.stringify(['WB','2','NEW-001']),aliases:['NEW-001']};
  await save(fresh,0,true);
  await assert.rejects(save(fresh,0,true),/уже есть/);
  const second=await bundle([{...original,name:'Поздний Excel'}]);await c.upload(second);
  assert.equal((await catalogDetail(c.db.store,second.id,original.id))!.name,'Новое название');
  assert.equal((await catalogDetail(c.db.store,first.id,fresh.id))!.name,fresh.name,'Old position links remain valid for managed-only products');
  assert.equal((await catalogDetail(c.db.store,second.id,fresh.id))!.sku,'NEW-001');
  const found=await resolveCatalogPositions(c.db.store,{...fixture,market:'WB',store:'2',positions:[{...fixture.positions[0],sku:'NEW-001'}]});assert.equal(found.get('NEW-001')?.entry.name,fresh.name);
  assert.equal(c.db.sqlite.prepare("select count(*) n from av2_quality_repairs where kind='catalog.edit'").get()!.n,3);
});

test("редактор: фото и этикетка сохраняются, доступны из поставки и склада; неверные данные не меняют базу",async t=>{
  const c=await context();t.after(()=>c.db.sqlite.close());const e=entry(),b=await bundle([e]);await c.upload(b);const f=await bootstrap(c.db);
  c.db.sqlite.prepare('update av2_positions set sku=?,catalog_import_id=?,catalog_entry_id=? where id=?').run(e.sku,b.id,e.id,f.a.id);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNTcAAAAASUVORK5CYII=','base64');
  const upload=await catalogApi(new Request('https://assembly.test/api/catalog/media',{method:'POST',body:png}),c.db.store,c.db,'owner',c.files);
  assert.equal(upload.status,200);const media=await upload.json() as {sha256:string;url:string};
  const product={...e,photoUrl:media.url,labelSha:media.sha256};
  const save=(p:ManagedProduct)=>c.db.command('catalog.save',{id:e.id,create:false,revision:0,importId:b.id,product:p},crypto.randomUUID(),'owner');
  for(const p of [{...product,unitsPerBox:-1},{...product,photoUrl:'http://localhost/x'},{...product,labelSha:'a'.repeat(64)},{...product,workNorms:{cut:-10}}])await assert.rejects(save(p));
  assert.equal(c.db.sqlite.prepare('select count(*) n from av2_catalog_products').get()!.n,0);
  await save(product);
  const image=await catalogApi(new Request('https://assembly.test'+media.url),c.db.store,c.db,'owner',c.files);assert.equal(image.status,200);assert.deepEqual(Buffer.from(await image.arrayBuffer()),png);
  const label=await labelsApi(new Request('https://assembly.test/api/labels?position='+f.a.id),c.db.store,c.files,'collector','worker');
  assert.equal(label.status,200);const printed=(await label.json() as {items:import('../shared/labels').PrintableLabel[]}).items[0];assert.equal(printed.imageUrl,media.url);validateLabelPrint([{label:printed,copies:2}],'https://assembly.test');
  await f.cmd('warehouse.receive',{catalogImportId:b.id,entryId:e.id,market:'OZON',store:'1',sku:e.sku,qty:5,employeeId:f.employee.id});
  const receipt=c.db.sqlite.prepare('select id from av2_warehouse_receipts').get()!.id;
  const stockLabel=await labelsApi(new Request('https://assembly.test/api/labels?receipt='+receipt),c.db.store,c.files,'collector','worker');assert.equal((await stockLabel.json() as {items:{imageUrl:string}[]}).items[0].imageUrl,media.url);
});

test("редактор сохраняет исправленный артикул и историю, а поставка находится по исходному артикулу", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const original = entry();
  const conflict = {...entry(), id: JSON.stringify(['OZON','1','BUSY(OZ)']), sku: 'BUSY(OZ)', aliases: ['BUSY(OZ)','BUSY']};
  const first = await bundle([original, conflict]);
  await c.upload(first);
  const f = await bootstrap(c.db);
  c.db.sqlite.prepare("update av2_positions set sku=?,catalog_import_id=?,catalog_entry_id=? where id=?")
    .run(original.sku, first.id, original.id, f.a.id);
  const save = (product: ManagedProduct, revision: number, id = original.id) => c.db.command('catalog.save',
    {id, revision, importId: first.id, product}, crypto.randomUUID(), 'manager');
  await save({...original, workNorms:{packing:100}}, 0);
  await f.cmd('work.save', {positionId:f.a.id, employeeId:f.employee.id, operation:'packing', qty:10});
  await f.cmd('allocation.add', {positionId:f.a.id, qty:10, newCarton:true});
  const facts = c.db.sqlite.prepare('select * from av2_work').all();
  const cartons = c.db.sqlite.prepare('select * from av2_cartons').all();
  await assert.rejects(save({...original, sku:conflict.sku}, 1), /уже есть/);
  await assert.rejects(save({...original, sku:'BUSY'}, 1), /уже связан/);

  const renamed = {...original, sku:'SKU-C(OZ)', name:'Исправленное название', aliases:[], workNorms:{packing:100}};
  const renamedId = JSON.stringify(['OZON','1',renamed.sku]);
  assert.equal((await save(renamed, 1)).entryId, renamedId);
  assert.equal(await catalogDetail(c.db.store, first.id, original.id), null);
  const position = c.db.sqlite.prepare('select sku,catalog_entry_id from av2_positions where id=?').get(f.a.id);
  assert.equal(position?.sku, original.sku);
  assert.equal(position?.catalog_entry_id, renamedId);
  assert.deepEqual(c.db.sqlite.prepare('select * from av2_work').all(), facts);
  assert.deepEqual(c.db.sqlite.prepare('select * from av2_cartons').all(), cartons);
  assert.equal(c.db.sqlite.prepare('select qty from av2_allocations').get()?.qty, 10);
  const history = (await c.call(`/history?id=${encodeURIComponent(renamedId)}`)).value.items as {after: ManagedProduct}[];
  assert.deepEqual(history.map(h => h.after.sku), [renamed.sku,original.sku]);

  const second = await bundle([{...original, name:'Следующий импорт'}, conflict]);
  await c.upload(second);
  assert.equal(await catalogDetail(c.db.store, second.id, original.id), null);
  assert.equal((await c.call('?q=SKU-A')).value.total, 1);
  const found = await resolveCatalogPositions(c.db.store, {...fixture, positions:[{...fixture.positions[0], sku:original.sku}]});
  assert.equal(found.get(original.sku)?.entry.id, renamedId);
  assert.equal(catalogArticleForMarket(' abc.a1234(wb) ', 'OZON'), 'ABC.A1234(OZ)');
  assert.equal(catalogArticleForMarket(' abc.a1234(OZ)(OZ) ', 'WB'), 'ABC.A1234');
});

test("смена магазина в карточке сохраняет старую поставку и нормы при обновлении из РИТМ", async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const original = entry();
  const first = await bundle([original]);
  await c.upload(first);
  const f = await bootstrap(c.db);
  const shipmentId = 'RITM-SUPPLY-00000000-0000-4000-8000-000000000001';
  const positionId = shipmentId + '|uid:test|' + original.sku;
  c.db.sqlite.prepare('update av2_supplies set origin_shipment_id=? where id=?').run(shipmentId, f.supply.id);
  c.db.sqlite.prepare('update av2_positions set sku=?,external_id=?,catalog_import_id=?,catalog_entry_id=? where id=?')
    .run(original.sku, positionId, first.id, original.id, f.a.id);
  const save = (product: ManagedProduct, revision: number) => c.db.command('catalog.save',
    {id:original.id, revision, importId:first.id, product}, crypto.randomUUID(), 'manager');
  await save({...original, workNorms:{packing:100}}, 0);
  const position = c.db.sqlite.prepare('select * from av2_positions where id=?').get(f.a.id);
  await save({...original, store:'2', unitsPerBox:160, workNorms:{packing:150}}, 1);
  assert.equal((await c.call('?store=1')).value.total, 0);
  assert.equal((await c.call('?store=2')).value.total, 1);
  assert.deepEqual(c.db.sqlite.prepare('select * from av2_positions where id=?').get(f.a.id), position);
  await f.cmd('work.save', {positionId:f.a.id, employeeId:f.employee.id, operation:'packing', qty:10});
  assert.equal(c.db.sqlite.prepare('select coefficient from av2_work').get()?.coefficient, '0.1');

  const incoming = {positionId, sku:original.sku, name:original.name, quantity:500, sourceId:'roll-printing',
    sheetId:10, row:5, rawUid:'test', store:'', storeStatus:'missing'} as const;
  for (const p of [incoming, {...incoming, store:'1', storeStatus:'matched'} as const]) {
    const {groups, issues} = await prepareRitmImport(c.db.store, {
      shipmentId, title:fixture.title, market:'OZON', locked:false, positions:[p],
    });
    const result = groups[0].positions.find(row => row.externalId===positionId);
    assert.equal(groups[0].store, '1');
    assert.equal(result?.sourceActive, true);
    assert.equal(result?.ready, true);
    assert.deepEqual(issues, []);
  }
});

test('менеджер назначает пустой магазин без дублей, а новый импорт сохраняет назначение', async t => {
  const c = await context();
  t.after(() => c.db.sqlite.close());
  const missing = { ...entry('OZON', ''), name: '', issues: ['Не заполнено поле: store', 'Не заполнено поле: name'] };
  const otherStore = entry('OZON', '2');
  const first = await bundle([missing, otherStore]);
  await c.upload(first);

  const f = await bootstrap(c.db);
  c.db.sqlite.prepare('update av2_positions set sku=?,catalog_import_id=?,catalog_entry_id=? where id=?')
    .run(missing.sku, first.id, missing.id, f.a.id);
  await f.cmd('work.save', { positionId: f.a.id, employeeId: f.employee.id, operation: 'packing', qty: 8 });
  const work = c.db.sqlite.prepare('select * from av2_work').all();
  const send = (product: CatalogEntry, role: 'owner' | 'manager' | 'collector', id = missing.id, revision = 0) => api(
    new Request('https://assembly.test/api/command', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'catalog.save', key: crypto.randomUUID(), payload: {
        id, create: false, revision, importId: first.id, product,
      } }),
    }), c.db, role, role,
  );
  assert.equal((await send({ ...missing, store: '1' }, 'collector')).status, 403);
  assert.equal((await send({ ...missing, store: '3' }, 'manager')).status, 409);
  assert.equal((await send({ ...missing, store: '2' }, 'manager')).status, 409);
  assert.equal((await c.call('?store=2')).value.total, 1);
  assert.ok(await catalogDetail(c.db.store, first.id, missing.id));

  const response = await send({ ...missing, store: '1' }, 'manager');
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal((await send({ ...otherStore, store: '1' }, 'owner', otherStore.id)).status, 409);
  const assignedId = entry().id;
  const assigned = await catalogDetail(c.db.store, first.id, assignedId);
  assert.equal(assigned?.store, '1');
  assert.deepEqual(assigned?.rows, missing.rows);
  assert.deepEqual(assigned?.issues, ['Не заполнено поле: name']);
  assert.equal(await catalogDetail(c.db.store, first.id, missing.id), null);
  assert.equal(c.db.sqlite.prepare('select catalog_entry_id from av2_positions where id=?').get(f.a.id)?.catalog_entry_id, assignedId);
  assert.deepEqual(c.db.sqlite.prepare('select * from av2_work').all(), work);
  const history = await c.call(`/history?id=${encodeURIComponent(assignedId)}`);
  const [change] = history.value.items as { before: CatalogEntry; after: CatalogEntry }[];
  assert.equal(change.before.store, '');
  assert.equal(change.after.store, '1');

  const second = await bundle([{ ...missing, name: 'Следующий импорт' }, otherStore]);
  await c.upload(second);
  assert.equal(await catalogDetail(c.db.store, second.id, missing.id), null);
  assert.equal((await c.call('?q=SKU-A')).value.total, 2);
  assert.equal((await c.call('?store=1')).value.total, 1);
  const found = await resolveCatalogPositions(c.db.store, {
    ...fixture, positions: [{ ...fixture.positions[0], sku: 'SKU-A' }],
  });
  assert.equal(found.get('SKU-A')?.entry.id, assignedId);
});

test("delivery checks use the saved card, reject stale revisions and report unavailable sections", async t=>{
  const c=await context();
  t.after(()=>c.db.sqlite.close());
  const product=entry("WB","2");
  const b=await bundle([product]);
  await c.upload(b);
  const {catalogDeliveryApi}=await import("../server/catalog-delivery");
  const check=(revision:number)=>catalogDeliveryApi(new Request("https://assembly.test/api/catalog/delivery",{method:"POST",
    body:JSON.stringify({id:product.id,importId:b.id,revision,retry:false})}),c.db.store);
  assert.equal((await check(1)).status,409);
  const response=await check(0);
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.checks.length,8);
  assert.equal(data.checks.find((r:{section:string})=>r.section==="returns").reason,"");
  assert.match(data.checks[0].reason,/Нет ответа/);
});

test('amendment preserves position ID and changes catalog binding on signed store correction',async t=>{
 const c=await context();t.after(()=>c.db.sqlite.close());
 const card={...entry("WB","2"),barcode:"1234567890987"};
 await c.upload(await bundle([entry(),card]));
 const shipmentId="RITM-SUPPLY-00000000-0000-4000-8000-000000000001";
 const cmd = (action:string,payload:Record<string,unknown>)=>c.db.command(action,payload,crypto.randomUUID(),"owner");
 let beforeWork, beforeAllocations;
 for(const n of [1,2,3]){
 const source={shipmentId,market:n===1?"OZON":"WB",title:n===1?"OZON Москва":"WB Москва",locked:false,...(n>1&&{identityRevision:2,titleRevision:2}),positions:[{positionId:shipmentId+"|uid:test|SKU-A",sourceId:"roll-printing",sku:"SKU-A",sheetId:10,row:5,rawUid:"test",store:n===1?"1":"2",storeStatus:"matched",quantity:n*10,urgent:n>1}]};
 await c.db.command("ritm.import",{source,sourceRevision:n,fingerprint:await digest(JSON.stringify(source))},"ritm:amendment-test-"+n,"ritm-source");
 if(n===1){
   await cmd("employee.create",{name:"Тестовый сборщик"});
   const state=await c.db.snapshot(null) as Snapshot;
   const {cartonId}=await cmd("carton.create",{supplyId:state.selectedSupplyId});
   await cmd("work.save",{positionId:state.positions[0].id,employeeId:state.employees[0].id,operation:"packing",qty:3,cartonId});
   const box=(await c.db.snapshot(null) as Snapshot).cartons[0];
   await cmd("carton.close",{cartonId,items:box.items.map(i=>({id:i.id,qty:i.qty}))});
   beforeWork=c.db.sqlite.prepare("select * from av2_work").all();
   beforeAllocations=c.db.sqlite.prepare("select * from av2_all_allocations").all();
 }
 }
 assert.deepEqual(c.db.sqlite.prepare("select * from av2_work").all(),beforeWork);
 assert.deepEqual(c.db.sqlite.prepare("select * from av2_all_allocations").all(),beforeAllocations);
 assert.deepEqual(c.db.sqlite.prepare("select market,store,destination,state from av2_cartons").all().map(row=>({...row})),[{market:"WB",store:"2",destination:"WB Москва",state:"closed"}]);
 const rows=c.db.sqlite.prepare("select p.barcode,p.plan,p.catalog_entry_id,s.market,s.store from av2_positions p join av2_supplies s on p.supply_id=s.id").all();
 assert.deepEqual(rows.map(r=>({...r})),[{barcode:card.barcode,plan:30,catalog_entry_id:card.id,market:"WB",store:"2"}]);
});
