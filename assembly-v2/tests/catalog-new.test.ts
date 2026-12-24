import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import { openDatabase } from "../server/local-db";
import { groupedCatalogList, catalogFamilyDetails } from "../server/catalog-store";
import { saveCard } from "../server/catalog-editor";
import { emptyCatalogProduct, type ManagedProduct } from "../shared/catalog-editor";
import type { Market } from "../shared/model";

const migration = new URL("../drizzle/0038_catalog_family_first_seen.sql", import.meta.url);
const at = "2026-12-24T00:00:00.000Z";
const week = 7 * 24 * 60 * 60 * 1000;
const seen = (db: DatabaseSync, sku: string) =>
  db.prepare("select first_seen_at from av2_catalog_family_seen where base_sku=?").get(sku)?.first_seen_at;

function product(sku: string, market: Market = "WB", store = "1", barcode = "1234567890123"): ManagedProduct {
  return { ...emptyCatalogProduct(), sku, market, store, id: JSON.stringify([market, store, sku]),
    aliases: [sku], name: "Товар " + sku, barcode, machine: "XEROX", printExtension: "X",
    catalogDepartment: "Бокс", size: "20 × 30", sheetsPerUnit: "1", unitsPerBox: 100,
    capacitySource: "user", boxType: "M", issues: [], editRevision: 1 };
}
function insertImport(db: DatabaseSync, id: string, items: ManagedProduct[], state: string) {
  const manifest = { entries: items.length, photos: 0, chunks: [{ kind: "entries", count: items.length }], sourceRows: items.length };
  db.prepare("insert into av2_catalog_imports values(?,?,?,?,?)").run(id, JSON.stringify(manifest), state, at, "test");
  const insert = db.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)");
  for (const [index, item] of items.entries()) {
    const data = { ...item, rows: [{ sheet: item.market, row: index + 2, raw: { sku: item.sku }, refs: { sku: "A2" } }] };
    insert.run(id + ":" + item.id, id, item.id, item.market, item.store, item.sku, item.sku, item.machine, 0, JSON.stringify(data));
  }
  db.prepare("insert into av2_catalog_chunks values(?,?,?,?,?,?)").run(id + ":entries:0", id, "entries", 0, "c".repeat(64), items.length);
  for (const role of ["base", "photos"])
    db.prepare("insert into av2_catalog_files values(?,?,?,?,?)").run(id + ":" + role, id, role, "d".repeat(64), 100);
}
function activateRaw(db: DatabaseSync, id: string) {
  db.prepare("update av2_catalog_imports set state='active' where id=?").run(id);
  db.prepare("insert into av2_meta(id,revision,active_catalog_id) values(1,0,?) on conflict(id) do update set active_catalog_id=excluded.active_catalog_id").run(id);
}
function pageUrl(params: Record<string, string> = {}) {
  return new URL("https://assembly.test/api/catalog?" + new URLSearchParams({ grouped: "1", ...params }));
}

test("first-seen migration baselines only existing and previously published identities", async t => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const directory = new URL("../drizzle/", import.meta.url);
  for (const file of (await readdir(directory)).filter(f => f.endsWith(".sql") && !f.startsWith("0038_")).sort())
    sqlite.exec(await readFile(new URL(file, directory), "utf8"));
  insertImport(sqlite, "old-import", [product("ONLY.HISTORY"), product("SAME.A")], "active");
  insertImport(sqlite, "current-import", [product("SAME.A(OZ)", "OZON"), product("LITERAL(OZ)")], "active");
  activateRaw(sqlite, "current-import");
  insertImport(sqlite, "abandoned-staging", [product("NOT.YET")], "staging");
  for (const item of [product("EDITED"), { ...product("RETIRED"), retiredIdentity: true as const }]) {
    const statement = saveCard(item, "test", at);
    sqlite.prepare(statement.sql).run(...statement.args);
  }
  const persisted = ["av2_meta", "av2_catalog_imports", "av2_catalog_entries", "av2_catalog_products", "av2_quality_repairs"]
    .map(table => [table, sqlite.prepare(`select * from ${table} order by rowid`).all()] as const);
  sqlite.exec(await readFile(migration, "utf8"));
  for (const [table, before] of persisted)
    assert.deepEqual(sqlite.prepare(`select * from ${table} order by rowid`).all(), before, table);
  assert.deepEqual(sqlite.prepare("select base_sku from av2_catalog_family_seen order by base_sku").all().map(row => row.base_sku),
    ["EDITED", "LITERAL(OZ)", "ONLY.HISTORY", "RETIRED", "SAME.A"]);
  assert.equal(sqlite.prepare("select count(*) n from av2_catalog_family_seen where first_seen_at is not null").get()?.n, 0);
  assert.equal(seen(sqlite, "NOT.YET"), undefined);
  activateRaw(sqlite, "abandoned-staging");
  assert.match(String(seen(sqlite, "NOT.YET")), /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(seen(sqlite, "ONLY.HISTORY"), null);
});

