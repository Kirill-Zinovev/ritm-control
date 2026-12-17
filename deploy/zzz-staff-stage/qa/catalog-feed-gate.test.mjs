import assert from "node:assert/strict";
import test from "node:test";
import { createCatalogFeedGate, createPrintingFeedFetcher } from "../runtime/staff-runtime.mjs";

const unexpectedDeferral = () => assert.fail("Assembly read should have waited for the sweep");

test("a feed read waits for an active catalog sweep before reading Main", async () => {
  const gate = createCatalogFeedGate();
  const sweep = Promise.withResolvers();
  let called = false;
  const background = gate.schedule(() => sweep.promise);
  const read = gate.read(undefined, () => {
    called = true;
    return "feed";
  }, unexpectedDeferral);
  assert.equal(called, false);
  sweep.resolve();
  await background;
  assert.equal(await read, "feed");
  assert.equal(called, true);
});

test("periodic catalog work waits for every active Assembly reader and resumes once", async () => {
  const gate = createCatalogFeedGate();
  const first = Promise.withResolvers(), second = Promise.withResolvers(), started = Promise.withResolvers();
  let starts = 0;
  const readFirst = gate.read(undefined, () => first.promise, unexpectedDeferral);
  const readSecond = gate.read(undefined, () => second.promise, unexpectedDeferral);
  const schedule = () => gate.schedule(() => started.resolve(++starts), schedule);
  assert.equal(schedule(), undefined);
  assert.equal(schedule(), undefined);
  first.resolve();
  await readFirst;
  assert.equal(starts, 0);
  second.resolve();
  await readSecond;
  assert.equal(await started.promise, 1);
});

test("a slow sweep defers a feed on a bounded deadline without releasing the writer", async () => {
  const gate = createCatalogFeedGate(10);
  const sweep = Promise.withResolvers();
  const background = gate.schedule(() => sweep.promise);
  assert.equal(await gate.read(undefined, () => assert.fail("Read overlapped sweep"), () => "deferred"), "deferred");
  assert.equal(gate.schedule(() => assert.fail("Sweep overlapped sweep")), undefined);
  sweep.resolve();
  await background;
  assert.equal(await gate.read(undefined, () => "feed", unexpectedDeferral), "feed");
});

test("an aborted feed does not run later when the sweep settles", async () => {
  const gate = createCatalogFeedGate();
  const sweep = Promise.withResolvers();
  const background = gate.schedule(() => sweep.promise);
  const request = new AbortController();
  const read = gate.read(request.signal, () => assert.fail("Aborted read started"), () => "deferred");
  request.abort();
  assert.equal(await read, "deferred");
  sweep.resolve();
  await background;
  assert.equal(await gate.read(undefined, () => "feed", unexpectedDeferral), "feed");
});

test("failure of a sweep or feed releases the gate", async () => {
  const gate = createCatalogFeedGate();
  const background = gate.schedule(() => { throw new Error("sweep failed"); });
  const read = gate.read(undefined, () => { throw new Error("feed failed"); }, unexpectedDeferral);
  await assert.rejects(background, /sweep failed/);
  await assert.rejects(read, /feed failed/);
  assert.equal(await gate.schedule(() => "next sweep"), "next sweep");
});

const feed = "https://ritm-erp.zinovevkirill234.chatgpt.site/api/printing-workspace-feed?department=";

test("Box and Roll wait for the startup catalog sweep while stock remains available", async () => {
  const gate = createCatalogFeedGate();
  const sweep = Promise.withResolvers();
  const background = gate.schedule(() => sweep.promise);
  const calls = [];
  const get = createPrintingFeedFetcher(gate, async req => {
    calls.push(req.url);
    return Response.json({ stale: false });
  });
  const box = get(feed + "box");
  const roll = get(feed + "roll&supply=sheet%3A1&revision=123");
  assert.equal((await get(feed + "box&stock=1")).status, 200);
  assert.deepEqual(calls, [feed + "box&stock=1"]);
  sweep.resolve();
  await background;
  assert.deepEqual((await Promise.all([box, roll])).map(r => r.status), [200, 200]);
  assert.deepEqual(calls.slice(1).sort(), [feed + "box", feed + "roll&supply=sheet%3A1&revision=123"]);
});

test("Printing retries only a transient source lock and keeps the signed request intact", async () => {
  const calls = [];
  const get = createPrintingFeedFetcher(createCatalogFeedGate(), async req => {
    calls.push(req);
    if (calls.length === 1) return Response.json({ error: "assembly_v2_source_busy" }, { status: 409 });
    return Response.json({ stale: false });
  });
  const response = await get(feed + "box&since=123", { headers: { "x-assembly-v2-nonce": "fixture" } });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal(calls[1].headers.get("x-assembly-v2-nonce"), "fixture");
});

test("a busy timeout, cancellation or another conflict never authorizes a stale Printing read", async () => {
  const gate = createCatalogFeedGate(10);
  const sweep = Promise.withResolvers();
  const background = gate.schedule(() => sweep.promise);
  let calls = 0;
  const get = createPrintingFeedFetcher(gate, async () => {
    calls++;
    return Response.json({ error: "zzz_supply_revision_changed" }, { status: 409 });
  });
  assert.equal((await get(feed + "roll")).status, 409);
  assert.equal((await get(feed + "box", { signal: AbortSignal.abort() })).status, 409);
  assert.equal(calls, 0);
  sweep.resolve();
  await background;
  const changed = await get(feed + "roll");
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error, "zzz_supply_revision_changed");
  await assert.rejects(get(feed + "box", { method: "POST" }), /Неизвестный адрес/);
  await assert.rejects(get("https://example.test/api/printing-workspace-feed?department=box"), /Неизвестный адрес/);
  assert.equal(calls, 1);
});
