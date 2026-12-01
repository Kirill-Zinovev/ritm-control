import assert from "node:assert/strict";
import test from "node:test";
import { readAssemblyV2Report } from "../worker/cloud/assemblyV2Report.js";
import { assemblyV2Origin } from "../worker/cloud/assemblyV2Transport.js";

const bindings = { RITM_ASSEMBLY_V2_TARGET_URL: assemblyV2Origin, RITM_ASSEMBLY_V2_FEED_SECRET: "a".repeat(64) };
const fetchReport = events => async () => Response.json({
  ok: true, schemaVersion: 1, revision: 1, events, next: null,
});
const row = {
  id: "work-1", createdAt: "2026-12-01T09:00:00.000Z", employeeId: "employee-1", employee: "Сборщик",
  operation: "packing", qty: 12, norm: 40, coefficient: 0.3, sku: "SKU-1", scope: "warehouse",
};
const carryover = {
  date: "2026-12-01", capturedAt: Date.parse("2026-12-01T09:30:00Z"),
  events: [row, { ...row, id: "work-2" }, { ...row, id: "work-3" }], canceledIds: ["work-3"],
};

test("the local report keeps native work, deduplicates archived events and excludes cancellations", async () => {
  const native = { ...row, qty: 20 };
  const url = new URL("https://zzz/api/assembly?date=2026-12-01");
  const result = await readAssemblyV2Report(url, bindings, { fetcher: fetchReport([native]), carryover });
  assert.deepEqual(result.events.map(event => [event.eventId, event.quantity]), [["work-1", 20], ["work-2", 12]]);
  assert.equal(result.quality.invalidRecords, 0);
});

test("the day-only archive does not contribute to a later day", async () => {
  const url = new URL("https://zzz/api/assembly?date=2026-12-02");
  const result = await readAssemblyV2Report(url, bindings, { fetcher: fetchReport([]), carryover });
  assert.equal(result.events.length, 0);
});
