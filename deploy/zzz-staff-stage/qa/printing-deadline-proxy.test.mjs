import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createPrintingDeadlineReader, withPrintingSupplyDeadlines } from "../runtime/staff-runtime.mjs";

test("the visible deadline times out while the shared loopback read can finish", async () => {
  const pending = Promise.withResolvers();
  const value = { printBy: "2026-12-10T12:00:00+03:00" };
  const calls = [];
  const read = createPrintingDeadlineReader(department => {
    calls.push(department);
    return pending.promise;
  }, { deadlineMs: 10 });
  assert.equal(await read("roll"), null);
  assert.equal(await read("roll"), null);
  assert.deepEqual(calls, ["roll"]);
  pending.resolve(value);
  await setImmediate();
  assert.equal(await read("roll"), value);
  assert.equal(await read("box"), value);
  assert.deepEqual(calls, ["roll", "box"]);
});

const request = (query = "department=box") => new Request("https://zzz/api/printing-workspace?" + query);

test("adds confirmed dates to the exact supplies in an authenticated printing list", async () => {
  const readyAt = "2026-12-07T15:00:00.000Z";
  const supplies = [
    { id: "local-box-document:35", name: "Одинаковое имя", kind: "supply" },
    { id: "older-box-document:35", name: "Одинаковое имя", kind: "supply" },
    { id: "box-stocks-document:35", kind: "stock" },
  ];
  const response = Response.json({ supplies, revision: 3 }, { headers: { etag: '"old"' } });
  const result = await withPrintingSupplyDeadlines(request(), response, async department => {
    assert.equal(department, "box");
    return [{ id: supplies[0].id, readyAt }, { id: supplies[2].id, readyAt }];
  });
  assert.deepEqual(await result.json(), {
    supplies: [{ ...supplies[0], printDeadline: readyAt }, ...supplies.slice(1)],
    revision: 3,
  });
  assert.equal(result.headers.has("etag"), false);
});

test("keeps denied responses, individual selections and journals outside the deadline lookup", async () => {
  const supplies = [{ id: "local-box-document:35", kind: "supply" }];
  let calls = 0;
  const read = async () => { calls++; };
  for (const [req, response] of [
    [request(), Response.json({}, { status: 401 })],
    [request("department=box&supply=local-box-document%3A35"), Response.json({ supplies })],
    [request("department=roll&journal=page"), Response.json({ supplies })],
    [request("department=cutter"), Response.json({ supplies })],
  ]) {
    assert.equal(await withPrintingSupplyDeadlines(req, response, read), response);
  }
  assert.equal(calls, 0);
});

test("a missed deadline read still returns the normal printing list", async () => {
  const response = Response.json({ supplies: [{ id: "local-box-document:35", kind: "supply" }] });
  assert.equal(await withPrintingSupplyDeadlines(request(), response, async () => {
    throw new Error("deadline source is temporarily unavailable");
  }), response);
});
