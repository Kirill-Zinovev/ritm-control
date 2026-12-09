import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createReturnsApi } from "../runtime/returns.mjs";

const origin = "https://zzz:8671";
const photographed = "KS0006.A6844";
const bare = "CS0003.A0288";

async function setup(t, scannerOrigin) {
  const tmp = await mkdtemp(path.join(tmpdir(), "ritm-returns-"));
  const file = path.join(tmp, "journal.sqlite");
  const time = { now: Date.parse("2026-12-08T22:30:00Z") };
  const api = () => createReturnsApi({ file, clock: () => time.now, scannerOrigin,
    ...(scannerOrigin && { scannerCertificate: new Uint8Array([0x30, 0x02]) }),
    authorize: async req => {
      const name = decodeURIComponent(req.headers.get("x-test-operator") || "");
      return name ? { key: name, name } : null;
    },
    catalog: {
      async lookupMany() { return new Map([[photographed, { name: "Наклейки", photoUrl: "/sample.webp" }]]); },
      async photo(article) { return new Response(article, { status: 200 }); },
    },
  });
  let server = api();
  t.after(async () => {
    server.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const request = (route, input, { operator, from = origin, device } = {}) => server.handle(new Request(origin + "/api/returns/" + route, {
    method: input === undefined ? "GET" : "POST",
    headers: {
      ...(input !== undefined && { origin: from, "content-type": "application/json" }),
      ...(operator && { "x-test-operator": encodeURIComponent(operator) }), ...(device && { "x-ritm-return-device": device }),
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  }));
  const pc = (route, input, operator = "Ирина") => request(route, input, { operator });
  async function pair(station) {
    const result = await pc("pairings", { station }).then(r => r.json());
    const url = new URL(result.url);
    assert.equal(url.pathname, "/returns/scan");
    assert.equal(url.search, "");
    const token = new URLSearchParams(url.hash.slice(1)).get("pair");
    return { token, expiresAt: result.expiresAt };
  }
  return { request, pc, pair, time, reopen() { server.close(); server = api(); } };
}

test("pairing points the phone at its own HTTPS origin and only the desktop can download its certificate", async t => {
  const scanner = "https://192.168.0.35:8671";
  const { request, pc } = await setup(t, scanner);
  const pairing = await pc("pairings", { station: randomUUID() }).then(response => response.json());
  assert.equal(new URL(pairing.url).origin, scanner);
  assert.equal(pairing.certificateUrl, "/api/returns/certificate");
  const certificate = await pc("certificate");
  assert.match(certificate.headers.get("content-disposition"), /RITM-Returns-CA\.cer/);
  assert.equal((await request("certificate")).status, 401);
});

test("paired phone adds returns to its PC and journal, including articles without a catalog photo", async t => {
  const { request, pc, pair, reopen } = await setup(t);
  const station = randomUUID();
  const { token } = await pair(station);
  const { deviceToken } = await request("connect", { token }).then(res => res.json());
  assert.equal((await request("connect", { token })).status, 410);
  const first = { deviceToken, article: photographed, scanId: randomUUID(), sheetNumber: 2, sheetTotal: 2 };
  const added = await request("scan", first).then(r => r.json());
  assert.equal(added.item.quantity, 1);
  assert.equal(added.item.photoUrl, undefined);
  await request("scan", first);
  assert.equal((await request("scan", { ...first, article: bare })).status, 409);
  await request("scan", { deviceToken, article: bare, scanId: randomUUID() });
  const list = await pc("station?station=" + station).then(r => r.json());
  assert.equal(list.connected, true);
  assert.deepEqual(list.items.map(r => [r.article, r.quantity, r.photoUrl, r.sheetTotal]),
    [[bare, 1, undefined, null], [photographed, 1, "/sample.webp", 2]]);
  assert.equal((await pc("station?station=" + station, undefined, "Ольга")).status, 404);
  assert.equal((await request("photo/" + photographed)).status, 401);
  assert.equal((await pc("photo/" + photographed)).status, 200);
  reopen();
  const log = await pc("journal?day=2026-12-09&article=KS0006").then(r => r.json());
  assert.equal(log.items.length, 1);
  assert.equal(log.items[0].operator, "Ирина");
  assert.deepEqual((await pc("journal?day=2026-12-08").then(r => r.json())).items, []);
});

test("expiry, disconnect and station ownership prevent stale handsets from writing", async t => {
  const { request, pc, pair, time } = await setup(t);
  const station = randomUUID();
  const first = await pair(station);
  time.now = Date.parse(first.expiresAt) + 1;
  assert.equal((await request("connect", { token: first.token })).status, 410);
  const { token } = await pair(station);
  const { deviceToken } = await request("connect", { token }).then(r => r.json());
  assert.equal((await request("device", undefined, { device: deviceToken })).status, 200);
  time.now += 4 * 60_000 + 1;
  const scan = { deviceToken, article: bare, scanId: randomUUID() };
  assert.equal((await request("scan", scan)).status, 401);
  await pc("station?station=" + station);
  assert.equal((await request("scan", scan, { from: "https://other.invalid" })).status, 403);
  assert.equal((await pc("disconnect", { station }, "Ольга")).status, 404);
  assert.equal((await pc("disconnect", { station })).status, 200);
  assert.equal((await request("scan", scan)).status, 401);
  const manual = await pc("scan", { station, article: bare, scanId: randomUUID() }).then(r => r.json());
  assert.equal(manual.item.quantity, 1);
});
