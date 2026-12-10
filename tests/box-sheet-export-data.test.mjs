import assert from "node:assert/strict";
import test from "node:test";
import { readBoxSheetExport } from "../src/boxSheetExportData.ts";

test("Excel export reads fresh inclusive windows with no missing or repeated dates", async () => {
  const seen = [];
  const result = await readBoxSheetExport({ from: "2026-10-28", to: "2026-12-01" }, new AbortController().signal,
    async (url, options) => {
      const { searchParams } = new URL(url, "https://local");
      assert.equal(searchParams.get("view"), "fbs-fbo");
      assert.equal(searchParams.get("export"), "1");
      assert.equal(options.cache, "no-store");
      const from = searchParams.get("from");
      const to = searchParams.get("to");
      seen.push([from, to]);
      return Response.json({ entries: [{ date: from, employeeId: "employee", employee: "Артём" }] });
    });
  assert.deepEqual(seen, [["2026-10-28", "2026-11-27"], ["2026-11-28", "2026-12-01"]]);
  assert.deepEqual(result.map(row => row.date), ["2026-10-28", "2026-11-28"]);
});

test("an invalid range or a failed second window does not return a partial Excel export", async () => {
  const signal = new AbortController().signal;
  for (const range of [{ from: "2026-02-29", to: "2026-03-01" }, { from: "2026-12-02", to: "2026-12-01" }]) {
    await assert.rejects(readBoxSheetExport(range, signal, async () => assert.fail("request for invalid date")),
      /корректный период/);
  }
  let requests = 0;
  await assert.rejects(readBoxSheetExport({ from: "2026-10-28", to: "2026-12-01" }, signal, async () => {
    requests++;
    return requests === 1 ? Response.json({ entries: [] }) : new Response(null, { status: 503 });
  }), /Не удалось получить листы/);
  assert.equal(requests, 2);
});