test("NEW counts unique active families, combines filters and pagination, and expires at the strict seven-day boundary", async t => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const items = [product("LEGACY"), product("OLD.A"), product("FUTURE.A"), product("PAIR.A"), product("PAIR.A(OZ)", "OZON", "2", "OZN0123456789"),
    ...Array.from({ length: 31 }, (_, i) => product(`RECENT.${String(i).padStart(2, "0")}`))];
  insertImport(db.sqlite, "current", items, "staging");
  activateRaw(db.sqlite, "current");
  const now = new Date(at);
  const earliest = new Date(now.getTime() - week + 1).toISOString();
  const set = db.sqlite.prepare("update av2_catalog_family_seen set first_seen_at=? where base_sku=?");
  db.sqlite.prepare("update av2_catalog_family_seen set first_seen_at=?").run(at);
  set.run(null, "LEGACY");
  set.run(new Date(now.getTime() - week).toISOString(), "OLD.A");
  set.run(new Date(now.getTime() + 1).toISOString(), "FUTURE.A");
  set.run(earliest, "PAIR.A");
  const page = await groupedCatalogList(db.store, pageUrl({ newOnly: "1" }), now);
  assert.equal(page.total, 32);
  assert.equal(page.memberTotal, 33);
  assert.equal(page.newTotal, 32);
  assert.equal(page.newAsOf, at);
  assert.equal(page.nextNewExpiry, new Date(now.getTime() + 1).toISOString());
  assert.equal(page.items.length, 30);
  assert.ok(page.items.every(item => item.family.isNew));
  const last = await groupedCatalogList(db.store, pageUrl({ newOnly: "1", page: "999" }), now);
  assert.equal(last.page, 1);
  assert.equal(last.items.length, 2);
  const paired = await groupedCatalogList(db.store, pageUrl({ newOnly: "1", q: "OZN0123456789", store: "2", market: "OZON", printExtension: "X" }), now);
  assert.equal(paired.total, 1);
  assert.equal(paired.newTotal, 32);
  assert.equal(paired.items[0].family.baseSku, "PAIR.A");
  assert.equal(paired.items[0].family.members.length, 2);
  assert.equal(paired.items[0].family.firstSeenAt, earliest);
  const empty = await groupedCatalogList(db.store, pageUrl({ newOnly: "1", q: "LEGACY" }), now);
  assert.equal(empty.total, 0);
  assert.equal(empty.newTotal, 32);
  assert.equal(empty.nextNewExpiry, page.nextNewExpiry);
  assert.deepEqual(empty.items, []);
  const legacy = await groupedCatalogList(db.store, pageUrl({ q: "LEGACY" }), now);
  assert.equal(legacy.items[0].family.isNew, false);
  assert.equal(legacy.items[0].family.firstSeenAt, null);
  assert.equal((await catalogFamilyDetails(db.store, "PAIR.A", "current", now)).isNew, true);
  const expired = await groupedCatalogList(db.store, pageUrl({ newOnly: "1", q: "PAIR.A" }), new Date(now.getTime() + 1));
  assert.equal(expired.total, 0);
  assert.equal(expired.newTotal, 32); // the previously future-dated card is now eligible
  assert.equal((await catalogFamilyDetails(db.store, "PAIR.A", "current", new Date(now.getTime() + 1))).isNew, false);
});

