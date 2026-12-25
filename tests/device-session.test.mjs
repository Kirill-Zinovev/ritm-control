import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Miniflare } from "miniflare";
import { bindings } from "./cloud-env.mjs";
import { cloudSchemaStatements } from "./helpers/cloud-schema.mjs";

const origin = "https://ritm.test";
const day = 24 * 60 * 60 * 1000;
const ownerId = "test-owner-device-session";

test("local RITM remembers both PIN logins across worker restart, renews valid sessions and revokes them", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ritm-device-session-"));
  const options = {
    modules: true,
    scriptPath: fileURLToPath(new URL("../dist/server/index.js", import.meta.url)),
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    d1Persist: folder,
    bindings: {
      ...bindings,
      RITM_LOCAL_D1_PRODUCTION: "true",
      RITM_OWNER_USER_IDS: ownerId,
      RITM_OWNER_PIN_KEY: crypto.randomUUID() + crypto.randomUUID(),
    },
    outboundService: async () => { throw new Error("Network forbidden in session test"); },
  };
  let mf = new Miniflare(options);
  const post = (route, body, headers = {}) => mf.dispatchFetch(origin + route, {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const runtime = (cookie, headers = {}) => mf.dispatchFetch(origin + "/api/runtime", {
    headers: { cookie, ...headers },
  });
  function rememberedCookie(response, role) {
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, role === "owner" ? /^__Host-ritm_owner_session=/ : /^__Host-ritm_session=/);
    assert.match(cookie, /; HttpOnly; Secure; SameSite=/);
    const seconds = Number(cookie.match(/Max-Age=(\d+)/)?.[1]);
    assert.ok(seconds > 29 * day / 1000 && seconds <= 30 * day / 1000);
    return cookie.split(";")[0];
  }

  try {
    let db = await mf.getD1Database("DB");
    for (const statement of cloudSchemaStatements()) await db.prepare(statement).run();
    const ownerCredentials = { username: "test.owner", pin: "5072" };
    assert.equal((await post("/api/auth/owner-pin", ownerCredentials, {
      "oai-authenticated-user-id": ownerId,
    })).status, 200);
    const ownerCookie = rememberedCookie(await post("/api/auth/login", ownerCredentials), "owner");

    const created = await post("/api/auth/users", { username: "test.manager", displayName: "Manager" }, { cookie: ownerCookie });
    assert.equal(created.status, 201);
    const { user } = await created.json();
    const managerLogin = await post("/api/auth/login", { username: user.username, pin: user.temporaryPin });
    const managerCookie = rememberedCookie(managerLogin, "manager");
    assert.equal((await managerLogin.json()).sessionToken, undefined);
    assert.equal((await post("/api/auth/change-pin", { newPin: "87654321" }, { cookie: managerCookie })).status, 200);

    for (const table of ["ritm_owner_pin_sessions", "ritm_manager_sessions"]) {
      const row = await db.prepare("SELECT expires_at FROM " + table).first();
      assert.ok(row.expires_at > Date.now() + 29 * day);
    }

    // A worker update uses the same durable database and cookies.
    await mf.dispose();
    mf = new Miniflare(options);
    db = await mf.getD1Database("DB");
    for (const [cookie, role, table] of [
      [ownerCookie, "owner", "ritm_owner_pin_sessions"],
      [managerCookie, "manager", "ritm_manager_sessions"],
    ]) {
      const read = await runtime(cookie);
      const info = await read.json();
      assert.equal(info.role, role);
      assert.equal(info.deviceSessionDays, 30);
      assert.equal(rememberedCookie(read, role), cookie);
      // A still-valid legacy 12-hour login is upgraded when the device returns.
      await db.prepare("UPDATE " + table + " SET expires_at=?").bind(Date.now() + day / 2).run();
      const renewed = await runtime(cookie);
      assert.equal(rememberedCookie(renewed, role), cookie);
      assert.equal((await renewed.json()).role, role);
      assert.ok((await db.prepare("SELECT expires_at FROM " + table).first()).expires_at > Date.now() + 29 * day);
      assert.equal(rememberedCookie(await runtime(cookie), role), cookie);
    }

    // A legacy tab bearer must not override a current local browser cookie.
    assert.equal((await (await runtime(managerCookie, {
      authorization: "Bearer " + "x".repeat(43),
    })).json()).role, "manager");

    const logout = await post("/api/auth/logout", {}, { cookie: managerCookie });
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal((await (await runtime(managerCookie)).json()).authorized, false);
    await db.prepare("UPDATE ritm_owner_pin_sessions SET expires_at=?").bind(Date.now() - 1).run();
    const expired = await runtime(ownerCookie);
    assert.equal((await expired.json()).authorized, false);
    assert.equal(expired.headers.get("set-cookie"), null);
  } finally {
    await mf.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});
