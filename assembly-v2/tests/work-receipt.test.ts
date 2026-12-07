import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../server/api";
import { openDatabase } from "../server/local-db";
import { bootstrap } from "./fixtures";

test("the work form gets its committed receipt without waiting for a full workspace snapshot", async (t) => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const fixture = await bootstrap(db);
  let snapshots = 0;
  const apiDb = {
    ...db,
    snapshot: async (...args: Parameters<typeof db.snapshot>) => {
      snapshots++;
      return db.snapshot(...args);
    },
  };
  const payload = {
    positionId: fixture.a.id, employeeId: fixture.employee.id, operation: "packing", qty: 6,
  };
  const key = crypto.randomUUID();
  async function save(receiptOnly: boolean) {
    const response = await api(new Request("https://assembly.test/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "work.save", payload, key, receiptOnly }),
    }), apiDb, "work-receipt-collector", "collector");
    assert.equal(response.status, 200);
    return response.json();
  }
  const posted = await save(true);
  assert.deepEqual(posted, {
    result: { positionId: fixture.a.id }, state: null, refreshRequired: true, receiptOnly: true,
  });
  assert.equal(snapshots, 0);
  assert.deepEqual(await save(true), posted);
  assert.equal(db.sqlite.prepare("select count(*) n from av2_work where position_id=?").get(fixture.a.id)?.n, 1);
  const normal = await save(false);
  assert.equal(snapshots, 1);
  assert.ok(normal.state);
});