test("new family creation, marketplace counterpart, normal edit, correction and failed write preserve first-seen date", async t => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  insertImport(db.sqlite, "current", [], "staging");
  activateRaw(db.sqlite, "current");
  const wb = { ...product("MANUAL.A"), editRevision: 0 };
  const save = (baseSku: string, members: Record<string, unknown>[], expected: { id: string; revision: number }[] = []) =>
    db.command("catalog.save-family", { importId: "current", baseSku, expected, common: {}, members }, crypto.randomUUID(), "owner");
  await save(wb.sku, [{ create: true, revision: 0, product: wb }]);
  const actual = seen(db.sqlite, wb.sku);
  assert.match(String(actual), /^\d{4}-\d{2}-\d{2}T.*Z$/);
  // A fixed age lets subsequent calls prove that no edit renews the date.
  db.sqlite.prepare("update av2_catalog_family_seen set first_seen_at=? where base_sku=?").run(at, wb.sku);
  const snapshot = await catalogFamilyDetails(db.store, wb.sku);
  const oz = { ...product("MANUAL.A(OZ)", "OZON", "1", "OZN0123456789"), editRevision: 0 };
  await save(wb.sku, [{ create: true, revision: 0, product: oz }], snapshot.members.map(card => ({ id: card.id, revision: card.editRevision ?? 0 })));
  const both = await catalogFamilyDetails(db.store, wb.sku);
  await save(wb.sku, [{ id: wb.id, revision: both.members.find(card => card.id === wb.id)!.editRevision!, product: { ...both.members.find(card => card.id === wb.id)!, barcode: "9876543210123" } }], both.members.map(card => ({ id: card.id, revision: card.editRevision ?? 0 })));
  assert.equal(seen(db.sqlite, wb.sku), at);
  const saved = (await catalogFamilyDetails(db.store, wb.sku)).members.find(card => card.id === wb.id)!;
  await db.command("catalog.save", { id: saved.id, create: false, revision: saved.editRevision, importId: "current", product: { ...saved, sku: "CORRECTED.A" } }, crypto.randomUUID(), "owner");
  assert.equal(seen(db.sqlite, "CORRECTED.A"), at);
  const failed = saveCard(product("FAILED.A"), "owner", at);
  await assert.rejects(db.store.batch([failed, { sql: "select * from does_not_exist", args: [] }]));
  assert.equal(seen(db.sqlite, "FAILED.A"), undefined);
});

test("activation of replacement imports marks only new families and restoring an earlier import does not reset age", async t => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  insertImport(db.sqlite, "previous", [product("OLD.A"), product("REAPPEARS")], "staging");
  activateRaw(db.sqlite, "previous");
  db.sqlite.prepare("update av2_catalog_family_seen set first_seen_at=NULL").run();
  insertImport(db.sqlite, "replacement", [product("OLD.A(OZ)", "OZON"), product("NEW.A"), product("NEW.A(OZ)", "OZON")], "staging");
  assert.equal(seen(db.sqlite, "NEW.A"), undefined);
  await db.command("catalog.activate", { id: "replacement" }, crypto.randomUUID(), "owner");
  const firstSeen = seen(db.sqlite, "NEW.A");
  assert.match(String(firstSeen), /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(seen(db.sqlite, "OLD.A"), null);
  assert.equal((await groupedCatalogList(db.store, pageUrl({ newOnly: "1" }))).total, 1);
  await db.command("catalog.activate", { id: "previous" }, crypto.randomUUID(), "owner");
  assert.equal((await groupedCatalogList(db.store, pageUrl())).newTotal, 0);
  await db.command("catalog.activate", { id: "replacement" }, crypto.randomUUID(), "owner");
  assert.equal(seen(db.sqlite, "NEW.A"), firstSeen);
  assert.equal(seen(db.sqlite, "REAPPEARS"), null);
});
