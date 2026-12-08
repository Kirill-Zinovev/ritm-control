import assert from "node:assert/strict";
import test from "node:test";
import { createCatalogFeedGate } from "../runtime/staff-runtime.mjs";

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
