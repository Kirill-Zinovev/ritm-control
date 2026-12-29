import { fillLibraryMatches, workingLibrary } from "./layout-library.mjs";
import { localReadScope } from "./backend-swap.mjs";
import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { unlink, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { staffMedia } from "./staff-media.mjs";
import { createReturnsApi } from "./returns.mjs";
import { createReturnsCatalog } from "./returns-catalog.mjs";
import {
  appendCurrentAssemblySupply, importCurrentPrintingSupply, parseCurrentSupplySeed,
  projectSupplementalAssemblyRoute, readConfirmedCurrentPrintingMove,
} from "./current-supply.mjs";
import { pathToFileURL } from "node:url";
import { createBackendSwap } from "./backend-swap.mjs";
import { verifyBackendCandidate } from "./backend-candidate.mjs";
import { watchBackendPublication } from "./backend-publication.mjs";

// The pinned clients sign requests to these canonical origins. They are virtual
// addresses here: each permitted call goes straight to another local worker.
const mainOrigin = "https://ritm-erp.zinovevkirill234.chatgpt.site";
const assemblyOrigin = "https://assembly-v2.zinovevkirill234.chatgpt.site";
const printingOrigin = "https://ritm-print-d1.zinovevkirill234.chatgpt.site";
const assemblyFeed = "/api/assembly-v2/feed";
const arkadyTickPath = "/api/arkady/local-tick";
const catalogRouteTickPath = "/api/printing-workspace-route-tick";
const catalogRoutePreviewPath = "/api/catalog-route-review-internal";
const catalogGeometryPath = "/api/printing-catalog-geometry-internal";
const layoutInternalPath = "/api/layout-workflow-internal";
const layoutRoot = "\\\\ZZZ\\печать\\Бокс\\!НОВЫЙ FBO";
const printingRoutePaths = new Set(["/route-probe", "/route-apply", "/route-receipt", "/route-cancel", "/route-geometry-candidates"]);
const printingAreaPaths = new Map([
  ["/area-repair-probe", "inspectPrintingAreaRepair"],
  ["/area-repair-apply", "applyPrintingAreaRepair"],
]);
function waitForCatalogSweep(sweep, signal, waitMs) {
  return new Promise(resolve => {
    const finish = ready => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(ready);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, waitMs);
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const ready = () => finish(true);
    sweep.then(ready, ready);
  });
}

// Both Assembly and Printing read the same production snapshot.
// A manual route replay can call sync() itself and never joins this background gate.
export function createCatalogFeedGate(waitMs = 5_000) {
  let background, retry;
  let readers = 0;
  return {
    schedule(task, scheduleAgain) {
      if (background) return;
      if (readers) {
        retry = scheduleAgain;
        return;
      }
      const work = Promise.resolve().then(task);
      background = work;
      const settled = () => { background = undefined; };
      work.then(settled, settled);
      return work;
    },
    async read(signal, task, defer) {
      readers++;
      try {
        if (signal?.aborted) return defer();
        if (background && !await waitForCatalogSweep(background, signal, waitMs)) return defer();
        return signal?.aborted ? defer() : await task();
      } finally {
        readers--;
        if (!readers && retry) {
          const scheduleAgain = retry;
          retry = undefined;
          scheduleAgain();
        }
      }
    },
  };
}

export function createPrintingFeedFetcher(gate, readMain) {
  return async (url, init) => {
    const req = new Request(url, init);
    if (req.method !== "GET" || !req.url.startsWith(mainOrigin + "/api/printing-workspace-feed?"))
      throw new Error("Неизвестный адрес ленты Печати.");
    // Stock lists have their own revisions and do not read the supply snapshot.
    if (new URL(req.url).searchParams.get("stock") === "1") return readMain(req);

    return gate.read(req.signal, async () => {
      // A manager can still be saving a supply. Retry only a busy read, never
      // a write or a changed revision. Keep the original request deadline.
      for (const ms of [200, 500, 1000]) {
        const response = await readMain(req);
        if (response.status !== 409) return response;
        const reason = await response.clone().json().catch(() => null);
        if (reason?.error !== "assembly_v2_source_busy") return response;
        await response.body?.cancel();
        await delay(ms, undefined, { signal: req.signal });
      }
      return readMain(req);
    }, () => new Response(null, { status: 409 }));
  };
}

const bitrixOrigin = "https://kaleidoskop.bitrix24.ru";
const bitrixMethods = new Set([
  "imbot.chat.user.list", "imbot.message.add", "imbot.v2.File.upload",
  "imbot.v2.Chat.Message.update", "user.get",
]);
const hexKey = /^[a-f0-9]{64}$/;
const sha = value => createHash("sha256").update(value).digest("hex");

export function createPrintingDatabaseAccess() {
  // The local D1 emulator and the direct SQLite import share one database file.
  let pending = Promise.resolve();
  let db;
  function run(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }
  function connect(database) {
    function wrap(statement) {
      return {
        statement,
        bind: (...params) => wrap(statement.bind(...params)),
        first: (...args) => run(() => statement.first(...args)),
        all: () => run(() => statement.all()),
      };
    }
    db = {
      prepare: sql => wrap(database.prepare(sql)),
      batch: statements => run(() => database.batch(statements.map(item => item.statement))),
    };
    return db;
  }
  async function fetch(request) {
    if (request.url !== "https://printing-d1.internal/query" || request.method !== "POST")
      return new Response(null, { status: 404 });
    if (!db) return new Response(null, { status: 503 });
    const queries = await request.json().catch(() => null);
    if (!Array.isArray(queries) || !queries.length ||
        queries.some(query => typeof query?.sql !== "string" || !Array.isArray(query.params)))
      return new Response(null, { status: 400 });
    try {
      const statements = queries.map(({ sql, params }) => db.prepare(sql).bind(...params));
      return Response.json(await db.batch(statements));
    } catch { return new Response(null, { status: 503 }); }
  }
  return { run, connect, fetch };
}

export function createPrintingDeadlineReader(read, { deadlineMs = 2500, cacheMs = 10_000 } = {}) {
  const entries = new Map();
  return department => {
    const cached = entries.get(department);
    if (cached?.pending || cached?.expiresAt > Date.now()) return cached.result;

    let timer;
    const completion = Promise.resolve().then(() => read(department)).catch(() => null);
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), deadlineMs); });
    const entry = {
      pending: true,
      expiresAt: 0,
      result: Promise.race([completion, deadline]).finally(() => clearTimeout(timer)),
    };
    entries.set(department, entry);
    // Let the loopback body finish even when the visible response omits deadlines.
    // A later poll can use the completed read without starting a second one.
    void completion.then(value => {
      entry.pending = false;
      entry.expiresAt = Date.now() + cacheMs;
      entry.result = Promise.resolve(value);
    });
    return entry.result;
  };
}
const importedRepair = Object.freeze({
  article: "AD0003.A6031",
  title: "OZON Москва 2й магазин (30.11.26)",
  shipmentId: "RITM-SUPPLY-d858260e-df2f-4ca4-b436-adb3545d3ea8",
  sourceSupplyId: "1hojhKS4Av_yy5sUMJcsoeJ_MQRU3V5g9P-fP61PO6Cs:197466289",
  sourceRowId: "197466289::ritm-d858260e-df2f-4ca4-b436-adb3545d3ea8-28:32",
  externalId: "RITM-SUPPLY-d858260e-df2f-4ca4-b436-adb3545d3ea8|uid:ritm-d858260e-df2f-4ca4-b436-adb3545d3ea8-28|AD0003.A6031",
  operationId: "5266753b-8c8a-4f5c-90fc-ef63e8a4c295",
  market: "OZON",
  store: "2",
  plan: 18,
  sheetsPerUnit: 5,
  xeroxMultiple: 6,
});
const hmac = (key, value) => createHmac("sha256", key).update(value).digest("hex");
const canonical = value => String(value ?? "").trim().normalize("NFC").toLocaleUpperCase("ru-RU");
const supplyId = /^RITM-SUPPLY-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const legacySupplyId = /^RITM-(?:ROLL|BOX)-\d{1,15}$/;
const catalogReads = new Set(["/api/catalog", "/api/catalog/entry", "/api/catalog/photo", "/api/catalog/media", "/api/labels/file", "/api/labels/image"]);
const mainToAssembly = new Set([
  "POST /api/ritm/production-catalog", "POST /api/ritm/production-extensions",
  "POST /api/ritm/catalog-route-changes", "POST /api/ritm/catalog-route-probe", "POST /api/ritm/catalog-route-hold",
  "POST /api/ritm/arkady-catalog", "POST /api/ritm/arkady/catalog/wb-intake",
  "GET /api/ritm/work-report", "POST /api/ritm/dispatch-report", "GET /api/ritm/warehouse",
  "POST /api/ritm/warehouse/dispatch", "POST /api/ritm/retire-shipments",
]);
const browserHeaders = new Set(["accept", "accept-language", "content-type", "cookie", "if-none-match",
  "if-modified-since", "range", "origin", "referer", "sec-fetch-site"]);
const signedAssemblyPaths = new Set(["/api/ritm/deliver", ...Array.from(mainToAssembly, route => route.split(" ")[1])]);

export async function forwardStaffBitrixRequest(app, req, fetcher = fetch) {
  const url = new URL(req.url);
  if (app !== "main" || req.method !== "POST" || url.origin !== bitrixOrigin ||
      url.username || url.password || url.search || url.hash ||
      !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") || "")) return null;
  const endpoint = /^\/rest\/\d+\/[A-Za-z0-9]+\/([^/]+)$/.exec(url.pathname);
  if (!endpoint || !bitrixMethods.has(endpoint[1])) return null;

  try {
    const response = await fetcher(url.href, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: await req.arrayBuffer(),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return new Response(null, { status: 502 });
    }
    return new Response(response.body, {
      status: response.status,
      headers: { "content-type": response.headers.get("content-type") || "application/json" },
    });
  } catch {
    // Transport errors can include the webhook URL. Keep it inside the gateway.
    return new Response(null, { status: 502 });
  }
}

export function printingLayoutBlock(row, { printed, status, approved, requiredExtensions }) {
  const extension = canonical(row.extension);
  // Existing X rows can predate the approval requirement, even when already taken.
  const requireXApproval = extension === "X" && (!requiredExtensions || requiredExtensions.has(extension));
  if (!requireXApproval && (row.taken || printed || row.rolls?.length)) return null;
  if (status === "disabled") return { error: "layout_disabled", message: "Макет отключён. Причина указана в реестре макетов." };
  const needsLayout = !requiredExtensions || requiredExtensions.has(extension) || row.catalogMissing === true;
  const article = canonical(row.article);
  const unconfirmed = status ? status !== "approved" : (requireXApproval || row.layoutCheckPending === true) &&
    !approved.has(JSON.stringify([article, extension])) && !approved.has(JSON.stringify([article, ""]));
  if (needsLayout && unconfirmed) {
    return {
      error: "layout_pending",
      message: status === "designer" ? "Макет у дизайнера. Позиция станет доступна после проверки."
        : status === "review" ? "Макет на проверке. Позиция станет доступна после подтверждения."
        : requireXApproval ? "Нужен макет. Передайте артикул дизайнеру и дождитесь согласования."
        : "Ожидается задача на макет. Обновите список после подтверждения.",
    };
  }
  if (row.layoutMultiplicityPending === true) {
    return {
      error: "layout_print_format_pending",
      message: row.layoutMultiplicityReason ||
        "Уточните кратность и согласуйте количество с менеджером, если оно не делится по макету.",
    };
  }
  return null;
}

function required(condition, message) {
  if (!condition) throw new Error(message);
}

export async function officeLayoutFiles(pairs, root = layoutRoot, library = root === layoutRoot ? workingLibrary : null) {
  const valid = value => typeof value === "string" && value === value.trim() &&
    /^[\p{L}\p{N}._() -]{1,140}$/u.test(value.normalize("NFC")) && !value.includes("..");
  const canonical = value => value.normalize("NFC").toLocaleUpperCase("ru-RU");
  const exact = new Map(), generic = new Map();
  const requests = pairs.map(({ article, extension = "" }) => {
    const request = { result: { found: false } };
    if (!valid(article) || (extension !== "" && !valid(extension))) return request;
    const sku = canonical(article), requested = canonical(extension);
    const key = requested ? `${sku}(${requested})` : sku;
    if (requested) request.lookup = { article: sku, extension: requested };
    const index = requested ? exact : generic;
    const matches = index.get(key) || [];
    matches.push({ request, suffix: requested });
    index.set(key, matches);
    return request;
  });
  if (!exact.size && !generic.size) return requests.map(request => request.result);
  const base = await realpath(root);
  const folders = [base];
  let scanned = 0;
  while (folders.length) {
    const folder = folders.pop();
    if (path.relative(folder, await realpath(folder))) continue;
    const entries = await readdir(folder, { withFileTypes: true });
    scanned += entries.length;
    if (scanned > 20000) throw new Error("Слишком много файлов для однозначной проверки.");
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        folders.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = canonical(entry.name);
      if (!name.endsWith(".CDR")) continue;
      const stem = name.slice(0, -4);
      const matches = [...(exact.get(stem) || []), ...(generic.get(stem) || [])];
      // The final suffix can follow an article that already has parentheses.
      const opening = stem.lastIndexOf("(");
      if (opening > 0 && stem.endsWith(")")) {
        const suffix = stem.slice(opening + 1, -1);
        if (valid(suffix) && !/[()]/u.test(suffix)) {
          for (const { request } of generic.get(stem.slice(0, opening)) || []) matches.push({ request, suffix });
        }
      }
      const unresolved = matches.filter(({ request }) => !request.result.ambiguous);
      if (!unresolved.length) continue;
      const actual = await realpath(child);
      const relative = path.relative(base, actual);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
      const stat = await lstat(actual);
      if (!stat.isFile() || stat.size === 0) continue;
      for (const { request, suffix } of unresolved) {
        request.result = request.result.found ? { found: false, ambiguous: true } :
          { found: true, name: entry.name, path: actual, extension: suffix };
      }
    }
  }
  // A designer's new submission takes precedence over a previously printed file.
  if (library) await fillLibraryMatches(requests, library);
  return requests.map(request => request.result);
}

export async function officeLayoutFile(article, extension = "", root = layoutRoot) {
  return (await officeLayoutFiles([{ article, extension }], root))[0];
}

function checkOffice(access, cutterEmployee) {
  required(access?.version === 1 && hexKey.test(access.collectorToken || "") &&
    hexKey.test(access.sessionSecret || "") && access.collectorToken !== access.sessionSecret,
  "Для Сборки требуется существующий файл штатного доступа.");
  const departments = cutterEmployee ? ["box", "roll", "cutter"] : ["box", "roll"];
  if (cutterEmployee !== undefined && cutterEmployee !== null) {
    required(typeof cutterEmployee === "string" && cutterEmployee.trim().length > 0 && cutterEmployee.length <= 100,
      "Не удалось определить действующего резчика.");
  }
  const result = {};
  for (const department of departments) {
    const record = access.printing?.[department];
    required(/^[a-f0-9]{32}$/.test(record?.salt || "") && /^\d{4}$/.test(record?.pin || ""),
      "Для участка не настроен штатный PIN.");
    result[department] = { salt: record.salt, hash: scryptSync(record.pin, record.salt, 32).toString("hex") };
  }
  if (cutterEmployee) result.cutter.employee = cutterEmployee;
  return result;
}

async function seededDatabase(folder, stageRoot) {
  const root = await realpath(folder);
  required(path.relative(stageRoot, root) === path.relative(stageRoot, folder) &&
    !path.relative(stageRoot, root).startsWith(".."), "Папка рабочей копии перенаправлена.");
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(entry.name));
  required(files.length === 1, "Не найдена однозначная восстановленная база.");
  const file = path.join(files[0].parentPath, files[0].name);
  required(path.relative(stageRoot, await realpath(file)) === path.relative(stageRoot, file) &&
    (await lstat(file)).size > 0, "Проверьте рабочую копию базы.");
  return file;
}

