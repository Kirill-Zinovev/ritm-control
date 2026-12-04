import { createHmac } from "node:crypto";
import { hexToBytes } from "@noble/hashes/utils.js";
import { CloudError } from "./access.js";
import { assertSameOrigin, encode64url, randomBytes } from "./auth.js";
import { designPeople } from "./localLayoutWorkflow.js";

export const layoutDesignerCookie = "__Host-ritm_layout_designer";
const pinPattern = /^\d{4}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const sessionMs = 30 * 24 * 60 * 60 * 1000;
const windowMs = 15 * 60 * 1000;
const designerPrincipal = Object.freeze({ id: "layout-designer", role: "manager", displayName: designPeople.designer });
const pinInvalid = () => new CloudError("layout_pin_invalid", "PIN дизайнера не подошёл.", 401);
const denied = () => new CloudError("layout_designer_required", "Войдите по PIN дизайнера.", 401);

export async function initializeLayoutDesigner({ DB, RITM_LAYOUT_DESIGNER_PIN_HASH: hash }) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS ritm_layout_designer_pin (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), pin_hash TEXT NOT NULL)`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS ritm_layout_designer_sessions (
      token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS ritm_layout_designer_attempts (
      bucket TEXT PRIMARY KEY, window_start INTEGER NOT NULL, attempts INTEGER NOT NULL)`),
  ]);
  if (hashPattern.test(hash || "")) {
    await DB.prepare(`INSERT INTO ritm_layout_designer_pin(singleton,pin_hash) VALUES(1,?)
      ON CONFLICT(singleton) DO UPDATE SET pin_hash=excluded.pin_hash
      WHERE ritm_layout_designer_pin.pin_hash<>excluded.pin_hash`).bind(hash).run();
  }
  return Boolean(await configuredHash(DB));
}

async function verifyPin(key, hash, pin) {
  const encoder = new TextEncoder();
  const signatureKey = await crypto.subtle.importKey("raw", encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", signatureKey, hexToBytes(hash), encoder.encode("layout-designer-pin:v1:" + pin));
}

function tokenHash(hash, token) {
  return createHmac("sha256", hash).update("layout-designer-session:v1:" + token).digest("hex");
}

function cookieToken(request) {
  const prefix = layoutDesignerCookie + "=";
  const parts = (request.headers.get("cookie") || "").split(/;\s*/u).filter(part => part.startsWith(prefix));
  const token = parts.length === 1 ? parts[0].slice(prefix.length) : "";
  return tokenPattern.test(token) ? token : "";
}

async function configuredHash(DB) {
  return (await DB.prepare("SELECT pin_hash FROM ritm_layout_designer_pin WHERE singleton=1").first())?.pin_hash;
}

export async function layoutDesignerPrincipal(request, { DB }, now = Date.now()) {
  const token = cookieToken(request);
  if (!token) throw denied();
  const hash = await configuredHash(DB);
  if (!hash || !(await DB.prepare("SELECT 1 FROM ritm_layout_designer_sessions WHERE token_hash=? AND expires_at>?")
    .bind(tokenHash(hash, token), now).first())) throw denied();
  return designerPrincipal;
}

function sessionResponse(token = "", maxAge = 0) {
  return Response.json({ ok: true, role: token ? "designer" : null }, { headers: {
    "cache-control": "no-store",
    "set-cookie": `${layoutDesignerCookie}=${token}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  } });
}

async function reserveAttempt(DB, ip, now) {
  const bucket = ip || "office";
  const start = Math.floor(now / windowMs) * windowMs;
  const result = await DB.batch(["*", bucket].map(id => DB.prepare(`INSERT INTO ritm_layout_designer_attempts(bucket,window_start,attempts)
    VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET
    attempts=CASE WHEN window_start=excluded.window_start THEN min(attempts+1,51) ELSE 1 END,
    window_start=excluded.window_start RETURNING attempts`).bind(id, start)));
  if (result[0].results[0].attempts > 50 || result[1].results[0].attempts > 6)
    throw new CloudError("layout_pin_rate_limited", "Слишком много попыток. Попробуйте через 15 минут.", 429);
  return bucket;
}

export async function layoutEmployeeAccess(request, bindings, action, now = Date.now()) {
  const { DB } = bindings;
  if (action === "employee-session") {
    const principal = await layoutDesignerPrincipal(request, bindings, now).catch(error => {
      if (error.code === "layout_designer_required") return null;
      throw error;
    });
    return Response.json({ ok: true, role: principal ? "designer" : null }, { headers: { "cache-control": "no-store" } });
  }
  assertSameOrigin(request);
  const hash = await configuredHash(DB);
  if (action === "employee-sign-out") {
    const token = cookieToken(request);
    if (hash && token) await DB.prepare("DELETE FROM ritm_layout_designer_sessions WHERE token_hash=?").bind(tokenHash(hash, token)).run();
    return sessionResponse();
  }
  if (!hash) throw new CloudError("layout_pin_not_configured", "PIN дизайнера ещё не настроен.", 503);
  const input = await request.json().catch(() => null);
  if (typeof input?.pin !== "string" || !pinPattern.test(input.pin)) throw pinInvalid();
  const bucket = await reserveAttempt(DB, request.headers.get("cf-connecting-ip"), now);
  if (!await verifyPin(bindings.RITM_LOCAL_LAYOUT_KEY, hash, input.pin)) throw pinInvalid();
  const token = encode64url(randomBytes(32));
  await DB.batch([
    DB.prepare("DELETE FROM ritm_layout_designer_sessions WHERE expires_at<=?").bind(now),
    DB.prepare("INSERT INTO ritm_layout_designer_sessions(token_hash,expires_at) VALUES(?,?)").bind(tokenHash(hash, token), now + sessionMs),
    DB.prepare("DELETE FROM ritm_layout_designer_attempts WHERE bucket=? OR window_start<?").bind(bucket, now - windowMs),
  ]);
  return sessionResponse(token, sessionMs / 1000);
}
