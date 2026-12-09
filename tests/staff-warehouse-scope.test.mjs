import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureWarehouseReceiptScope } from "../deploy/zzz-staff-stage/runtime/staff-runtime.mjs";

test("warehouse receipt migration backs up old stock and can run again", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "ritm-warehouse-scope-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const filename = path.join(folder, "assembly.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE av2_warehouse_receipts (id TEXT PRIMARY KEY, carton_id TEXT, qty INTEGER);
    INSERT INTO av2_warehouse_receipts VALUES ('receipt', 'carton', 42);
  `);
  legacy.close();
  await ensureWarehouseReceiptScope(filename, folder);
  const current = new DatabaseSync(filename);
  try {
    const row = current.prepare("SELECT * FROM av2_warehouse_receipts").get();
    assert.deepEqual({ ...row }, { id: "receipt", carton_id: "carton", qty: 42, market: null, store: null });
    current.exec("UPDATE av2_warehouse_receipts SET market = 'WB', store = '2'");
  } finally { current.close(); }
  await ensureWarehouseReceiptScope(filename, folder);

  const backups = (await readdir(folder)).filter(entry => entry.startsWith("warehouse-receipt-scope-backup-"));
  assert.equal(backups.length, 1);
  const saved = new DatabaseSync(path.join(folder, backups[0], "assembly.sqlite"), { readOnly: true });
  const migrated = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual({ ...saved.prepare("SELECT * FROM av2_warehouse_receipts").get() },
      { id: "receipt", carton_id: "carton", qty: 42 });
    assert.deepEqual({ ...migrated.prepare("SELECT market, store FROM av2_warehouse_receipts").get() },
      { market: "WB", store: "2" });
  } finally {
    saved.close();
    migrated.close();
  }
});
