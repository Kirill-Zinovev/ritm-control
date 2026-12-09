import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const prefix = "/api/returns/";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const articlePattern = /^[A-Z]{2}\d{4}\.[A-Z]\d{4}$/u;
const index = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" });
const dayAt = ms => index.format(ms);
const secret = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");
const pairingLife = 3 * 60_000;
const deviceLife = 12 * 60 * 60_000;
const stationIdle = 4 * 60_000;
const connectedIdle = 45_000;
const catalogLife = 30_000;
const error = (status, message) => Response.json({ ok: false, message }, { status });
const ok = value => Response.json({ ok: true, ...value });
const photoRoute = /^photo\/([^/]+)$/u;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function safeDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value || "")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function openJournal(file) {
  const previous = lstatSync(file, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error("Возвраты должны храниться в обычном файле базы.");
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS return_stations (
        id TEXT PRIMARY KEY, owner_key TEXT NOT NULL, operator TEXT NOT NULL, last_pc INTEGER NOT NULL,
        pair_hash TEXT UNIQUE, pair_until INTEGER, device_hash TEXT UNIQUE, device_until INTEGER, last_phone INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS return_scans (
        id TEXT NOT NULL, station TEXT NOT NULL REFERENCES return_stations(id), article TEXT NOT NULL,
        day TEXT NOT NULL, at INTEGER NOT NULL, operator TEXT NOT NULL, sheet_number INTEGER, sheet_total INTEGER,
        PRIMARY KEY(station,id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS return_scans_day ON return_scans(day,at DESC);
      CREATE INDEX IF NOT EXISTS return_scans_station ON return_scans(station,day,at DESC);`);
    return db;
  } catch (issue) { db.close(); throw issue; }
}

async function jsonInput(req) {
  if (!/^application\/json(?:;|$)/iu.test(req.headers.get("content-type") || "")) return null;
  const body = await req.text();
  if (Buffer.byteLength(body) > 4096) return null;
  try {
    const data = JSON.parse(body);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

export function createReturnsApi({ file, authorize, catalog, scannerOrigin, scannerCertificate, clock = Date.now }) {
  let db;
  const cache = new Map();

  async function enrich(rows, time) {
    if (!rows.length) return [];
    if (cache.size > 2000) cache.clear();
    const articles = [...new Set(rows.map(row => row.article))];
    const missing = articles.filter(article => !(cache.get(article)?.until > time));
    if (missing.length) {
      const found = await catalog.lookupMany(missing).catch(() => new Map());
      for (const article of missing) cache.set(article, { until: time + catalogLife, data: found.get(article) || {} });
    }
    return rows.map(({ at, ...row }) => ({ ...row, at: new Date(at).toISOString(), ...cache.get(row.article)?.data }));
  }

  function stationFor(id, owner, time, create) {
    if (!matches(uuid, id)) return null;
    if (create) db.prepare(`INSERT OR IGNORE INTO return_stations(id,owner_key,operator,last_pc) VALUES(?,?,?,?)`)
      .run(id, owner.key, owner.name, time);
    const row = db.prepare("SELECT * FROM return_stations WHERE id=?").get(id);
    if (row && row.owner_key !== owner.key) return null;
    if (row && (row.last_pc < time - 20_000 || row.operator !== owner.name)) {
      db.prepare("UPDATE return_stations SET last_pc=?, operator=? WHERE id=?").run(time, owner.name, id);
    }
    return row || { id };
  }

  function phoneFor(token, time) {
    if (!matches(tokenPattern, token)) return null;
    const row = db.prepare(`SELECT * FROM return_stations WHERE device_hash=? AND device_until>? AND last_pc>?`)
      .get(digest(token), time, time - stationIdle);
    if (row && row.last_phone < time - 8_000) db.prepare("UPDATE return_stations SET last_phone=? WHERE id=?").run(time, row.id);
    return row;
  }

  const columns = "id,article,operator,at,1 AS quantity,sheet_number AS sheetNumber,sheet_total AS sheetTotal";
  async function handle(req) {
    const url = new URL(req.url);
    const route = url.pathname.slice(prefix.length);
    if (req.method === "HEAD" && !photoRoute.test(route)) return new Response(null, { status: 405 });
    const write = ["pairings", "connect", "scan", "disconnect"].includes(route);
    if (!write && !["station", "journal", "device", "certificate"].includes(route) && !photoRoute.test(route))
      return error(404, "Действие недоступно.");
    if (write ? req.method !== "POST" : !["GET", "HEAD"].includes(req.method))
      return error(405, "Метод недоступен.");
    if (write && req.headers.get("origin") !== url.origin) return error(403, "Откройте возвраты в этой вкладке РИТМа.");
    const input = write ? await jsonInput(req) : null;
    if (write && !input) return error(400, "Проверьте данные запроса.");
    const time = clock();

    if (route === "connect") {
      if (!matches(tokenPattern, input.token)) return error(400, "Откройте QR-код на компьютере.");
      db ??= openJournal(file);
      const deviceToken = secret();
      const connected = db.prepare(`UPDATE return_stations SET pair_hash=NULL,pair_until=NULL,
        device_hash=?,device_until=?,last_phone=? WHERE pair_hash=? AND pair_until>? AND last_pc>?`)
        .run(digest(deviceToken), time + deviceLife, time, digest(input.token), time, time - stationIdle);
      if (connected.changes !== 1) return error(410, "Код истёк. Откройте новый QR-код на компьютере.");
      return ok({ deviceToken });
    }

    if (route === "device") {
      db ??= openJournal(file);
      return phoneFor(req.headers.get("x-ritm-return-device"), time) ? ok({})
        : error(401, "Подключите телефон к компьютеру по QR-коду.");
    }

    const phone = route === "scan" && Object.hasOwn(input, "deviceToken");
    const owner = phone ? null : await authorize(req);
    if (!phone && !owner) return error(401, "Войдите в Главный РИТМ.");
    if (route === "certificate") {
      if (!scannerCertificate) return error(404, "Сертификат сканера ещё не установлен на сервере.");
      return new Response(scannerCertificate, { headers: { "content-type": "application/x-x509-ca-cert",
        "content-disposition": 'attachment; filename="RITM-Returns-CA.cer"' } });
    }
    const photo = photoRoute.exec(route);
    if (photo) return catalog.photo(photo[1], req);
    db ??= openJournal(file);

    if (route === "journal") {
      const day = url.searchParams.get("day") || dayAt(time);
      const article = (url.searchParams.get("article") || "").trim().toUpperCase();
      if (!safeDay(day) || article.length > 40) return error(400, "Проверьте дату и артикул.");
      const rows = db.prepare(`SELECT ${columns} FROM return_scans WHERE day=? AND instr(article,?)>0 ORDER BY at DESC,rowid DESC`)
        .all(day, article);
      return ok({ items: await enrich(rows, time) });
    }

    const id = route === "station" ? url.searchParams.get("station") : input?.station;
    const station = phone ? phoneFor(input.deviceToken, time) : stationFor(id, owner, time, route === "pairings" || route === "scan");
    if (!station) return error(phone ? 401 : 404, phone ? "Подключите телефон к компьютеру по QR-коду." : "Рабочее место недоступно.");

    if (route === "station") {
      const rows = db.prepare(`SELECT ${columns} FROM return_scans WHERE station=? AND day=? ORDER BY at DESC,rowid DESC`)
        .all(station.id, dayAt(time));
      return ok({ operator: owner.name, connected: station.device_until > time && station.last_phone > time - connectedIdle,
        items: await enrich(rows, time) });
    }

    if (route === "pairings") {
      const token = secret();
      const expiresAt = time + pairingLife;
      db.prepare(`UPDATE return_stations SET pair_hash=?,pair_until=?,last_pc=? WHERE id=?`)
        .run(digest(token), expiresAt, time, station.id);
      return ok({ url: new URL("/returns/scan#pair=" + token, scannerOrigin || url).href,
        expiresAt: new Date(expiresAt).toISOString(), ...(scannerCertificate && { certificateUrl: prefix + "certificate" }) });
    }

    if (route === "disconnect") {
      db.prepare(`UPDATE return_stations SET pair_hash=NULL,pair_until=NULL,device_hash=NULL,device_until=NULL,last_phone=NULL WHERE id=?`)
        .run(station.id);
      return ok({});
    }

    const article = typeof input.article === "string" && input.article.trim().toUpperCase();
    const number = input.sheetNumber ?? null;
    const total = input.sheetTotal ?? null;
    const validSheets = number === null && total === null || Number.isInteger(number) && Number.isInteger(total) && number >= 1 && total <= 99 && number <= total;
    if (!matches(articlePattern, article) || !matches(uuid, input.scanId) || !validSheets)
      return error(400, "Проверьте артикул и номер листа.");
    const operator = phone ? station.operator : owner.name;
    db.prepare(`INSERT INTO return_scans(id,station,article,day,at,operator,sheet_number,sheet_total)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(station,id) DO NOTHING`)
      .run(input.scanId, station.id, article, dayAt(time), time, operator, number, total);
    const saved = db.prepare(`SELECT ${columns} FROM return_scans WHERE station=? AND id=?`).get(station.id, input.scanId);
    if (saved.article !== article || saved.sheetNumber !== number || saved.sheetTotal !== total)
      return error(409, "Эта операция уже записана с другими данными.");
    if (phone) return ok({ item: { ...saved, at: new Date(saved.at).toISOString() } });
    return ok({ item: (await enrich([saved], time))[0] });
  }

  return { handle, close() { db?.close(); db = undefined; } };
}