function existingOwnerIds(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_schema WHERE name='ritm_owner_pin_credentials'").get();
    if (!table) return [];
    return db.prepare("SELECT DISTINCT owner_id FROM ritm_owner_pin_credentials").all()
      .map(row => row.owner_id).filter(id => typeof id === "string" && id.length <= 200 && !id.includes(","));
  } finally { db.close(); }
}

export async function ensureWarehouseReceiptScope(filename, stageRoot) {
  // The staff launcher uses a restored Assembly database whose schema is not
  // managed by the Assembly deployment migrator. Mirror its migration 0036.
  const columns = ["market", "store"];
  const db = new DatabaseSync(filename);
  try {
    const table = () => db.prepare("PRAGMA table_info(av2_warehouse_receipts)").all();
    const schema = table();
    required(schema.some(column => column.name === "carton_id") && columns.every(name =>
      schema.every(column => column.name !== name || (column.type === "TEXT" && column.notnull === 0))),
    "Не подтверждена структура складских позиций Сборки.");
    const pending = columns.filter(name => !schema.some(column => column.name === name));
    if (!pending.length) return;

    const backupFolder = await mkdtemp(path.join(stageRoot, "warehouse-receipt-scope-backup-"));
    await backup(db, path.join(backupFolder, "assembly.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const column of pending) db.exec(`ALTER TABLE av2_warehouse_receipts ADD COLUMN ${column} TEXT`);
      required(columns.every(name => table().some(column => column.name === name)),
        "Не удалось обновить складские позиции Сборки.");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}


// Match the Assembly application migration 0038 exactly. The office database
// is restored local SQLite; it is not managed by the deployment migrator.
const catalogFamilySeenMigration = String.raw`-- A null first-seen date denotes an article known before tracking started.
-- Keep this registry independent of replaceable imports and managed card edits.
CREATE TABLE av2_catalog_family_seen (
  base_sku text primary key not null,
  first_seen_at text
);
--> statement-breakpoint
CREATE INDEX av2_catalog_family_seen_at ON av2_catalog_family_seen(first_seen_at);
--> statement-breakpoint
-- Baseline existing and historical published cards, including retired managed
-- identities. A staging import has not introduced its products yet.
INSERT OR IGNORE INTO av2_catalog_family_seen(base_sku,first_seen_at)
SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
  THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END, NULL
FROM (
  SELECT e.market,upper(trim(e.sku)) sku FROM av2_catalog_entries e
  JOIN av2_catalog_imports i ON i.id=e.import_id
  WHERE i.state<>'staging' OR i.id=(SELECT active_catalog_id FROM av2_meta WHERE id=1)
  UNION ALL
  SELECT market,upper(trim(sku)) FROM av2_catalog_products
  UNION ALL
  SELECT r.market,upper(trim(r.sku)) FROM av2_catalog_references r
  JOIN av2_catalog_imports i ON i.id=r.import_id
  WHERE i.state<>'staging' OR i.id=(SELECT active_catalog_id FROM av2_meta WHERE id=1)
) WHERE length(sku)>0;
--> statement-breakpoint
-- Managed creations are transactional with the catalog save. The explicit
-- UPSERT conflict clause is needed inside triggers on existing UPSERT writers.
-- also covers auto-created marketplace counterparts and older worker writers.
CREATE TRIGGER av2_catalog_family_seen_product_insert AFTER INSERT ON av2_catalog_products
WHEN length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Record the moment of activation, not the staging upload time. This also
-- works for activation performed by a previously loaded worker version.
CREATE TRIGGER av2_catalog_family_seen_activate_insert AFTER INSERT ON av2_meta
WHEN NEW.id=1 AND NEW.active_catalog_id IS NOT NULL
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT market,upper(trim(sku)) sku FROM av2_catalog_entries WHERE import_id=NEW.active_catalog_id)
  WHERE length(sku)>0 ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER av2_catalog_family_seen_activate_update AFTER UPDATE OF active_catalog_id ON av2_meta
WHEN NEW.id=1 AND NEW.active_catalog_id IS NOT NULL AND NEW.active_catalog_id IS NOT OLD.active_catalog_id
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT market,upper(trim(sku)) sku FROM av2_catalog_entries WHERE import_id=NEW.active_catalog_id)
  WHERE length(sku)>0 ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Direct additions to the already active import (including maintenance tools)
-- are also actual catalog introductions. Normal staging uploads are excluded.
CREATE TRIGGER av2_catalog_family_seen_entry_insert AFTER INSERT ON av2_catalog_entries
WHEN NEW.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1) AND length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- A quality reference represents a restored or inferred identity, not a new
-- product. Do not mask an already known first-seen date.
CREATE TRIGGER av2_catalog_family_seen_reference_insert AFTER INSERT ON av2_catalog_references
WHEN length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,NULL
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Existing rename/correction workflow creates a new managed identity and then
-- appends the previous/next snapshots. Inherit the earliest known date in the
-- same command, even when an older worker is running during rollback.
CREATE TRIGGER av2_catalog_family_seen_identity_correction AFTER INSERT ON av2_quality_repairs
WHEN NEW.kind='catalog.edit' AND json_type(NEW."before",'$.sku')='text' AND json_type(NEW."after",'$.sku')='text'
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT new_base,seen.first_seen_at FROM (
    SELECT CASE WHEN old_market='OZON' AND substr(old_sku,-4)='(OZ)' AND length(rtrim(substr(old_sku,1,length(old_sku)-4)))>0
      THEN rtrim(substr(old_sku,1,length(old_sku)-4)) ELSE old_sku END old_base,
      CASE WHEN new_market='OZON' AND substr(new_sku,-4)='(OZ)' AND length(rtrim(substr(new_sku,1,length(new_sku)-4)))>0
      THEN rtrim(substr(new_sku,1,length(new_sku)-4)) ELSE new_sku END new_base
    FROM (
      SELECT upper(trim(json_extract(NEW."before",'$.sku'))) old_sku,json_extract(NEW."before",'$.market') old_market,
        upper(trim(json_extract(NEW."after",'$.sku'))) new_sku,json_extract(NEW."after",'$.market') new_market
    )
  ) identities LEFT JOIN av2_catalog_family_seen seen ON seen.base_sku=identities.old_base
  WHERE length(old_base)>0 AND length(new_base)>0 AND old_base<>new_base
  ON CONFLICT(base_sku) DO UPDATE SET first_seen_at=CASE
    WHEN first_seen_at IS NULL OR excluded.first_seen_at IS NULL THEN NULL
    ELSE min(first_seen_at,excluded.first_seen_at) END;
END;
`;

function catalogFamilySeenInstalled(db) {
  const normalize = sql => sql.trim().replace(/;$/, "").replace(/\r\n/g, "\n");
  const expected = new Map();
  for (const statement of catalogFamilySeenMigration.split("\n--> statement-breakpoint\n")) {
    const creation = statement.match(/(?:^|\n)(CREATE (TABLE|INDEX|TRIGGER) (av2_catalog_family_seen(?:_[a-z_]+)?)[\s\S]*)$/u);
    if (creation) expected.set(creation[3], { type: creation[2].toLowerCase(), sql: normalize(creation[1]) });
  }
  required(expected.size === 8, "Не подтверждён состав миграции справочника 0038.");
  const actual = db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name='av2_catalog_family_seen' OR name GLOB 'av2_catalog_family_seen_*'").all();
  if (!actual.length) return false;
  required(actual.length === expected.size && actual.every(({ name, type, sql }) =>
    expected.get(name)?.type === type && typeof sql === "string" && expected.get(name).sql === normalize(sql)),
  "Миграция 0038 установлена частично или изменена. Сборка не запущена для защиты справочника.");
  return true;
}

export async function ensureCatalogFamilySeen(filename, stageRoot) {
  const relative = path.relative(stageRoot, filename);
  required(relative && !relative.startsWith("..") && !path.isAbsolute(relative) &&
    path.relative(stageRoot, await realpath(filename)) === relative,
  "Не подтверждён путь рабочей базы Сборки.");
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout=10000");
    if (catalogFamilySeenInstalled(db)) return;
    const backupFolder = await mkdtemp(path.join(stageRoot, "catalog-family-seen-backup-"));
    const saved = path.join(backupFolder, "assembly.sqlite");
    await backup(db, saved);
    const check = new DatabaseSync(saved, { readOnly: true });
    try { required(check.prepare("PRAGMA quick_check").get().quick_check === "ok", "Не подтверждена резервная копия Сборки."); }
    finally { check.close(); }
    db.exec("BEGIN IMMEDIATE");
    try {
      required(!catalogFamilySeenInstalled(db), "Структура справочника изменилась во время резервного копирования.");
      db.exec(catalogFamilySeenMigration);
      required(catalogFamilySeenInstalled(db), "Не удалось подтвердить миграцию справочника 0038.");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    console.log("Миграция справочника 0038 подтверждена.");
  } finally { db.close(); }
}

const searchIndexMigration = String.raw`-- Slim transactional projection for grouped search. Original JSON stays authoritative.
CREATE TABLE av2_search (
 src text not null, source_id text not null, import_id text, entry_id text not null,
 market text, store text, base_sku text, search text, machine text,
 retired integer, barcode, wb_id, barcodes text, aliases text,
 primary key(src,source_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX av2_search_scope ON av2_search(src,import_id,entry_id);
--> statement-breakpoint
INSERT INTO av2_search SELECT 'e',e.id,e.import_id,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),NULL FROM av2_catalog_entries e;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_insert AFTER INSERT ON av2_catalog_entries
BEGIN
  INSERT INTO av2_search VALUES('e',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_update AFTER UPDATE ON av2_catalog_entries
BEGIN
  DELETE FROM av2_search WHERE src='e' AND source_id=OLD.id;
  INSERT INTO av2_search VALUES('e',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_delete AFTER DELETE ON av2_catalog_entries
BEGIN
  DELETE FROM av2_search WHERE src='e' AND source_id=OLD.id;
END;
--> statement-breakpoint
INSERT INTO av2_search SELECT 'r',e.id,e.import_id,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),json_extract(e.data,'$.aliases') FROM av2_catalog_references e;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_insert AFTER INSERT ON av2_catalog_references
BEGIN
  INSERT INTO av2_search VALUES('r',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),json_extract(NEW.data,'$.aliases'));
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_update AFTER UPDATE ON av2_catalog_references
BEGIN
  DELETE FROM av2_search WHERE src='r' AND source_id=OLD.id;
  INSERT INTO av2_search VALUES('r',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),json_extract(NEW.data,'$.aliases'));
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_delete AFTER DELETE ON av2_catalog_references
BEGIN
  DELETE FROM av2_search WHERE src='r' AND source_id=OLD.id;
END;
--> statement-breakpoint
INSERT INTO av2_search SELECT 'p',e.entry_id,NULL,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),NULL FROM av2_catalog_products e;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_insert AFTER INSERT ON av2_catalog_products
BEGIN
  INSERT INTO av2_search VALUES('p',NEW.entry_id,NULL,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_update AFTER UPDATE ON av2_catalog_products
BEGIN
  DELETE FROM av2_search WHERE src='p' AND source_id=OLD.entry_id;
  INSERT INTO av2_search VALUES('p',NEW.entry_id,NULL,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_delete AFTER DELETE ON av2_catalog_products
BEGIN
  DELETE FROM av2_search WHERE src='p' AND source_id=OLD.entry_id;
END;
`;
function searchIndexInstalled(db) {
  const normalize = sql => sql.trim().replace(/;$/, "").replace(/\r\n/g, "\n");
  const expected = new Map();
  for (const statement of searchIndexMigration.split("\n--> statement-breakpoint\n")) {
    const creation = statement.match(/(?:^|\n)(CREATE (TABLE|INDEX|TRIGGER) (av2_search(?:_[a-z_]+)?)[\s\S]*)$/u);
    if (creation) expected.set(creation[3], { type: creation[2].toLowerCase(), sql: normalize(creation[1]) });
  }
  required(expected.size === 11, "Не подтверждён состав миграции справочника 0039.");
  const actual = db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name='av2_search' OR name GLOB 'av2_search_*'").all();
  if (!actual.length) return false;
  required(actual.length === expected.size && actual.every(({ name, type, sql }) =>
    expected.get(name)?.type === type && typeof sql === "string" && expected.get(name).sql === normalize(sql)),
  "Миграция 0039 установлена частично или изменена. Сборка не запущена для защиты справочника.");
  return true;
}

export async function ensureSearchIndex(filename, stageRoot) {
  const relative = path.relative(stageRoot, filename);
  required(relative && !relative.startsWith("..") && !path.isAbsolute(relative) &&
    path.relative(stageRoot, await realpath(filename)) === relative,
  "Не подтверждён путь рабочей базы Сборки.");
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA busy_timeout=10000");
    if (searchIndexInstalled(db)) return;
    const backupFolder = await mkdtemp(path.join(stageRoot, "search-index-backup-"));
    const saved = path.join(backupFolder, "assembly.sqlite");
    await backup(db, saved);
    const check = new DatabaseSync(saved, { readOnly: true });
    try { required(check.prepare("PRAGMA quick_check").get().quick_check === "ok", "Не подтверждена резервная копия Сборки."); }
    finally { check.close(); }
    db.exec("BEGIN IMMEDIATE");
    try {
      required(!searchIndexInstalled(db), "Структура справочника изменилась во время резервного копирования.");
      db.exec(searchIndexMigration);
      required(searchIndexInstalled(db), "Не удалось подтвердить миграцию справочника 0039.");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    console.log("Миграция справочника 0039 подтверждена.");
  } finally { db.close(); }
}

function signed(key, method, route, body) {
  const at = String(Date.now());
  const nonce = randomUUID();
  const fields = [1, method, route, at, nonce];
  if (body !== undefined) fields.push(sha(body));
  return { "x-assembly-v2-at": at, "x-assembly-v2-nonce": nonce,
    "x-assembly-v2-signature": hmac(key, JSON.stringify(fields)) };
}

export async function withPrintingSupplyDeadlines(request, response, readDeadlines) {
  const { pathname, searchParams } = new URL(request.url);
  const department = searchParams.get("department");
  if (request.method !== "GET" || pathname !== "/api/printing-workspace" || !response.ok ||
      !response.headers.get("content-type")?.includes("application/json") ||
      !["box", "roll"].includes(department) ||
      ["supply", "search", "journal"].some(param => searchParams.has(param))) return response;

  try {
    const data = await response.clone().json();
    if (!Array.isArray(data?.supplies) || !data.supplies.some(supply => supply.kind !== "stock")) return response;
    const deadlines = await readDeadlines(department);
    if (!Array.isArray(deadlines) || !deadlines.length) return response;
    const byId = new Map(deadlines.map(({ id, readyAt }) => [id, readyAt]));
    const supplies = data.supplies.map(supply => {
      const deadline = byId.get(supply.id);
      return supply.kind !== "stock" && typeof deadline === "string" && Number.isFinite(Date.parse(deadline))
        ? { ...supply, printDeadline: deadline } : supply;
    });
    const headers = new Headers(response.headers);
    for (const name of ["content-length", "content-encoding", "etag"]) headers.delete(name);
    return Response.json({ ...data, supplies }, { status: response.status, headers });
  } catch {
    return response;
  }
}

// The control center reads the two office databases without exposing SQL to the browser.
export async function controlFacts(request, assemblyDb, printingDb) {
  if (request.url !== "https://ritm-position.internal/control" || !["GET","POST"].includes(request.method))
    return new Response(null, {status:404});
  const target=request.method==="POST"?await request.json():null;
  const [sync, assembly, printing, history] = await Promise.all([
    target ? null : assemblyDb.prepare("SELECT status,checked_at AS checkedAt,report FROM av2_ritm_sync WHERE id=1").first(),
    assemblyDb.prepare(`SELECT s.origin_shipment_id shipment,p.external_id position,s.market,s.store,p.plan,
      p.sku,coalesce(t.packing,0) packed,coalesce(t.boxed,0) boxed,
      ${target?.checkCartons ? `exists(
        select 1 from av2_all_allocations x join av2_cartons c on c.id=x.carton_id
        where x.position_id=p.id and x.removed_at is null and
          (c.dispatch_id is not null or exists(
            select 1 from av2_all_allocations other join av2_positions q on q.id=other.position_id
            where other.carton_id=c.id and other.removed_at is null and q.supply_id<>s.id
          ))) cartonConflict,` : ""}

      exists(select 1 from av2_work w where w.position_id=p.id) worked,
      exists(select 1 from av2_all_allocations x where x.position_id=p.id and x.removed_at is null) allocated,
      (select coalesce(sum(x.qty),0) from av2_all_allocations x join av2_cartons c on c.id=x.carton_id
        join av2_dispatches d on d.id=c.dispatch_id where x.position_id=p.id and x.removed_at is null and d.sent_at is not null and d.state='sent' and c.state='closed') sent
      FROM av2_positions p JOIN av2_supplies s ON s.id=p.supply_id LEFT JOIN av2_position_totals t ON t.position_id=p.id
      WHERE s.is_demo=0 AND s.origin_shipment_id is not null AND s.source_active=1 AND p.source_active=1 AND (? IS NULL OR s.origin_shipment_id=?)`).bind(target?.shipment??null,target?.shipment??null).all(),
    printingDb.prepare(`SELECT s.id supply,p.row_id rowId,p.plan,p.printed,p.cut,p.revision,
      ${target?.checkCartons ? `json_extract(p.payload,'$.machine') machine,json_extract(p.payload,'$.extension') extension,` : ""}
      json_extract(p.payload,'$.article') article,(coalesce(json_extract(p.payload,'$.taken'),0)>0 or coalesce(json_array_length(p.payload,'$.rolls'),0)>0) taken
      FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      WHERE s.kind='supply' AND s.retired=0 AND p.stock_archived=0 AND (? IS NULL OR s.id=?)`).bind(target?.supply??null,target?.supply??null).all(),
    target ? {results:[]} : assemblyDb.prepare(`SELECT created_at atTime,kind,
      json_extract("after",'$.sku') article,json_extract("after",'$.market') market,json_extract("after",'$.store') store,
      json_extract("before",'$.machine') oldMachine,json_extract("before",'$.printExtension') oldCode,
      json_extract("after",'$.machine') machine,json_extract("after",'$.printExtension') code,
      json_extract("before",'$.size') oldSize,json_extract("after",'$.size') size,
      json_extract("before",'$.sheetsPerUnit') oldSheets,json_extract("after",'$.sheetsPerUnit') sheets
      FROM av2_quality_repairs WHERE kind IN ('catalog.edit','catalog.assignStore') AND json_valid("after")
      AND json_valid("before") ORDER BY rowid DESC LIMIT 3000`).all(),
  ]);
  const report=JSON.parse(sync?.report || "{}");
  return Response.json({status:sync?.status,checkedAt:sync?.checkedAt,issues:report.issues?.length,
    assembly:assembly.results,printing:printing.results,history:history.results});
}

// Read the actual downstream IDs while Main holds its production lease. The
// client cannot call this binding or supply its own list of retirement IDs.
export async function readPositionTargets(request, assemblyDb, printingDb) {
  if (request.method !== "POST" || request.url !== "https://ritm-position.internal/targets")
    return new Response(null, { status: 404 });
  if (!assemblyDb || !printingDb) return new Response(null, { status: 503 });
  const { shipmentIds, supplyIds, article } = await request.json();
  const ids = list => Array.isArray(list) && list.length > 0 && list.length <= 1000 &&
    list.every(id => typeof id === "string" && id.length > 0 && id.length <= 160);
  if (!ids(shipmentIds) || !ids(supplyIds) || typeof article !== "string" || !article || article.length > 240)
    return new Response(null, { status: 400 });
  const [assembly, printing] = await Promise.all([
    assemblyDb.prepare(`select s.origin_shipment_id shipmentId,s.title,s.market,s.store,
        p.external_id positionId,p.plan
      from av2_supplies s join av2_positions p on p.supply_id=s.id
      where s.origin_shipment_id in (select value from json_each(?)) and s.is_demo=0
        and s.source_active=1 and p.sku=? and instr(p.external_id,'|manual:')=0
        and not exists(select 1 from av2_quality_repairs a where a.id='ritm-position:'||p.external_id
          and a.kind='ritm.positionRetired') limit 501`).bind(JSON.stringify(shipmentIds), article).all(),
    printingDb.prepare(`select s.id supplyId,s.name title,s.department,p.row_id rowId,p.plan,
        coalesce(json_extract(p.payload,'$.rawUid'),'') rawUid,
        json_extract(p.payload,'$.catalogStore') store
      from printing_supplies s join printing_positions p on p.supply_id=s.id
      where s.id in (select value from json_each(?)) and s.kind='supply' and s.retired=0
        and p.stock_archived=0 and json_extract(p.payload,'$.article')=? limit 501`)
      .bind(JSON.stringify(supplyIds), article).all(),
  ]);
  return Response.json({ assembly: assembly.results, printing: printing.results });
}

// Cutting uses the same active print supplies and exposes a roll for work only once it is printed.
export async function readSupplyLaunchDelivery(request, assemblyDb, printingDb) {
  if (request.method !== "POST" || request.url !== "https://ritm-position.internal/supply-launch")
    return new Response(null, { status: 404 });
  if (!assemblyDb || !printingDb) return new Response(null, { status: 503 });
  const { shipmentId, supplyIds } = await request.json();
  if (typeof shipmentId !== "string" || !/^RITM-SUPPLY-[a-f0-9-]{36}$/i.test(shipmentId) ||
      !Array.isArray(supplyIds) || supplyIds.length < 1 || supplyIds.length > 2 ||
      !supplyIds.every(id => typeof id === "string" && /^RITM_LOCAL_D1_(?:BOX|ROLL)_PRINTING:[1-9]\d{0,14}$/.test(id)))
    return new Response(null, { status: 400 });
  const [assembly, printing] = await Promise.all([
    assemblyDb.prepare(`select count(*) rows,coalesce(sum(p.plan),0) quantity
      from av2_supplies s join av2_positions p on p.supply_id=s.id
      where s.origin_shipment_id=? and s.is_demo=0 and s.source_active=1
        and p.source_active=1 and substr(p.external_id,1,length(?)+1)=?||'|'`)
      .bind(shipmentId, shipmentId, shipmentId).first(),
    printingDb.prepare(`select s.id supplyId,count(*) rows,coalesce(sum(p.plan),0) quantity
      from printing_supplies s join printing_positions p on p.supply_id=s.id
      where s.id in (select value from json_each(?)) and s.kind='supply' and s.retired=0 and s.status='open'
        and p.stock_archived=0 group by s.id`).bind(JSON.stringify(supplyIds)).all(),
  ]);
  return Response.json({ assembly, printing: printing.results });
}

// The imported roster predates the local source. Retire only explicit IDs.
export function stageFeed(feed, active, activatedAt, retired = new Set(),
  { currentSupply, knownShipmentIds = [] } = {}) {
  required(Array.isArray(feed?.supplies) && feed.supplies.length <= 1000 &&
    Array.isArray(feed.activeShipmentIds) && feed.activeShipmentIds.length <= 1000 &&
    Array.isArray(feed.issues), "Главный РИТМ не подтвердил состав поставок.");
  const all = new Set(feed.activeShipmentIds);
  required(feed.supplies.every(s => typeof s?.shipmentId === "string" && all.has(s.shipmentId)) &&
    new Set(feed.supplies.map(s => s.shipmentId)).size === feed.supplies.length,
  "Главный РИТМ передал неоднозначный состав.");
  const tombstones = feed.retiredShipmentIds === undefined ? [] : feed.retiredShipmentIds;
  required(Array.isArray(tombstones) &&
    tombstones.every(id => typeof id === "string" && (supplyId.test(id) || legacySupplyId.test(id)) && !all.has(id)) &&
    new Set(tombstones).size === tombstones.length,
  "Главный РИТМ не подтвердил список поставок для архива Сборки.");
  const excluded = new Set([...retired, ...tombstones]);
  const supplies = feed.supplies.filter(s => supplyId.test(s.shipmentId) && !excluded.has(s.shipmentId) && Date.parse(s.createdAt) >= activatedAt);
  const added = new Set(supplies.map(s => s.shipmentId));
  const activeShipmentIds = [...new Set([...active.filter(id => !excluded.has(id)), ...added])].sort();
  required(activeShipmentIds.length <= 1000, "Превышен лимит активных поставок Сборки.");
  const updated = { ...feed, activeShipmentIds, supplies, issues: feed.issues.filter(issue => added.has(issue.shipmentId)) };
  const supplemental = excluded.has(currentSupply?.assembly.shipmentId) ? undefined : currentSupply;
  return appendCurrentAssemblySupply(updated, supplemental, knownShipmentIds);
}

export async function printingReleaseBindings(printingReleaseRoot) {
  if (!printingReleaseRoot) return {};
  const file = path.join(printingReleaseRoot, "printing-app", "release.json");
  const sizeLimit = 8 * 1024 * 1024;
  const stat = await lstat(file);
  required(stat.isFile() && stat.size > 0 && stat.size <= sizeLimit, "Некорректный файл выпуска Печати.");
  const bytes = await readFile(file);
  required(bytes.length === stat.size, "Размер файла выпуска Печати изменился.");
  const {layoutRegistry, boxRecovery, boxArchiveFacts, layoutWorkflowSeed} =
    JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  if (layoutWorkflowSeed !== undefined) {
    required(layoutWorkflowSeed?.version === 1 && typeof layoutWorkflowSeed.capturedAt === "string" &&
      Number.isFinite(Date.parse(layoutWorkflowSeed.capturedAt)) && Array.isArray(layoutWorkflowSeed.rows) &&
      layoutWorkflowSeed.rows.length > 0 && layoutWorkflowSeed.rows.length <= 10000,
    "Некорректный перенос подтверждённых макетов.");
  }
  return {...layoutRegistryBindings(layoutRegistry), ...boxRecoveryBindings(boxRecovery),
    ...(boxArchiveFacts !== undefined && { boxArchiveFacts: readBoxArchiveFacts(boxArchiveFacts) }),
    ...(layoutWorkflowSeed && { layoutWorkflowSeed })};
}

// Older package checks import this name directly.
export { printingReleaseBindings as printingLayoutBindings };

async function printingSession(fetchWorker, url, cookie) {
  const response = await fetchWorker("printing", new Request(new URL("/api/printing-access", url), {
    headers: { cookie: cookie || "" },
  }));
  return response.ok ? response.json() : null;
}

export async function forwardPrintingLayouts(req, headers, layoutPrintingCookie, {
  fetchWorker, layoutService, media, reconcilePrintingLayoutFormats, catalogRevision,
}) {
  const url = new URL(req.url);
  const view = url.searchParams.get("view");
  const designCookie = headers.get("cookie")?.startsWith("__Host-ritm_layout_designer=") ? headers.get("cookie") : "";
  if (["employee-session", "employee-sign-in", "employee-sign-out"].includes(view)) {
    const method = view === "employee-session" ? "GET" : "POST";
    if (req.method !== method) return Response.json({ ok: false }, { status: 405 });
    let payload;
    if (method === "POST") {
      if (headers.get("origin") !== url.origin || headers.get("sec-fetch-site") === "cross-site")
        return Response.json({ message: "Откройте действие в этой вкладке Печати." }, { status: 403 });
      if (!headers.get("content-type")?.startsWith("application/json"))
        return Response.json({ message: "Не удалось прочитать данные входа." }, { status: 415 });
      try { payload = await req.json(); }
      catch { return Response.json({ message: "Не удалось прочитать данные входа." }, { status: 400 }); }
    }
    return layoutService(method, "?action=" + view, payload, designCookie, headers.get("cf-connecting-ip"));
  }
  if (view === "status") {
    if (req.method !== "GET") return Response.json({ ok: false }, { status: 405 });
    const current = await printingSession(fetchWorker, url, headers.get("cookie"));
    if (!["roll", "box", "cutter"].includes(current?.department))
      return Response.json({ message: "Войдите в участок Печати." }, { status: 401 });
    return layoutService("GET");
  }
  if (!["GET", "POST"].includes(req.method)) return Response.json({ ok: false }, { status: 405 });
  const target = new URL("https://zzz:8671/api/layout-workflow");
  target.search = url.search;
  if (view === "catalog-revision") {
    if (req.method !== "GET") return new Response(null, {status:405});
    const access = layoutPrintingCookie && await printingSession(fetchWorker, url, layoutPrintingCookie);
    const designer = !access && designCookie && (await (await layoutService("GET", "?action=employee-session",
      undefined, designCookie)).json().catch(() => null))?.role === "designer";
    if (!access?.department && !designer) {
      const session = await fetchWorker("main", new Request(new URL("/api/runtime",target), {headers}));
      const state = session.ok && await session.json();
      if (!state?.authorized || state.mustChangePin) return new Response(null, {status:401});
    }
    return Response.json({catalogRevision: String(catalogRevision)}, {headers:{"cache-control":"no-store"}});
  }
  if (view === "photo") {
    if (req.method !== "GET") return new Response(null, { status: 405 });
    const printingRequest = layoutPrintingCookie
      ? new Request(url, { headers: { cookie: layoutPrintingCookie } }) : undefined;
    const designer = designCookie && (await (await layoutService("GET", "?action=employee-session",
      undefined, designCookie)).json().catch(() => null))?.role === "designer";
    return media.layoutPhoto(new Request(target, { headers }), url.searchParams.get("article"), printingRequest, designer);
  }
  if (req.method === "POST") {
    if (headers.get("origin") !== url.origin) return Response.json({ ok: false }, { status: 403 });
    headers.set("origin", target.origin);
  }
  const wire = { method: req.method, headers, ...(req.method === "POST" && { body: await req.arrayBuffer() }) };
  let update;
  if (req.method === "POST") {
    try { update = JSON.parse(new TextDecoder().decode(wire.body)); } catch { /* Upstream handles invalid data. */ }
  }
  const review = ["approve", "return", "delete-layout"].includes(update?.action);
  const registration = update?.action === "register-approved" ||
    (req.method === "GET" && ["capabilities", "register-options"].includes(view));
  let printingAccess;
  const currentPrintingAccess = () => printingAccess ??= layoutPrintingCookie
    ? printingSession(fetchWorker, url, layoutPrintingCookie).catch(() => null) : Promise.resolve(null);
  const signedCatalogRequest = (access, catalogView = view) => {
    const query = new URLSearchParams({ action: "printing-catalog", department: access.department,
      view: catalogView || "", q: url.searchParams.get("q") || "" });
    if (access.department === "box" && access.role === "reviewer") query.set("reviewer", "1");
    if (catalogView === "register-options") query.set("article", url.searchParams.get("article") || "");
    return layoutService(req.method, "?" + query, update);
  };
  let response;
  if (registration) {
    const current = await currentPrintingAccess();
    if (current?.department !== "box")
      return Response.json({ ok: false, error: "layout_box_required", message: "Добавлять готовые макеты можно со входом Бокса." },
        { status: current?.department ? 403 : 401 });
    response = await signedCatalogRequest(current);
  } else if (layoutPrintingCookie && (req.method === "GET" || update)) {
    const current = await currentPrintingAccess();
    if (current?.department === "box" && current.role === "reviewer") response = await signedCatalogRequest(current);
  }
  if (!response && designCookie && (req.method === "GET" || update)) {
    const query = new URLSearchParams(target.search);
    query.set("action", "printing-designer");
    response = await layoutService(req.method, "?" + query, update, designCookie);
  } else if (!response) {
    response = await fetchWorker("main", new Request(target, wire));
    if (response.ok && req.method === "GET" && layoutPrintingCookie && headers.has("cookie")) {
      const current = await currentPrintingAccess();
      if (current?.department === "box") {
        const [workspace, capabilities] = await Promise.all([
          response.clone().json().catch(() => null),
          Promise.resolve(signedCatalogRequest(current, "capabilities")).then(result => result.json()).catch(() => null),
        ]);
        if (workspace?.ok === true) {
          await response.body?.cancel();
          response = Response.json({ ...workspace,
            ...(workspace.role === "observer" && { role: "reviewer", canReview: true }),
            ...(capabilities?.canRegisterApproved === true && { canRegisterApproved: true,
              registerApprovedOptions: capabilities.registerApprovedOptions }),
            ...(capabilities?.canDeleteLayout === true && { canDeleteLayout: true }),
          });
        }
      }
    }
  }
  const nativeRoleDenied = !designCookie && review && layoutPrintingCookie && response.status === 403 &&
    (await response.clone().json().catch(() => null))?.error === "layout_role";
  if (!registration && (response.status === 401 || nativeRoleDenied) && layoutPrintingCookie) {
    if (req.method === "GET" || review || ["edit-approved", "set-availability", "set-availability-batch"].includes(update?.action)) {
      const current = await currentPrintingAccess();
      if (["box", "roll", "cutter"].includes(current?.department) && (!review || current.department === "box")) {
        await response.body?.cancel();
        response = await signedCatalogRequest(current);
      }
    }
  }
  if (req.method === "POST" && response.ok) {
    const { task } = await response.clone().json().catch(() => ({}));
    if (task?.status === "approved") await reconcilePrintingLayoutFormats().catch(() => undefined);
  }
  return media.decorate("printing", req, response);
}

function layoutRegistryBindings(layoutRegistry) {
  if (layoutRegistry === undefined) return {};
  const error = "Некорректный реестр макетов рулонной печати.";
  required(layoutRegistry?.version === 1 && typeof layoutRegistry.capturedAt === "string" &&
    Number.isFinite(Date.parse(layoutRegistry.capturedAt)) &&
    new Date(layoutRegistry.capturedAt).toISOString() === layoutRegistry.capturedAt &&
    Array.isArray(layoutRegistry.articles) && layoutRegistry.articles.length > 0 && layoutRegistry.articles.length <= 100000, error);
  const seen = new Set();
  for (const article of layoutRegistry.articles) {
    required(typeof article === "string" && article.length > 0 && article.length <= 240 && !article.startsWith("#") &&
      article === article.trim() && !/[\u0000-\u001f\u007f]/u.test(article), error);
    const key = article.normalize("NFC").toLocaleUpperCase("ru-RU");
    required(!seen.has(key), error);
    seen.add(key);
  }
  const {version, capturedAt, articles} = layoutRegistry;
  const serialized = JSON.stringify({version, capturedAt, articles});
  required(serialized.length <= 2_000_000, error);
  return { PRINTING_LAYOUT_REGISTRY: serialized };
}

function boxRecoveryBindings(recovery) {
  if (recovery === undefined) return {};
  const error = "Некорректный список возвращённых позиций Бокса.";
  required(recovery?.version === 1 && Object.keys(recovery).sort().join(",") === "capturedAt,rows,version" &&
    typeof recovery.capturedAt === "string" && Number.isFinite(Date.parse(recovery.capturedAt)) &&
    new Date(recovery.capturedAt).toISOString() === recovery.capturedAt &&
    Array.isArray(recovery.rows) && recovery.rows.length > 0 && recovery.rows.length <= 1000, error);
  const seen = new Set();
  for (const row of recovery.rows) {
    required(row && Object.keys(row).sort().join(",") === "article,rowId,supplyId", error);
    const {supplyId, rowId, article} = row;
    required(typeof supplyId === "string" && /^[\w-]{20,100}:\d{1,16}$/.test(supplyId) &&
      typeof rowId === "string" && rowId.length <= 240 && rowId === rowId.trim().normalize("NFC") &&
      !/[\u0000-\u001f\u007f-\u009f]/u.test(rowId), error);
    const prefix = supplyId.split(":")[1] + "::";
    required(rowId.startsWith(prefix) && rowId.length > prefix.length &&
      typeof article === "string" && article.length > 0 && article.length <= 240 &&
      article === article.trim().normalize("NFC") && !/[#\u0000-\u001f\u007f-\u009f]/u.test(article), error);
    const key = JSON.stringify([supplyId, rowId]);
    required(!seen.has(key), error);
    seen.add(key);
  }
  const serialized = JSON.stringify(recovery);
  required(Buffer.byteLength(serialized, "utf8") <= 500000, error);
  return { PRINTING_BOX_RECOVERY: serialized };
}

const boxArchiveKey = ({ supplyId, rowId }) => JSON.stringify([supplyId, rowId]);

function readBoxArchiveFacts(facts) {
  const error = "Некорректное подтверждение исторических фактов Xerox.";
  required(facts?.version === 1 && Object.keys(facts).sort().join(",") === "rows,version" &&
    Array.isArray(facts.rows) && facts.rows.length > 0 && facts.rows.length <= 100, error);
  const records = new Map();
  for (const row of facts.rows) {
    required(row && Object.keys(row).sort().join(",") === "article,cut,plan,printed,rawUid,reason,rowId,supplyId", error);
    const { supplyId, rowId, rawUid, article, plan, printed, cut, reason } = row;
    const identity = typeof supplyId === "string" && /^[\w-]{20,100}:(\d{1,15})$/.exec(supplyId);
    required(identity && typeof rawUid === "string" && /^[\w.-]{1,140}$/.test(rawUid) &&
      typeof rowId === "string" && rowId.startsWith(`${identity[1]}::${rawUid}:`) &&
      /^\d{1,6}$/.test(rowId.slice(`${identity[1]}::${rawUid}:`.length)) &&
      typeof article === "string" && /^[A-Z0-9.()-]{1,120}$/.test(article) &&
      reason === "packed-ahead-of-source-cut" && Number.isSafeInteger(plan) && plan > 0 &&
      printed === plan && cut === plan, error);
    const key = boxArchiveKey(row);
    required(!records.has(key), error);
    records.set(key, row);
  }
  return records;
}

export function withConfirmedBoxArchiveFacts(positions, facts, probe) {
  if (!Array.isArray(positions)) return positions;
  return positions.map(position => {
    if (position.department !== "box" || position.printed !== null || position.cut !== null ||
        position.taken !== null || position.cutAvailable !== null ||
        (position.revision !== undefined && position.revision !== 0)) return position;
    const archived = facts.get(boxArchiveKey(position));
    if (!archived || position.article !== archived.article || position.rawUid !== archived.rawUid ||
        position.plan !== archived.plan) return position;
    try {
      const current = probe({ supplyId: archived.supplyId, rowId: archived.rowId });
      if (current?.expectedRevision !== 0 || current.hasWork !== false || current.machine !== "XEROX" ||
          current.article !== archived.article || current.plan !== archived.plan) return position;
      return { ...position, revision: current.expectedRevision, archiveHold: archived };
    } catch { return position; }
  });
}

export async function readPrintingStateSnapshot(db, request) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== "https://ritm-print-state.internal" ||
      url.pathname !== "/snapshot" || url.search) return new Response(null, { status: 404 });
  const maxPositions = 25_000;
  const [imported, counters, rows] = await db.batch([
    db.prepare("SELECT ready FROM printing_import WHERE singleton=1"),
    db.prepare("SELECT COUNT(*) AS positions, COALESCE(SUM(revision),0) AS revisions FROM printing_positions"),
    db.prepare(`
      SELECT s.department, p.supply_id AS supplyId, p.row_id AS rowId,
        json_extract(p.payload,'$.rawUid') AS rawUid, json_extract(p.payload,'$.article') AS article,
        json_extract(p.payload,'$.taken') AS taken, p.plan, p.printed, p.cut,
        p.cut_available AS cutAvailable, p.revision
      FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      ORDER BY p.supply_id,p.row_id LIMIT ?
    `).bind(maxPositions + 1),
  ]);
  if (imported.results?.[0]?.ready !== 1 || !counters.results?.[0] || rows.results.length > maxPositions)
    return new Response(null, { status: 503 });
  const { positions, revisions } = counters.results[0];
  return Response.json({ revision: `${positions}:${revisions}`, positions: rows.results });
}

export async function startStaffRuntime({ stageRoot, kit, programRoot, mainProgramRoot = path.join(programRoot, "main"), printingReleaseRoot,
  assemblyReleaseRoot, assemblyManagerToken, stockSeed,
  retiredAssemblyShipmentIds = [], officeConfig, cutterEmployee, keys, activatedAt, ownerPinKey, layoutDesignerPin,
  layoutApprovalRecipientNames, printingReviewerBootstrap, returnsScannerOrigin, returnsScannerCertificate, plannerTokenHash, intervalMs = 30_000, hotUpdate, isolated = false }) {
  required([stageRoot, kit, programRoot].every(p => typeof p === "string" && path.isAbsolute(p)) &&
    Number.isSafeInteger(activatedAt) && activatedAt > 0 && activatedAt <= Date.now() &&
    Number.isSafeInteger(intervalMs) && intervalMs >= 5000 && intervalMs <= 3_600_000,
  "Проверьте каталог и дату активации стенда.");
  required(["assembly","printing","kpi"].every(k => hexKey.test(keys?.[k] || "")) &&
    new Set([keys.assembly, keys.printing, keys.kpi]).size === 3,
  "Не найдены отдельные служебные ключи стенда.");
  required(Array.isArray(retiredAssemblyShipmentIds) && retiredAssemblyShipmentIds.length <= 1000 &&
    retiredAssemblyShipmentIds.every(id => typeof id === "string" && (supplyId.test(id) || legacySupplyId.test(id))),
  "Не подтверждены идентификаторы поставок для архива Сборки.");
  const retired = new Set(retiredAssemblyShipmentIds);
  required(Boolean(assemblyReleaseRoot) === Boolean(assemblyManagerToken) &&
    (!assemblyManagerToken || (hexKey.test(assemblyManagerToken) && assemblyManagerToken !== officeConfig?.collectorToken)),
  "Не подтверждена ссылка менеджера Сборки.");
  stageRoot = await realpath(stageRoot);
  function inStage(filename) {
    const relative = path.relative(stageRoot, filename);
    return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  }
  if (hotUpdate) {
    for (const folder of [hotUpdate.releaseRoot, hotUpdate.cacheRoot]) {
      required(path.isAbsolute(folder) && inStage(path.resolve(folder)), "Каталог тестовых выпусков должен находиться в папке РИТМа.");
      await mkdir(folder, { recursive: true });
      required(inStage(await realpath(folder)), "Каталог тестовых выпусков находится вне папке РИТМа.");
    }
    required(["main", "printing", "assembly"].every(app => hexKey.test(hotUpdate.initialVersions?.[app] || "")) &&
      typeof hotUpdate.publicKeyDer === "string",
    "Нужны версии запуска, проверенный ключ и проверка на отдельной копии.");
  }
  const stageAccess = checkOffice(officeConfig, cutterEmployee);
  const { Miniflare, Response: LocalResponse } = createRequire(path.join(kit, "package.json"))("miniflare");
  const { d1Options, compatibilityDate } = await import(pathToFileURL(path.join(kit, "local-schema.mjs")));
  const { localPrintingStateService } = await import(pathToFileURL(path.join(programRoot, "local-printing-state-service.mjs")));
  const settings = Object.fromEntries(["ritm", "printing", "assembly"].map(name => [name, d1Options(name, stageRoot)]));
  const filenames = {};
  for (const [name, config] of Object.entries(settings)) filenames[name] = await seededDatabase(config.d1Persist, stageRoot);
  if (assemblyReleaseRoot) {
    await ensureWarehouseReceiptScope(filenames.assembly, stageRoot);
    await ensureCatalogFamilySeen(filenames.assembly, stageRoot);
    await ensureSearchIndex(filenames.assembly, stageRoot);
  }
  const printFolder = printingReleaseRoot ? path.join(printingReleaseRoot, "printing-app") : path.join(programRoot, "printing");
  const { layoutWorkflowSeed, boxArchiveFacts, ...printingBindings } = await printingReleaseBindings(printingReleaseRoot);
  const printSyncFolder = printingReleaseRoot ?? path.join(programRoot, "office");
  const { createPrintingSync } = await import(pathToFileURL(path.join(printSyncFolder, "office-printing-sync.mjs")));
  const printingRoutePath = path.join(printSyncFolder, "office-print-route.mjs");
  const printingRoute = await lstat(printingRoutePath).then(file => {
    required(file.isFile(), "Обработчик переноса Печати должен быть обычным файлом.");
    return import(pathToFileURL(printingRoutePath));
  }, error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const seed = stockSeed ? JSON.parse(stockSeed) : undefined;
  const currentData = seed?.operationalUpdate;
  const currentSupply = parseCurrentSupplySeed(currentData && JSON.stringify(currentData));
  if (printingReleaseRoot) {
    const { ensureOfficeStockSchema } = await import(pathToFileURL(path.join(printingReleaseRoot, "office-stock-schema.mjs")));
    const migrations = JSON.parse(await readFile(path.join(printFolder, "migrations.json"), "utf8"));
    await ensureOfficeStockSchema(filenames.printing, migrations);
  }
  if (currentSupply) {
    const { insertPrintingSupply } = await import(pathToFileURL(path.join(printSyncFolder, "office-print-inbox.mjs")));
    importCurrentPrintingSupply({ dbFile: filenames.printing, seed: currentSupply, insertPrintingSupply });
  }
  const r2Folder = path.join(stageRoot, "r2-bulk", "storage");
  required(path.relative(r2Folder, await realpath(r2Folder)) === "" &&
    (await readdir(r2Folder)).length > 0, "Медиаархив ещё не восстановлен.");
  const owners = existingOwnerIds(filenames.ritm);
  const ownerPinConfigured = typeof ownerPinKey === "string" && ownerPinKey.length >= 32 && owners.length > 0;
  const arkadyKey = hmac(keys.kpi, "staff-arkady:v1");
  const catalogRouteKey = hmac(keys.printing, "staff-catalog-route:v1");
  const layoutKey = hmac(keys.printing, "staff-layout-workflow:v1");
  const layoutDesignerPinHash = typeof layoutDesignerPin === "string" && /^\d{4}$/u.test(layoutDesignerPin)
    ? hmac(layoutKey, "layout-designer-pin:v1:" + layoutDesignerPin) : null;
  layoutDesignerPin = undefined;
  let reviewerBootstrap;
  if (typeof printingReviewerBootstrap === "string" && /^\d{4}$/u.test(printingReviewerBootstrap)) {
    if (printingReviewerBootstrap === officeConfig.printing.box.pin) {
      console.warn("Временный PIN проверяющего совпал с PIN Бокса. Настройка нового входа отложена.");
    } else {
      const salt = randomBytes(16).toString("hex");
      const hash = scryptSync(printingReviewerBootstrap, salt, 32).toString("hex");
      reviewerBootstrap = JSON.stringify({ salt, hash });
    }
  }
  printingReviewerBootstrap = undefined;

  const apps = new Map();
  const definitions = new Map();
  const internal = new Set();
  const publishers = [];
  let backend;
  const denied = { main: 0, printing: 0, assembly: 0 };
  let printingDb, assemblyDb, media, returns, timer, running, arkadyRunning, catalogRouteRunning, closing, closed = false;
  let catalogRevision = Date.now();
  const background = operation => backend ? backend.withBackground(operation) : Promise.resolve().then(operation);
  const paused = () => backend?.status().paused === true;
  const workEvents = createWorkEvents(() => background(async () => {
    await Promise.resolve(running).catch(() => undefined);
    if (!closed) await assemblyService("/api/ritm/sync", JSON.stringify({force:true}));
  }));
  const catalogFeedGate = createCatalogFeedGate();
  const printingDatabase = createPrintingDatabaseAccess();
  let assemblyFeedFailure;
  let catalogRouteFailure;
  function trackInternal(operation) {
    const task = Promise.resolve().then(operation);
    internal.add(task);
    const release = () => internal.delete(task);
    task.then(release, release);
    return task;
  }
  function makeWorker(app, folder, module, dbSettings, config) {
    const serviceBindings = Object.fromEntries(Object.entries(config.serviceBindings ?? {})
      .map(([binding, handler]) => [binding, request => trackInternal(() => handler(request))]));
    return new Miniflare({
      host: "127.0.0.1", port: 0, modules: true, compatibilityDate, compatibilityFlags: ["nodejs_compat"],
      assets: { binding: "ASSETS", directory: path.join(folder,"client"),
        routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true } },
      ...module, ...dbSettings, ...config, serviceBindings,
      outboundService: req => trackInternal(() => outbound(app, req)),
    });
  }
  function start(app, folder, module, dbSettings, config) {
    const worker = makeWorker(app, folder, module, dbSettings, config);
    apps.set(app, worker);
    definitions.set(app, { folder, dbSettings, config });
    if (backend) backend.register(app, { app, root: folder, version: hotUpdate.initialVersions[app], databasePolicy: "compatible" }, worker);
    return worker;
  }

  async function fetchWorker(app, req, headers = req.headers) {
    const worker = apps.get(app);
    if (!worker) return new LocalResponse(null, { status: 503 });
    const body = ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer();
    const readSignal = body === undefined ? req.signal : undefined;
    return trackInternal(() => worker.dispatchFetch(req.url, { method: req.method, headers, body, redirect: "manual", signal: readSignal }));
  }

  function asLocal(response) {
    return new LocalResponse(response.body, { status: response.status, headers: response.headers });
  }

  const readPrintingDeadlines = createPrintingDeadlineReader(async department => {
    const route = "/api/printing-workspace-feed?" + new URLSearchParams({ department, deadlines: "1" });
    const response = await fetchWorker("main", new Request(mainOrigin + route, {
      headers: signed(keys.printing, "GET", route),
      signal: AbortSignal.timeout(30_000),
    }));
    if (!response.ok) { await response.arrayBuffer(); return null; }
    return (await response.json()).deadlines;
  });

  function layoutService(method, query = "", payload, cookie = "", ip) {
    return fetchWorker("main", new Request(mainOrigin + layoutInternalPath + query, {
      method,
      headers: { authorization: `Bearer ${layoutKey}`, "content-type": "application/json", origin: mainOrigin,
        ...(cookie && { cookie }), ...(ip && isIP(ip) && { "cf-connecting-ip": ip }) },
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    }));
  }

  async function layoutFiles(request) {
    const url = new URL(request.url);
    const batch = url.href === "https://ritm-layout.internal/find-batch";
    if ((!batch && url.href !== "https://ritm-layout.internal/find") || request.method !== "POST")
      return Response.json({ ok: false }, { status: 404 });
    try {
      const body = await request.text();
      if (Buffer.byteLength(body) > (batch ? 24_000 : 1024)) return Response.json({ ok: false }, { status: 413 });
      const { article, extension, rows } = JSON.parse(body);
      if (batch) {
        if (!Array.isArray(rows) || rows.length < 1 || rows.length > 60 || rows.some(row => !row || typeof row !== "object"))
          return Response.json({ ok: false }, { status: 400 });
        return Response.json({ rows: await officeLayoutFiles(rows) });
      }
      return Response.json(await officeLayoutFile(article, extension));
    } catch { return Response.json({ ok: false }, { status: 503 }); }
  }

  async function guardPrintingLayout(req, headers, url) {
    if (!layoutWorkflowSeed || !printingDb) return null;
    let input;
    try {
      const text = await req.clone().text();
      if (Buffer.byteLength(text) > 260000) return null;
      input = JSON.parse(text);
    } catch { return null; }
    if (typeof input?.supplyId !== "string" || !Array.isArray(input.items) || input.items.length > 500) return null;
    const managed = /^(ritm-stock-|RITM_LOCAL_D1_)/.test(input.supplyId);
    if (!managed && input.department !== "box") return null;
    const gated = input.items.filter(item => input.department === "roll" && input.command === "create" ||
      input.department === "box" && input.command === "work" && ["take", "print"].includes(item?.action));
    if (!gated.length) return null;
    const unavailable = () => Response.json({
      rejected: true, message: "Не удалось сверить макеты. Повторите после обновления списка.",
    }, { status: 503 });
    try {
      if (headers.get("origin") !== url.origin) return null;
      const session = await printingSession(fetchWorker, url, headers.get("cookie"));
      if (session?.department !== input.department) return null;
      const positions = await printingDb.prepare(`SELECT payload,printed FROM printing_positions
        WHERE supply_id=? AND row_id IN (SELECT value FROM json_each(?))`)
        .bind(input.supplyId, JSON.stringify(gated.map(item => item.rowId))).all();
      const checked = positions.results.map(({ payload, printed }) => ({ row: JSON.parse(payload), printed }))
        .filter(({ row }) => managed || canonical(row.extension) === "X");
      if (!checked.length) return null;
      const response = await layoutService("GET");
      if (!response.ok) return unavailable();
      const { rows, requiredExtensions } = await response.json();
      const allowedExtensions = Array.isArray(requiredExtensions) && requiredExtensions.length &&
          requiredExtensions.every(value => typeof value === "string" && canonical(value))
        ? new Set(requiredExtensions.map(canonical)) : null;
      const scoped = rows.filter(row => canonical(row.extension) === "X" ||
        row.sources?.some(source => source.printingIds.includes(input.supplyId)));
      const keys = new Map(scoped.map(row => [JSON.stringify([row.article, row.extension]), row.status]));
      const availability = new Map(rows.filter(row => ["approved", "disabled"].includes(row.status))
        .map(row => [JSON.stringify([row.article, row.extension]), row.status]));
      const approved = new Set(rows.filter(row => row.status === "approved")
        .map(row => JSON.stringify([row.article, row.extension])));
      for (const { row, printed } of checked) {
        const key = JSON.stringify([canonical(row.article), canonical(row.extension)]);
        const legacyKey = JSON.stringify([canonical(row.article), ""]);
        const status = availability.get(key) === "disabled" ? "disabled" :
          keys.get(key) ?? availability.get(key) ?? availability.get(legacyKey);
        const blocked = printingLayoutBlock(row, { printed, status, approved, requiredExtensions: allowedExtensions });
        if (blocked) return Response.json({ rejected: true, ...blocked }, { status: 409 });
      }
      return null;
    } catch { return unavailable(); }
  }

  async function reconcilePrintingLayoutFormats() {
    if (!layoutWorkflowSeed || !printingDb) return;
    const pending = await printingDb.prepare(`SELECT p.supply_id,p.row_id,p.payload,p.revision,s.department
      FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      WHERE json_extract(p.payload,'$.layoutMultiplicityPending')=1 AND p.stock_archived=0
      AND p.printed=0 AND p.cut=0
      AND ((s.department='box' AND json_extract(p.payload,'$.taken')=0)
        OR (s.department='roll' AND json_type(p.payload,'$.rolls')='array'
          AND json_array_length(p.payload,'$.rolls')=0))`).all();
    if (!pending.results.length) return;
    const response = await layoutService("GET");
    if (!response.ok) return;
    const { rows } = await response.json();
    const byKeys = new Map(rows.filter(row => row.status === "approved" && row.extension)
      .map(row => [JSON.stringify([row.article, row.extension]), row]));
    const updates = [];
    for (const item of pending.results) {
      const row = JSON.parse(item.payload);
      const approved = byKeys.get(JSON.stringify([canonical(row.article), canonical(row.extension)]));
      if (!approved) continue;
      const isRoll = item.department === "roll";
      const multiple = isRoll ? approved.rollMultiple : approved.xeroxMultiple;
      const sheets = isRoll ? 1 : row.sheetsInProduct;
      const known = [multiple, sheets, row.plan].every(value => Number.isSafeInteger(value) && value > 0);
      const compatible = known && BigInt(row.plan) * BigInt(sheets) % BigInt(multiple) === 0n;
      const { layoutMultiplicityPending, layoutMultiplicityReason, ...current } = row;
      const reason = known ? `Кратность ${multiple}. Менеджеру нужно подтвердить количество. Исходный план — ${row.plan} шт.`
        : "Макет готов. Укажите кратность для этого станка.";
      if (!compatible && reason === layoutMultiplicityReason) continue;
      const next = compatible ? { ...current, multiplicity: multiple, layout: "available" }
        : { ...row, layoutMultiplicityReason: reason };
      if (compatible && !isRoll) next.fingerprint = sha(JSON.stringify(["layout-multiple-v1", row.fingerprint, row.plan, sheets, multiple]));
      updates.push(printingDb.prepare(`UPDATE printing_positions SET payload=?,revision=revision+1
        WHERE supply_id=? AND row_id=? AND revision=? AND printed=0 AND cut=0 AND stock_archived=0`)
        .bind(JSON.stringify(next), item.supply_id, item.row_id, item.revision));
    }
    for (let offset = 0; offset < updates.length; offset += 80)
      await printingDb.batch(updates.slice(offset, offset + 80));
  }

  async function officeAssemblyFeed(req) {
    let phase = "main-fetch";
    let upstreamStatus;
    try {
      // The office form of the signed feed supplies creation timestamps.
      const upstream = await fetchWorker("main", req, signed(keys.printing, "GET", assemblyFeed));
      upstreamStatus = upstream.status;
      if (!upstream.ok) {
        if (upstream.status < 500 || upstream.headers.get("content-type")?.includes("application/json"))
          return asLocal(upstream);
        phase = "main-http";
        await upstream.arrayBuffer();
        throw new Error("Unexpected assembly feed response");
      }
      phase = "main-body";
      const feed = await upstream.json();
      phase = "assembly-roster";
      const { results } = await assemblyDb.prepare("SELECT DISTINCT origin_shipment_id AS id FROM av2_supplies WHERE origin_shipment_id IS NOT NULL AND source_active=1").all();
      const known = currentSupply ? await assemblyDb.prepare(
        "SELECT origin_shipment_id AS id FROM av2_supplies WHERE origin_shipment_id=? UNION SELECT shipment_id AS id FROM av2_ritm_links WHERE shipment_id=? LIMIT 1")
        .bind(currentSupply.assembly.shipmentId, currentSupply.assembly.shipmentId).all() : { results: [] };
      phase = "projection";
      const current = stageFeed(feed, results.map(r => r.id), activatedAt, retired, {
        currentSupply, knownShipmentIds: known.results.map(r => r.id),
      });
      const live = await reconcileImportedAssemblyFeed(current);
      const payload = JSON.stringify(live);
      const etag = '"' + sha(payload) + '"';
      if (assemblyFeedFailure) {
        console.info("ritm_staff_feed_recovered");
        assemblyFeedFailure = undefined;
      }
      if (etag === req.headers.get("if-none-match")) return new LocalResponse(null, { status: 304, headers: { etag } });
      return new LocalResponse(payload, { headers: { "content-type": "application/json", etag } });
    } catch (error) {
      const failure = {
        phase,
        status: upstreamStatus ?? null,
        cause: error?.name === "AbortError" || error?.name === "TimeoutError" ? "timeout-or-abort" : "read-failed",
      };
      const detail = JSON.stringify(failure);
      if (assemblyFeedFailure !== detail) {
        console.warn("ritm_staff_feed_error", detail);
        assemblyFeedFailure = detail;
      }
      return new LocalResponse(JSON.stringify({ ok: false, error: "staff_assembly_feed_unavailable",
        message: "Не удалось прочитать состав поставок на ZZZ. Сборка повторит чтение, прежние данные сохранены." }),
      { status: 503, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
  }

  async function outbound(from, req) {
    const url = new URL(req.url);
    const route = req.method + " " + url.pathname;
    if (from === "main" && url.origin === assemblyOrigin && mainToAssembly.has(route))
      return asLocal(await fetchWorker("assembly", req));
    if (from === "main" && url.origin === printingOrigin && route === "GET /api/reporting/printing-work")
      return asLocal(await fetchWorker("printing", req));
    if (from === "printing" && url.origin === assemblyOrigin &&
      ((req.method === "GET" && catalogReads.has(url.pathname)) || route === "POST /api/access/collector"))
      return asLocal(await fetchWorker("assembly", req));
    // Assembly already emits this signed signal after committing a card. Keep it
    // inside ZZZ, where the normal Sheets handler is deliberately disabled.
    if (from === "assembly" && url.origin === mainOrigin && route === "POST /api/assembly-v2/stock-catalog-sync") {
      const at = req.headers.get("x-assembly-v2-at"), nonce = req.headers.get("x-assembly-v2-nonce");
      const signature = hmac(keys.assembly, JSON.stringify([1, "POST", url.pathname, at, nonce, sha("{}")]));
      if (!at || !nonce || !(Math.abs(Date.now() - Number(at)) < 300000) ||
          req.headers.get("x-assembly-v2-signature") !== signature || await req.text() !== "{}")
        return new LocalResponse(null, {status:403});
      notifyCatalogSave();
      return new LocalResponse('{"ok":true}', {headers:{"content-type":"application/json"}});
    }
    if (from === "assembly" && url.origin === mainOrigin && (route === "POST /api/assembly-v2/events" || route === "POST /api/assembly-v2/stock-queue"))
      return asLocal(await fetchWorker("main", req));
    if (from === "assembly" && url.href === mainOrigin + assemblyFeed && req.method === "GET")
      return catalogFeedGate.read(req.signal, () => officeAssemblyFeed(req), () => new LocalResponse(JSON.stringify({
        ok: false, error: "assembly_v2_source_busy",
        message: "РИТМ заканчивает фоновую сверку справочника. Сборка повторит чтение поставок.",
      }), { status: 409, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }));
    if (!isolated) {
      const bitrix = await forwardStaffBitrixRequest(from, req);
      if (bitrix) return asLocal(bitrix);
    }
    denied[from]++;
    return new LocalResponse(null, { status: 502 });
  }

  async function assemblyService(route, body) {
    const headers = { "content-type": "application/json", ...signed(keys.assembly, "POST", route, body) };
    const res = await fetchWorker("assembly", new Request(assemblyOrigin + route, { method: "POST", headers, body }));
    if (!res.ok) { await res.body?.cancel(); throw new Error(route + ": HTTP " + res.status); }
    return res.json();
  }

  const repairJournal = path.join(stageRoot, "catalog-route-ad0003.json");
  let importedProjectionUnavailable = false;
  const repairProof = async externalId => assemblyService("/api/ritm/catalog-route-probe",
    JSON.stringify({ shipmentId: importedRepair.shipmentId, externalId }));

  function repairParts() {
    const approval = importedRepair;
    const original = currentSupply?.assembly;
    if (original?.shipmentId !== approval.shipmentId || original.title !== approval.title ||
        original.market !== approval.market) return null;
    const from = currentSupply.printing.find(part => part.supply.department === "roll" && part.supply.id === approval.sourceSupplyId);
    const to = currentSupply.printing.find(part => part.supply.department === "box");
    const position = original.positions.find(row => row.positionId === approval.externalId);
    if (!from?.rows.some(row => row.id === approval.sourceRowId && row.article === approval.article && row.plan === approval.plan) ||
        !to || position?.sku !== approval.article || position.quantity !== approval.plan)
      return null;
    return { from, to };
  }

  async function preparedRepair(parts) {
    let raw;
    try { raw = await readFile(repairJournal, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const { intent, backupName } = JSON.parse(raw);
    const approval = importedRepair;
    const target = intent?.target;
    const row = target?.row;
    const uid = "ritm-" + approval.operationId + "-1";
    const sheet = parts?.to.supply.id.split(":").at(-1);
    required(parts && /^imported-print-route-backup-[a-zA-Z0-9]+$/.test(backupName) &&
      intent?.shipmentName === approval.title && intent.market === approval.market &&
      intent.operationId === approval.operationId && intent.reviewedPlan === approval.plan &&
      intent.source?.supplyId === approval.sourceSupplyId && intent.source.rowId === approval.sourceRowId &&
      intent.source.department === "roll" && intent.source.article === approval.article &&
      intent.source.plan === approval.plan && intent.source.machine === "2-GO" && intent.source.extension === "CBI" &&
      Number.isSafeInteger(intent.source.expectedRevision) && intent.source.expectedRevision >= 0 &&
      target?.department === "box" && target.supplyId === parts.to.supply.id &&
      row?.article === approval.article && row.plan === approval.plan && row.rawUid === uid &&
      Number.isSafeInteger(row.row) && row.row >= 5 && row.id === [sheet, "", uid, row.row].join(":") &&
      row.catalogStore === approval.store && row.extension === "X" && row.machine === "XEROX" &&
      row.sheetsInProduct === approval.sheetsPerUnit && row.multiplicity === approval.xeroxMultiple,
      "Не подтверждена сохранённая операция с импортированной поставкой.");
    return { intent, backupName };
  }

  function provedRepairPosition(proof, externalId) {
    const approval = importedRepair;
    const position = proof?.position;
    return proof?.matched === true && position?.supplyId === approval.shipmentId && position.positionId === externalId &&
      position.sku === approval.article && position.market === approval.market && position.store === approval.store &&
      position.plan === approval.plan && position.supplyActive === true;
  }

  async function projectRepairFeed(feed, intent, receipt, appliedAt) {
    const approval = importedRepair;
    const link = await assemblyDb.prepare("SELECT payload,source_revision AS sourceRevision FROM av2_ritm_links WHERE shipment_id=?")
      .bind(approval.shipmentId).first();
    required(link, "Сборка не подтвердила состав импортированной поставки.");
    return projectSupplementalAssemblyRoute(feed, {
      sourceSupply: JSON.parse(link.payload), sourceRevision: link.sourceRevision, shipmentId: approval.shipmentId,
      externalId: approval.externalId, intent, receipt, appliedAt, store: approval.store,
    });
  }

  function confirmedRepairMove(intent) {
    const approvedMove = readConfirmedCurrentPrintingMove({
      dbFile: filenames.printing, seed: currentSupply, operationId: intent.operationId,
    });
    required(approvedMove && approvedMove.target.supplyId === intent.target.supplyId &&
      approvedMove.target.rowId === intent.target.row.id && approvedMove.target.row.machine === "XEROX" &&
      approvedMove.target.row.extension === "X" && approvedMove.target.row.plan === importedRepair.plan &&
      approvedMove.target.row.multiplicity === importedRepair.xeroxMultiple &&
      approvedMove.target.row.sheetsInProduct === importedRepair.sheetsPerUnit, "Не подтверждена новая строка Xerox.");
    return approvedMove;
  }

  async function reconcileImportedAssemblyFeed(feed) {
    if (!printingRoute || !feed.activeShipmentIds.includes(importedRepair.shipmentId)) return feed;
    try {
      const repair = await preparedRepair(repairParts());
      if (!repair) return feed;
      const { intent } = repair;
      const receipt = printingRoute.readPrintingRouteReceipt({ dbFile: filenames.printing, intent });
      if (!receipt || !["applied", "already-applied"].includes(receipt.status)) return feed;
      const move = confirmedRepairMove(intent);
      const projected = await projectRepairFeed(feed, intent, receipt, Date.parse(move.recordedAt));
      importedProjectionUnavailable = false;
      return projected;
    } catch {
      if (!importedProjectionUnavailable)
        console.warn("Сборка ещё не подтвердила состав для переноса AD0003.A6031. Сверка повторится.");
      importedProjectionUnavailable = true;
      return feed;
    }
  }

  async function checkRepairProjection(intent) {
    const at = Date.now();
    const feed = { activeShipmentIds: [importedRepair.shipmentId], supplies: [], sourceRevision: at, sourceAt: new Date(at).toISOString() };
    const proposed = { operationId: intent.operationId, targetRowId: intent.target.row.id, status: "applied" };
    const result = await projectRepairFeed(feed, intent, proposed, at);
    required(result.supplies.length === 1, "Не удалось проверить замену строки в составе Сборки.");
  }

  async function repairBackup() {
    const folder = await mkdtemp(path.join(stageRoot, "imported-print-route-backup-"));
    for (const [name, filename] of Object.entries(filenames)) {
      const destination = path.join(folder, name + ".sqlite");
      const source = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
      try { await backup(source, destination); }
      finally { source.close(); }
      const saved = new DatabaseSync(destination, { readOnly: true });
      try { required(saved.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "Не подтверждена копия базы."); }
      finally { saved.close(); }
    }
    return path.basename(folder);
  }

  async function prepareImportedRepair(parts) {
    const approval = importedRepair;
    const [catalog, oldPosition, targets, old] = await Promise.all([
      assemblyService("/api/ritm/production-catalog", JSON.stringify({
        market: approval.market, articles: [approval.article], includeProductDetails: true,
      })),
      repairProof(approval.externalId),
      printingDb.prepare(`SELECT p.row_id AS rowId,json_extract(p.payload,'$.article') AS article
        FROM printing_positions p JOIN printing_supplies s ON p.supply_id=s.id
        WHERE s.id=? AND s.kind='supply' AND s.retired=0 AND s.status='open' AND s.department='box' AND s.market=? AND s.name=?`)
        .bind(parts.to.supply.id, approval.market, approval.title).all(),
      printingDb.prepare("SELECT payload FROM printing_positions WHERE supply_id=? AND row_id=? AND stock_archived=0")
        .bind(approval.sourceSupplyId, approval.sourceRowId).first(),
    ]);
    const entries = catalog.entries?.filter(row => normalizeRepairSku(row.article) === approval.article && row.store === approval.store) ?? [];
    const [entry] = entries;
    required(catalog.ok === true && entries.length === 1 && entry.machine === "XEROX" && entry.printExtension === "X" &&
      Number(entry.sheetsPerUnit) === approval.sheetsPerUnit && Number(entry.xeroxMultiplicity) === approval.xeroxMultiple,
      "Справочник изменился после подтверждения.");
    required(provedRepairPosition(oldPosition, approval.externalId) && oldPosition.safe && !oldPosition.hold &&
      oldPosition.hasWork === false, "Сборка не подтвердила свободную позицию.");
    const source = printingRoute.inspectPrintingRouteSource({ dbFile: filenames.printing,
      source: { supplyId: approval.sourceSupplyId, rowId: approval.sourceRowId } });
    required(old?.payload && source?.article === approval.article && source.plan === approval.plan &&
      source.machine === "2-GO" && source.extension === "CBI" && source.hasWork === false,
      "Рулонная печать не подтвердила исходную позицию без работы.");
    required(targets.results.length > 0 && !targets.results.some(row => normalizeRepairSku(row.article) === approval.article),
      "Бокс той же поставки уже содержит артикул или недоступен.");
    const sheet = parts.to.supply.id.split(":").at(-1);
    const targetIds = new Set(targets.results.map(item => item.rowId));
    required(targetIds.size === parts.to.rows.length && parts.to.rows.every(item => targetIds.has(item.id)),
      "Не подтверждены номера позиций в Боксе.");
    const row = Math.max(...parts.to.rows.map(item => item.row)) + 1;
    const uid = "ritm-" + approval.operationId + "-1";
    const previous = JSON.parse(old.payload);
    const size = entry.size || previous.size || "";
    const [width, height] = size.split(/[xх×]/iu).map(value => Number(value.replace(",", ".")) / 100);
    const areaPerPiece = width > 0 && height > 0 ? width * height * approval.sheetsPerUnit : null;
    const intent = {
      operationId: approval.operationId, shipmentName: approval.title, market: approval.market, reviewedPlan: approval.plan,
      source: { supplyId: approval.sourceSupplyId, rowId: approval.sourceRowId, department: "roll",
        article: approval.article, plan: approval.plan, machine: source.machine, extension: source.extension,
        expectedRevision: source.expectedRevision },
      target: { supplyId: parts.to.supply.id, department: "box", row: {
        id: [sheet, "", uid, row].join(":"), rawUid: uid, row, article: approval.article, plan: approval.plan,
        name: entry.name || previous.name || "", photo: previous.photo || "", size, areaPerPiece,
        catalogStore: approval.store, machine: "XEROX", extension: "X", layout: "unknown",
        sheetsInProduct: approval.sheetsPerUnit, multiplicity: approval.xeroxMultiple,
      } },
    };
    await checkRepairProjection(intent);
    const backupName = await repairBackup();
    await writeFile(repairJournal, JSON.stringify({ intent, backupName }), { flag: "wx" });
    return { intent, backupName };
  }

  function normalizeRepairSku(sku) {
    return typeof sku === "string" ? sku.trim().toUpperCase().replace(/\(OZ\)$/u, "") : "";
  }

  function repairHold(action, requireInactive) {
    return assemblyService("/api/ritm/catalog-route-hold", JSON.stringify({
      shipmentId: importedRepair.shipmentId, externalId: importedRepair.externalId,
      moveId: importedRepair.operationId, action, ...(requireInactive && { requireInactive }),
    }));
  }

  async function repairImportedCatalogRoute() {
    if (closed || !printingRoute) return { status: "repair-unavailable" };
    const parts = repairParts();
    if (!parts) return { status: "unconfirmed-imported-supply" };
    const approval = importedRepair;
    const { intent, backupName } = await preparedRepair(parts) ?? await prepareImportedRepair(parts);
    let receipt = printingRoute.readPrintingRouteReceipt({ dbFile: filenames.printing, intent });
    if (!receipt) {
      await checkRepairProjection(intent);
      const position = await repairProof(approval.externalId);
      required(provedRepairPosition(position, approval.externalId) && position.safe &&
        (!position.hold || position.hold.moveId === approval.operationId), "Исходная позиция Сборки изменилась.");
      const held = await repairHold("hold");
      required(provedRepairPosition(held, approval.externalId) && held.hold?.moveId === approval.operationId &&
        held.hold.state === "held" && held.position.ready === false, "Сборка не подтвердила блокировку позиции.");
      receipt = await printingDatabase.run(() => printingRoute.applyPrintingRoute({ dbFile: filenames.printing, intent }));
      if (!["applied", "already-applied"].includes(receipt.status)) {
        await repairHold("release");
        return { status: receipt.status, backup: backupName };
      }
    }
    required(["applied", "already-applied"].includes(receipt.status) && receipt.targetRowId === intent.target.row.id,
      "Не подтверждена квитанция переноса Печати.");
    confirmedRepairMove(intent);
    if (running) await running;
    const synchronized = await sync(true);
    required(synchronized.assembly.status === "fulfilled" &&
      ["synced", "already"].includes(synchronized.assembly.value.status), "Сборка ещё не приняла обновлённый состав.");
    const targetExternal = approval.shipmentId + "|box:" + intent.target.supplyId.split(":").at(-1) +
      "|uid:" + intent.target.row.rawUid + "|" + approval.article;
    const [former, next] = await Promise.all([repairProof(approval.externalId), repairProof(targetExternal)]);
    required(provedRepairPosition(former, approval.externalId) && former.position.active === false &&
      provedRepairPosition(next, targetExternal) && next.position.active === true && next.position.department === "Бокс",
      "Сборка ещё не подтвердила позицию в Боксе.");
    const retired = await repairHold("release", true);
    required(retired.hold?.state === "retired" && retired.hold.moveId === approval.operationId,
      "Сборка не подтвердила архив исходной строки.");
    return { status: receipt.status, article: approval.article, plan: approval.plan,
      sourceRemoved: true, targetVerified: true, assemblyUpdated: true, backup: backupName };
  }
  const syncPrinting = createPrintingSync({ dbFile: filenames.printing, secret: keys.printing, activatedAt,
    writePrinting: printingDatabase.run,
    fetcher: createPrintingFeedFetcher(catalogFeedGate, req => fetchWorker("main", req)) });
  function scheduleArkady() {
    if (closed || paused() || arkadyRunning) return;
    arkadyRunning = fetchWorker("main", new Request(mainOrigin + arkadyTickPath, {
      method: "POST",
      headers: { authorization: "Bearer " + arkadyKey, "content-type": "application/json" },
      body: "{}",
    })).then(response => response.arrayBuffer()).catch(() => undefined)
      .finally(() => { arkadyRunning = undefined; });
  }

  function requestCatalogRouting(body = {}) {
    return fetchWorker("main", new Request(mainOrigin + catalogRouteTickPath, {
      method: "POST",
      headers: { authorization: "Bearer " + catalogRouteKey, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
  }

  // A save can arrive while a scheduled sweep still holds an older snapshot.
  // Keep the notification until the next sweep can actually start.
  let catalogDirty = false, catalogTimer;
  function notifyCatalogSave() {
    if (closed) return;
    media.invalidateCatalog();
    catalogRevision = Math.max(Date.now(), catalogRevision + 1);
    catalogDirty = true;
    // Allow the immediate geometry check to finish first. Coalesce both the
    // post-commit signal and the browser command receipt into one sweep.
    clearTimeout(catalogTimer);
    catalogTimer = setTimeout(scheduleCatalogRouting, 500);
    catalogTimer.unref();
  }
  function scheduleCatalogRouting() {
    if (closed || paused() || catalogRouteRunning || !printingRoute) return;
    const work = catalogFeedGate.schedule(async () => {
      const afterSave = catalogDirty;
      catalogDirty = false;
      try {
        const response = await requestCatalogRouting();
        if (response.status === 409) {
          await response.body?.cancel();
          if (afterSave && !closed) {
            clearTimeout(catalogTimer);
            catalogTimer = setTimeout(notifyCatalogSave, 1500);
            catalogTimer.unref();
          }
          return;
        }
        if (!response.ok) throw new Error("HTTP " + response.status);
        const result = await response.json();
        if (afterSave || result.applied || result.stockApplied || result.supplySizeApplied) {
          catalogRevision = Math.max(Date.now(), catalogRevision + 1);
          // Deliver the final projection after the feed gate has released readers.
          if (afterSave || result.applied || result.stockApplied) {
            void Promise.resolve(running).catch(() => undefined).then(() => {
              if (!closed) return background(() => assemblyService("/api/ritm/sync", JSON.stringify({ force: true })));
            }).catch(() => undefined);
          }
        }
        catalogRouteFailure = undefined;
      } catch (error) {
        const failure = /^HTTP \d{3}$/.test(error?.message) ? error.message : "нет ответа";
        if (failure !== catalogRouteFailure) {
          catalogRouteFailure = failure;
          console.warn("Автоперенос заданий Печати: " + failure + ". Проверка повторится автоматически.");
        }
      }
    }, scheduleCatalogRouting);
    if (!work) return;
    catalogRouteRunning = work;
    void work.finally(() => {
      if (catalogRouteRunning === work) catalogRouteRunning = undefined;
      if (catalogDirty) scheduleCatalogRouting();
    });
  }

  async function replayCatalogRoute(replay) {
    if (closed || !printingRoute) return { status: "unavailable" };
    const previous = catalogRouteRunning;
    const request = async dryRun => {
      const response = await requestCatalogRouting({ replay, dryRun });
      if (!response.ok) return { status: "request-failed", httpStatus: response.status };
      return response.json();
    };
    const verify = async result => {
      if (!["applied", "already-applied"].includes(result.status)) return result;
      await sync(true);
      const source = await printingDb.prepare("SELECT 1 AS present FROM printing_positions WHERE supply_id=? AND row_id=?")
        .bind(replay.sourceSupplyId, replay.sourceRowId).first();
      const target = await printingDb.prepare(`SELECT p.plan, s.department,
          json_extract(p.payload,'$.article') AS article, json_extract(p.payload,'$.rawUid') AS rawUid
        FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
        WHERE p.supply_id=? AND p.row_id=? AND s.retired=0`)
        .bind(result.targetSupplyId, result.targetRowId).first();
      const assembly = target && await assemblyDb.prepare(`SELECT p.external_id AS externalId,p.plan
        FROM av2_positions p JOIN av2_supplies s ON s.id=p.supply_id
        WHERE s.origin_shipment_id=? AND s.source_active=1 AND p.source_active=1 AND p.sku=?`)
        .bind(replay.shipmentId, target.article).all();
      const external = target && `${replay.shipmentId}|${target.department === "box" ? `box:${result.targetSupplyId.split(":").at(-1)}|` : ""}uid:${target.rawUid}|${target.article}`;
      return { ...result, verification: {
        sourceRemoved: !source,
        targetPlan: target?.plan ?? null,
        assemblyUpdated: assembly?.results.length === 1 && assembly.results[0].externalId === external &&
          assembly.results[0].plan === replay.expectedPlan,
      } };
    };
    const work = (async () => {
      await previous;
      const check = await request(true);
      if (check.status !== "ready") return verify(check);
      const folder = await mkdtemp(path.join(stageRoot, "catalog-route-backup-"));
      for (const [name, filename] of Object.entries(filenames)) {
        const destination = path.join(folder, name + ".sqlite");
        const source = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
        try { await backup(source, destination); }
        finally { source.close(); }
        const saved = new DatabaseSync(destination, { readOnly: true });
        try { required(saved.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "Не подтверждена копия базы."); }
        finally { saved.close(); }
      }
      return { ...await verify(await request(false)), backup: path.basename(folder) };
    })();
    catalogRouteRunning = work;
    try { return await work; }
    finally { if (catalogRouteRunning === work) catalogRouteRunning = undefined; }
  }

  function sync(forceAssembly = false) {
    if (closed) return Promise.reject(new Error("Стенд остановлен."));
    if (!running) running = Promise.allSettled([
      assemblyService("/api/ritm/sync", JSON.stringify({force:forceAssembly})),
      syncPrinting(),
      assemblyService("/api/ritm/deliver", "{}"),
    ]).then(async ([assembly, printing, delivery]) => {
      scheduleArkady();
      scheduleCatalogRouting();
      await reconcilePrintingLayoutFormats().catch(() => undefined);
      workEvents.imported(printing.value);
      return { assembly, printing, delivery };
    }).finally(() => { running = undefined; });
    return running;
  }

  async function drainInternal(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    // The browser gate includes relay completion, and these tracked promises
    // cover the gateway's timers and worker-to-worker calls. Arbitrary future
    // worker-local waitUntil tasks still need a separately tested drain contract.
    while (true) {
      const current = [running, arkadyRunning, catalogRouteRunning, ...internal].filter(Boolean);
      if (!current.length) {
        await printingDatabase.run(() => undefined);
        if (!running && !arkadyRunning && !catalogRouteRunning && !internal.size) return;
      }
      const remaining = deadline - Date.now();
      required(remaining > 0, "Не завершились межсервисные операции.");
      let timeout;
      try {
        await Promise.race([Promise.allSettled(current), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Не завершились межсервисные операции.")), remaining);
        })]);
      } finally { clearTimeout(timeout); }
    }
  }

  // The candidate gets a separate SQLite copy, no production secrets, network or service bindings.
  async function checkWorker(app, worker) {
      const routes = { main: "/api/runtime", printing: "/api/printing-access", assembly: "/api/access" };
      const ports = { main: 8671, assembly: 8672, printing: 8673 };
      const response = await worker.dispatchFetch(`https://zzz:${ports[app]}${routes[app]}`);
      required(response.ok && response.headers.get("content-type")?.includes("application/json"), "Не отвечает штатный вход.");
      const state = await response.json();
      if (app === "main") required(state.mode === "cloud" && state.authorized === false, "Не подтверждён вход РИТМа.");
    }

  async function warmupOnCopy(app, descriptor) {
    const name = app === "main" ? "ritm" : app;
    const copy = await mkdtemp(path.join(stageRoot, "worker-check-"));
    const opts = d1Options(name, copy);
    const dest = path.join(opts.d1Persist, path.relative(settings[name].d1Persist, filenames[name]));
    required(inStage(dest) && path.resolve(dest).startsWith(copy + path.sep), "Не подтверждён путь проверки.");
    await mkdir(path.dirname(dest), {recursive:true});
    const source = new DatabaseSync(filenames[name], {readOnly:true});
    try { await backup(source,dest); } finally {source.close();}
    const worker = new Miniflare({
      host:"127.0.0.1",port:0,modules:true,compatibilityDate,compatibilityFlags:["nodejs_compat"],...opts,
      modulesRoot:path.join(descriptor.root,"server"),
      scriptPath:path.join(descriptor.root,"server",app==="main"?"index.js":"index.mjs"),
      assets:{binding:"ASSETS",directory:path.join(definitions.get(app).folder,"client"),routerConfig:{has_user_worker:true,invoke_user_worker_ahead_of_assets:true}},
      bindings:{RITM_LOCAL_D1_PRODUCTION:"true",AV2_COLLECTOR_ACCESS_TOKEN:randomBytes(32).toString("hex"),
        PRINTING_PINS:JSON.stringify({version:1,pins:Object.fromEntries(["box","roll"].map(key=>
          [key,{salt:randomBytes(16).toString("hex"),hash:randomBytes(32).toString("hex")}]))})},
      outboundService:()=>new LocalResponse(null,{status:502})
    });
    try {
      await worker.ready;
      await checkWorker(app,worker);
      return true;
    } finally {
      await worker.dispose();
      await unlink(dest).catch(()=>{});
    }
  }

  async function snapshotWorker(app) {
    await drainInternal();
    const folder = await mkdtemp(path.join(stageRoot, "backend-swap-backup-"));
    const database = filenames[app === "main" ? "ritm" : app];
    const saved = path.join(folder, "database.sqlite");
    const source = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
    try { await backup(source, saved); }
    finally { source.close(); }
    const check = new DatabaseSync(saved, { readOnly: true });
    try { required(check.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "Не проверена копия базы."); }
    finally { check.close(); }
    const savedMedia = app === "assembly" ? path.join(folder, "storage") : undefined;
    if (savedMedia) await cp(r2Folder, savedMedia, { recursive: true, errorOnExist: true, force: false });
    return { folder, database, saved, savedMedia };
  }

  async function restoreWorker(_app, state) {
    required(state && inStage(state.database) && inStage(state.saved), "Копия вне локальной папки РИТМа.");
    const source = new DatabaseSync(state.saved, { readOnly: true });
    try { await backup(source, state.database); }
    finally { source.close(); }
    if (state.savedMedia) {
      // Move the failed candidate's media aside instead of deleting it.
      required(inStage(await realpath(r2Folder)) && inStage(await realpath(state.savedMedia)), "Медиа вне локальной папки РИТМа.");
      await rename(r2Folder, path.join(state.folder, "failed-candidate-storage"));
      await cp(state.savedMedia, r2Folder, { recursive: true, errorOnExist: true, force: false });
    }
  }

  if (hotUpdate) backend = createBackendSwap({
    async prepareCandidate(app, candidate, previous) {
      required(path.isAbsolute(candidate?.root || "") && inStage(await realpath(candidate.root)), "Кандидат вне локальной папки РИТМа.");
      const descriptor = await verifyBackendCandidate({ ...candidate, app, publicKeyDer: hotUpdate.publicKeyDer,
        // Each signed package is complete and pinned to the installed release.
        // Reloading the latest pointer also works after a cold gateway restart.
        currentVersion: hotUpdate.initialVersions[app], cacheRoot: hotUpdate.cacheRoot });
      required(descriptor.databasePolicy === "compatible" && descriptor.version !== previous.version,
        "Для фонового обновления нужна новая совместимая версия без миграций.");
      required(await warmupOnCopy(app, descriptor) === true, "Кандидат не проверен на отдельной копии.");
      return descriptor;
    },
    beforeStop: snapshotWorker,
    restoreState: restoreWorker,
    async startWorker(app, descriptor) {
      const definition = definitions.get(app);
      const folder = descriptor.root;
      const module = app === "main" ? { modulesRoot: folder, modules: [{ type: "ESModule",
        path: path.join(folder, "server", "index.mjs"), contents: await readFile(path.join(folder, "server", "index.js"), "utf8") }] }
        : { modulesRoot: path.join(folder, "server"), scriptPath: path.join(folder, "server", "index.mjs") };
      let worker;
      try {
        worker = makeWorker(app, definition.folder, module, definition.dbSettings, definition.config);
        await worker.ready;
        return worker;
      } catch (error) {
        await worker?.dispose();
        throw error;
      }
    },
    stopWorker: (_app, worker) => worker.dispose(),
    verifyWorker: checkWorker,
    async onExchange(app, worker) {
      if (app === "printing") printingDb = printingDatabase.connect(await worker.getD1Database("DB"));
      if (app === "assembly") assemblyDb = await worker.getD1Database("DB");
      apps.set(app, worker);
      media?.invalidateCatalog();
      catalogRevision = Math.max(Date.now(), catalogRevision + 1);
    },
    afterResume() {
      if (!closed) void background(() => sync(true)).catch(() => undefined);
    },
  });

  async function close() {
    if (closing) return closing;
    closed = true;
    clearInterval(timer);
    clearTimeout(catalogTimer);
    closing = (async () => {
      await Promise.allSettled(publishers.map(publisher => publisher.close()));
      await backend?.close();
      await Promise.allSettled([running, arkadyRunning, catalogRouteRunning, workEvents.close()]);
      await Promise.allSettled([...apps.values()].map(worker => worker.dispose()));
      apps.clear();
      returns?.close();
      media?.close();
    })();
    return closing;
  }

  try {
    const catalogFolder = assemblyReleaseRoot ?? path.join(programRoot, "assembly126");
    const mainFolder = mainProgramRoot;
    const entry = folder => ({ modulesRoot: path.join(folder, "server"), scriptPath: path.join(folder, "server", "index.mjs") });
    start("printing", printFolder, entry(printFolder), settings.printing, { bindings: {
      PRINTING_PINS: JSON.stringify({ version: 1, pins: { box: stageAccess.box, roll: stageAccess.roll } }),
      ...printingBindings,
      ...(stageAccess.cutter && { PRINTING_CUTTER_PIN: JSON.stringify(stageAccess.cutter) }),
      ...(reviewerBootstrap && { PRINTING_REVIEWER_BOOTSTRAP: reviewerBootstrap }),
      PRINTING_CATALOG_READ_TOKEN: officeConfig.collectorToken, PRINTING_KPI_READ_KEY: keys.kpi,
    }, serviceBindings: {
      PRINTING_LOCAL_D1: async request => asLocal(await printingDatabase.fetch(request)),
    } });
    start("assembly", catalogFolder, entry(catalogFolder), settings.assembly, {
      r2Buckets: { BUCKET: "assembly-recovered-local" }, r2Persist: r2Folder,
      bindings: {
        AV2_SESSION_SECRET: hmac(keys.assembly, "staff-stage-sessions:v1"),
        AV2_COLLECTOR_ACCESS_HASH: sha(officeConfig.collectorToken), AV2_COLLECTOR_ACCESS_TOKEN: officeConfig.collectorToken,
        ...(assemblyManagerToken && { AV2_MANAGER_LINK_TOKEN: assemblyManagerToken }),
        RITM_ASSEMBLY_V2_FEED_URL: mainOrigin + assemblyFeed, RITM_ASSEMBLY_V2_FEED_SECRET: keys.assembly,
      },
      serviceBindings: {
        ...(typeof printingRoute?.listPrintingSupplyGeometryCandidates === "function" && {
          RITM_LOCAL_PRINTING_CATALOG_SYNC: async request => {
            if (request.method !== "POST" || request.url !== "https://ritm-print-catalog.internal/sync")
              return new LocalResponse(null, { status: 404 });
            const body = await request.text();
            if (Buffer.byteLength(body) > 3000) return new LocalResponse(null, { status: 413 });
            return asLocal(await fetchWorker("main", new Request(mainOrigin + catalogGeometryPath, {
              method: "POST",
              headers: { authorization: "Bearer " + catalogRouteKey, "content-type": "application/json" },
              body,
            })));
          },
        }),
        ...(layoutWorkflowSeed && { RITM_LOCAL_LAYOUT_CATALOG: async request => {
          if (request.method !== "POST" || request.url !== "https://ritm-layout.internal/catalog")
            return new LocalResponse(null, { status: 404 });
          const body = await request.text();
          if (Buffer.byteLength(body) > 150000) return new LocalResponse(null, { status: 413 });
          return asLocal(await layoutService("POST", "?action=catalog", JSON.parse(body)));
        } }),
        ...(printingRoute && { RITM_LOCAL_CATALOG_ROUTE_REVIEW: async request => {
          if (request.method !== "POST" || request.url !== "https://ritm-catalog-route.internal/preview")
            return new LocalResponse(null, { status: 404 });
          const body = await request.text();
          if (Buffer.byteLength(body) > 16384) return new LocalResponse(null, { status: 413 });
          return asLocal(await fetchWorker("main", new Request(mainOrigin + catalogRoutePreviewPath, {
            method: "POST",
            headers: { authorization: "Bearer " + catalogRouteKey, "content-type": "application/json" },
            body,
          })));
        } }),
      },
    });
    const readPrinting = localPrintingStateService(async () => printingDb);
    const printingState = async request => {
      if (!printingDb) return new Response(null, { status: 503 });
      const url = new URL(request.url);
      const areaAction = printingAreaPaths.get(url.pathname);
      if (url.origin !== "https://printing.internal" || (!areaAction && !printingRoutePaths.has(url.pathname))) {
        const response = url.pathname === "/snapshot"
          ? await readPrintingStateSnapshot(printingDb, request)
          : await readPrinting(request);
        if (!boxArchiveFacts || !printingRoute || !response.ok ||
            url.origin !== "https://ritm-print-state.internal" || !["/positions", "/snapshot"].includes(url.pathname)) return response;
        const data = await response.json();
        return Response.json({ ...data, positions: withConfirmedBoxArchiveFacts(data.positions, boxArchiveFacts, source =>
          printingRoute.inspectPrintingRouteSource({ dbFile: filenames.printing, source })) });
      }
      if (!printingRoute || request.method !== "POST" || url.search) return new Response(null, { status: 404 });
      try {
        const content = await request.text();
        if (Buffer.byteLength(content) > 16000) return new Response(null, { status: 413 });
        const value = JSON.parse(content);
        const dbFile = filenames.printing;
        if (areaAction) {
          const action = printingRoute[areaAction];
          if (typeof action !== "function") return new Response(null, { status: 503 });
          return Response.json(await printingDatabase.run(() => action({ dbFile, target: value.target, dimensions: value.dimensions })));
        }
        if (url.pathname === "/route-geometry-candidates") {
          if (typeof printingRoute.listPrintingSupplyGeometryCandidates !== "function") return new Response(null, { status: 503 });
          const filter = value.filter;
          if (filter !== undefined && (!filter || typeof filter !== "object" || Array.isArray(filter) ||
              !["WB", "OZON"].includes(filter.market) || !["1", "2"].includes(filter.store) ||
              typeof filter.article !== "string" || !filter.article.trim() || filter.article.length > 120 ||
              (filter.includeStarted !== undefined && typeof filter.includeStarted !== "boolean")))
            return new Response(null, { status: 400 });
          const rows = printingRoute.listPrintingSupplyGeometryCandidates({ dbFile, filter });
          if (!Array.isArray(rows) || rows.length > 4_000 ||
              (filter?.includeStarted && rows.some(row => typeof row.started !== "boolean" ||
                typeof row.geometryEligible !== "boolean")))
            return new Response(null, { status: 503 });
          return Response.json({ ok: true, rows });
        }
        if (url.pathname === "/route-probe") {
          let source = value.source;
          if (source?.rawUid !== undefined && source.rowId === undefined) {
            if (source.kind !== "stock" || typeof source.supplyId !== "string" ||
                !/^[a-z0-9_-]+:\d+$/i.test(source.supplyId) || source.supplyId.length > 160 ||
                typeof source.rawUid !== "string" || !source.rawUid || source.rawUid.length > 240)
              return new Response(null, { status: 400 });
            const { results } = await printingDb.prepare(`
              SELECT p.row_id AS rowId,s.department FROM printing_positions p
              JOIN printing_supplies s ON s.id=p.supply_id
              WHERE p.supply_id=? AND p.stock_archived=0 AND s.kind='stock' AND s.status='open' AND s.retired=0
                AND coalesce(nullif(json_extract(p.payload,'$.rawUid'),''),p.row_id)=? LIMIT 2
            `).bind(source.supplyId, source.rawUid).all();
            if (results.length !== 1) return Response.json({ ok: true, source: null });
            const { rowId, department } = results[0];
            source = { supplyId: source.supplyId, rowId, kind: "stock" };
            const fact = printingRoute.inspectPrintingRouteSource({ dbFile, source });
            return Response.json({ ok: true, source: fact && { ...fact, rowId, department } });
          }
          return Response.json({ ok: true, source: printingRoute.inspectPrintingRouteSource({ dbFile, source }) });
        }
        if (url.pathname === "/route-receipt") {
          return Response.json({ ok: true, result: printingRoute.readPrintingRouteReceipt({ dbFile, intent: value.intent }) });
        }
        if (url.pathname === "/route-cancel") {
          const result = await printingDatabase.run(() => printingRoute.cancelPrintingRoute({ dbFile, intent: value.intent }));
          return Response.json({ ok: true, result });
        }
        const result = await printingDatabase.run(() => printingRoute.applyPrintingRoute({ dbFile, intent: value.intent }));
        if (result.status === "applied")
          catalogRevision = Math.max(Date.now(), catalogRevision + 1);
        return Response.json({ ok: true, result });
      } catch {
        const code = areaAction ? "printing-area-unavailable" : "printing-route-unavailable";
        return Response.json({ ok: false, code }, { status: 409 });
      }
    };
    const mainScript = path.join(mainFolder, "server", "index.js");
    const mainEntry = { modulesRoot: mainFolder, modules: [{ type: "ESModule",
      path: path.join(mainFolder, "server", "index.mjs"), contents: await readFile(mainScript, "utf8") }] };
    start("main", mainFolder, mainEntry, settings.ritm, { bindings: {
      RITM_LOCAL_D1_PRODUCTION: "true",
      ...(/^[a-f0-9]{64}$/.test(plannerTokenHash || "") && { RITM_PLANNER_TOKEN_SHA256: plannerTokenHash }),
      RITM_LOCAL_ARKADY_KEY: arkadyKey,
      ...(layoutWorkflowSeed && { RITM_LOCAL_LAYOUTS: "true", RITM_LOCAL_LAYOUT_KEY: layoutKey }),
      ...(printingRoute?.supportsStockRoutes === true && { RITM_LOCAL_STOCK_ROUTING: "true" }),
      ...(typeof printingRoute?.listPrintingSupplyGeometryCandidates === "function" && { RITM_LOCAL_SUPPLY_SIZE_SYNC: "true" }),
      ...(layoutDesignerPinHash && { RITM_LAYOUT_DESIGNER_PIN_HASH: layoutDesignerPinHash }),
      ...(layoutApprovalRecipientNames && { RITM_LAYOUT_APPROVAL_RECIPIENT_NAMES: layoutApprovalRecipientNames }),
      ...(printingRoute && { RITM_LOCAL_PRINTING_ROUTE_KEY: catalogRouteKey, RITM_LOCAL_CATALOG_ROUTE_REVIEW_ACTIVE: "true" }),
      ...(stockSeed && { RITM_LOCAL_STOCK_SEED: stockSeed }),
      ...(ownerPinConfigured && { RITM_OWNER_USER_IDS: owners.join(","), RITM_OWNER_PIN_KEY: ownerPinKey }),
      RITM_ASSEMBLY_V2_TARGET_URL: assemblyOrigin, RITM_ASSEMBLY_V2_FEED_SECRET: keys.assembly,
      RITM_ZZZ_SUPPLY_SECRET: keys.printing, RITM_PRINTING_D1_WORK_KEY: keys.kpi,
    }, serviceBindings: {
      RITM_LOCAL_PRINTING_STATE: async request => asLocal(await printingState(request)),
      RITM_CONTROL_FACTS: async request => asLocal(await controlFacts(request, assemblyDb, printingDb)),
      RITM_LOCAL_POSITION_TARGETS: async request => asLocal(await (new URL(request.url).pathname === "/supply-launch"
        ? readSupplyLaunchDelivery(request, assemblyDb, printingDb)
        : readPositionTargets(request, assemblyDb, printingDb))),
      ...(layoutWorkflowSeed && { RITM_LOCAL_LAYOUT_FILES: async request => asLocal(await layoutFiles(request)) }),
    } });
    await Promise.all([...apps.values()].map(worker => worker.ready));
    let designerPinConfigured = false;
    let layoutApprovalRecipients;
    if (layoutWorkflowSeed) {
      const result = await layoutService("POST", "?action=initialize", layoutWorkflowSeed);
      const state = await result.json();
      required(result.ok && state.ok, "Не подтверждён перенос реестра макетов.");
      designerPinConfigured = state.designerPinConfigured === true;
      layoutApprovalRecipients = state.approvalRecipients;
    }
    const [printingD1, assemblyD1] = await Promise.all(["printing","assembly"].map(app => apps.get(app).getD1Database("DB")));
    printingDb = printingDatabase.connect(printingD1);
    assemblyDb = assemblyD1;
    media = await staffMedia({stageRoot,filenames,key:keys.kpi,fetchWorker,
      ...(isolated && { fetchSource: async () => { throw new Error("В изолированном тесте внешние медиа недоступны."); } }),
      getBucket:() => apps.get("assembly").getR2Bucket("BUCKET")});
    returns = createReturnsApi({
      file: path.join(stageRoot, "returns.sqlite"),
      catalog: createReturnsCatalog({ assemblyDb: { prepare: (...args) => assemblyDb.prepare(...args) }, media }),
      scannerOrigin: returnsScannerOrigin,
      scannerCertificate: returnsScannerCertificate,
      async authorize(req) {
        const cookie = req.headers.get("cookie");
        if (!cookie) return null;
        const response = await fetchWorker("main", new Request(new URL("/api/runtime", req.url), { headers: { cookie } }));
        if (!response.ok) { await response.body?.cancel(); return null; }
        const state = await response.json();
        if (!state.authorized || state.mustChangePin || !["owner", "manager"].includes(state.role)) return null;
        const name = state.displayName || state.username || "Владелец РИТМа";
        return { key: state.role + ":" + (state.username || name), name };
      },
    });
    if (retired.size) await sync(true);
    else void sync();
    timer = setInterval(() => { void background(() => sync()); }, intervalMs);
    timer.unref();
    async function dispatch(app, req, remoteAddress, layoutPrintingCookie) {
      if (closed || !apps.has(app)) return new Response(null, { status: 503 });
      const url = new URL(req.url);
      if ((app === "main" && (url.pathname === arkadyTickPath || url.pathname === catalogRouteTickPath || url.pathname === catalogRoutePreviewPath || url.pathname === catalogGeometryPath || url.pathname === layoutInternalPath ||
        /^\/api\/assembly-v2\//.test(url.pathname) ||
        /^\/api\/printing-workspace-(feed|write)$/.test(url.pathname))) ||
        (app === "assembly" && signedAssemblyPaths.has(url.pathname)) ||
        (app === "printing" && url.pathname.startsWith("/api/reporting/"))) return new Response(null, { status: 404 });
      const safe = new Headers();
      for (const [key, value] of req.headers) if (browserHeaders.has(key)) safe.set(key, value);
      if (app === "main" && req.method === "GET" && url.pathname === "/api/ozon-planner-work" && req.headers.has("authorization"))
        safe.set("authorization", req.headers.get("authorization"));
      if (typeof remoteAddress === "string" && isIP(remoteAddress)) safe.set("cf-connecting-ip", remoteAddress);
      if (app === "main" && url.pathname.startsWith("/api/returns/")) {
        for (const name of ["origin", "x-ritm-return-device"]) {
          const value = req.headers.get(name);
          if (value) safe.set(name, value);
        }
        return returns.handle(new Request(req, { headers: safe }));
      }
      if (app === "main" && ["GET", "HEAD"].includes(req.method) && /^\/returns(?:\/scan)?\/?$/u.test(url.pathname)) {
        // Serve the Main HTML shell while keeping the browser at its returns route.
        return fetchWorker("main", new Request(new URL("/", url), { method: req.method, headers: safe }));
      }
      if (app === "printing" && req.method === "GET" && url.searchParams.get("catalogRevision") === "1" &&
          ["/api/printing-workspace", "/api/printing-cutter"].includes(url.pathname)) {
        const department = url.pathname === "/api/printing-cutter" ? "cutter" : url.searchParams.get("department");
        const current = await printingSession(fetchWorker, url, safe.get("cookie"));
        if (!["box", "roll", "cutter"].includes(department) || current?.department !== department)
          return new Response(null, { status: 401 });
        const titleRevision = media.catalogTitleRevision();
        const {production, layoutRevision} = workEvents.signals(department);
        return Response.json({ catalogRevision: `${catalogRevision}:${titleRevision}:${production}`, layoutRevision }, {headers:{"cache-control":"no-store"}});
      }
      if (app === "printing" && url.pathname === "/api/printing-layouts") {
        const result = layoutWorkflowSeed ? await forwardPrintingLayouts(req, safe, layoutPrintingCookie, {
          fetchWorker, layoutService, media, reconcilePrintingLayoutFormats, catalogRevision: catalogRevision + ":" + workEvents.signals().layoutRevision,
        }) : Response.json({ message: "Реестр макетов пока недоступен." }, { status: 503 });
        if (req.method === "POST" && result.ok) workEvents.saved(app, url.pathname, url.searchParams.get("view"));
        return result;
      }
      if (app === "printing" && url.pathname === "/api/printing-write" && req.method === "POST") {
        const guarded = await guardPrintingLayout(req, safe, url);
        if (guarded) return guarded;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const browser = new Request(req.url,{method:req.method,headers:safe});
        const localImage = await media.image(app,browser);
        if (localImage) return localImage;
      }
      if ((app === "main" || app === "assembly") && req.method === "GET" && url.pathname === "/api/catalog-revision") {
        const session = await fetchWorker(app, new Request(new URL(app === "main" ? "/api/runtime" : "/api/access", url), { headers: safe }));
        const state = session.ok && await session.json();
        if (!state || (app === "main" ? !state.authorized || state.mustChangePin || !["owner","manager"].includes(state.role)
          : !["owner","manager","collector","returns"].includes(state.role)))
          return new Response(null, {status:401});
        return Response.json({ revision: String(catalogRevision) }, {headers:{"cache-control":"no-store"}});
      }
      const command = app === "assembly" && req.method === "POST" && url.pathname === "/api/command"
        ? await req.clone().json().catch(() => null) : null;
      const response = await fetchWorker(app,req,safe);
      if (req.method === "POST" && response.ok) workEvents.saved(app, url.pathname);
      if (app === "assembly" && req.method === "POST" && response.ok &&
          (["catalog.save", "catalog.activate", "catalog.importWbPhotos", "catalog.attachLabels", "photo.assign"].includes(command?.action) ||
           ["/api/catalog/route-reapply", "/api/catalog/import/activate"].includes(url.pathname))) notifyCatalogSave();
      if (app === "main" && req.method === "POST" && url.pathname === "/api/roll-supplies" &&
          response.ok && response.headers.get("x-ritm-supply-started") === "1") {
        // A poll already in progress may have read the former snapshot before the launch committed.
        void Promise.resolve(running).catch(() => undefined)
          .then(() => !closed && background(() => sync(true))).catch(() => undefined);
      }
      const prepared = app === "printing" ? await withPrintingSupplyDeadlines(req, response, readPrintingDeadlines) : response;
      return media.decorate(app,req,prepared);
    }
    async function importStatus() {
      if (!currentSupply) return undefined;
      const { shipmentId } = currentSupply.assembly;
      const assembly = await assemblyDb.prepare("SELECT 1 AS ready FROM av2_supplies WHERE origin_shipment_id=? AND source_active=1 LIMIT 1")
        .bind(shipmentId).first();
      const printing = await Promise.all(currentSupply.printing.map(async ({ supply }) => {
        const row = await printingDb.prepare("SELECT count(*) AS positions FROM printing_positions WHERE supply_id=?")
          .bind(supply.id).first();
        return [supply.department, row.positions];
      }));
      const stock = await Promise.all((seed.addedStockUids || []).map(async uid => {
        const row = await printingDb.prepare("SELECT count(*) AS positions FROM printing_positions WHERE row_id=? AND stock_archived=0")
          .bind(uid).first();
        return row.positions === 1;
      }));
      return { assembly: assembly?.ready === 1, printing: Object.fromEntries(printing), stock: stock.every(Boolean) };
    }
    async function assemblyArchiveStatus() {
      if (!retired.size) return undefined;
      const { results } = await assemblyDb.prepare(`SELECT s.origin_shipment_id AS id, max(s.source_active) AS active,
        max(CASE WHEN p.source_active=1 OR p.ready=1 THEN 1 ELSE 0 END) AS visiblePositions
        FROM av2_supplies s LEFT JOIN av2_positions p ON p.supply_id=s.id
        WHERE s.origin_shipment_id IN (SELECT value FROM json_each(?)) GROUP BY s.origin_shipment_id`)
        .bind(JSON.stringify([...retired])).all();
      const stillActive=results.filter(row => row.active === 1 || row.visiblePositions === 1).length;
      return { expected:retired.size, archived:results.length-stillActive, stillActive, absent:retired.size-results.length };
    }
    if (backend && hotUpdate.pointerRoot) {
      required(path.isAbsolute(hotUpdate.pointerRoot) && inStage(path.resolve(hotUpdate.pointerRoot)), "Указатель должен находиться в папке РИТМа.");
      await mkdir(hotUpdate.pointerRoot, { recursive: true });
      required(inStage(await realpath(hotUpdate.pointerRoot)), "Указатель находится вне локальной папки РИТМа.");
      for (const app of apps.keys()) publishers.push(watchBackendPublication({ app,
        releaseRoot: hotUpdate.releaseRoot, pointerFile: path.join(hotUpdate.pointerRoot, app, "current.json"),
        coordinator: backend, onResult: hotUpdate.onResult }));
    }
    // Apply this wrapper to the whole staffHandler, not just dispatch(): the
    // handler drains the worker response stream, even after a browser closes.
    function withHttpRequest(handler, app) {
      if (!backend) return handler;
      return async (req, res) => {
        const abort = new AbortController();
        const disconnect = () => abort.abort(new Error("Клиент закрыл запрос до обработки."));
        req.once("aborted", disconnect);
        try { await backend.withRequest(() => handler(req, res), { signal: abort.signal, localRead: localReadScope(app,req.method,req.url) }); }
        catch {
          if (!res.destroyed && !res.headersSent) {
            res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
            res.end('{"ok":false,"message":"Сервер временно недоступен."}');
          }
        } finally { req.off("aborted", disconnect); }
      };
    }
    const external = operation => (...args) => backend ? backend.withRequest(() => operation(...args)) : operation(...args);
    return { dispatch, sync: external(sync), close, importStatus: external(importStatus), assemblyArchiveStatus: external(assemblyArchiveStatus), replayCatalogRoute: external(replayCatalogRoute), repairImportedCatalogRoute: external(repairImportedCatalogRoute), ownerPinConfigured, designerPinConfigured, returnsScannerOrigin,
      withHttpRequest, swapBackend: backend?.swap, backendStatus: backend?.status,
      layoutApprovalRecipients, reviewerConfigured: Boolean(reviewerBootstrap), cutterConfigured: Boolean(stageAccess.cutter), photoCacheInfo:media.cacheInfo,
      blockedRequests: () => ({ ...denied }) };
  } catch (error) {
    await close();
    throw error;
  }
}

function createWorkEvents(syncAssembly) {
  let layouts = 0, production = 0, nextSync = 0;
  let timer, pending, dirty = false, stopped = false;
  function schedule() {
    if (timer || pending || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      dirty = false;
      nextSync = Date.now() + 3000;
      // Regular reconciliation remains the fallback if a service is unavailable.
      pending = Promise.resolve().then(syncAssembly).catch(() => undefined).finally(() => {
        pending = undefined;
        if (dirty) schedule();
      });
    }, Math.max(750, nextSync - Date.now()));
    timer.unref();
  }
  return {
    signals(department) {
      return {
        production,
        ...(department !== 'cutter' && {layoutRevision:String(layouts)}),
      };
    },
    saved(app, path, view) {
      if (stopped) return;
      if ((app === 'printing' && path === '/api/printing-layouts' && !view?.startsWith('employee-')) ||
          (app === 'main' && path === '/api/layout-workflow')) layouts++;
      if (app === 'main' && path === '/api/roll-supplies') {
        layouts++;
        production++;
      }
      if (app === 'printing' && ['/api/printing-write','/api/printing-cutter/work','/api/printing-cutter'].includes(path)) {
        production++;
        dirty = true;
        schedule();
      }
    },
    imported(result) {
      if ([result?.box,result?.roll,result?.stocks?.box,result?.stocks?.roll]
        .some(entry => entry?.value?.supplies > 0 || entry?.value?.changed > 0)) production++;
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      return pending;
    },
  };
}
