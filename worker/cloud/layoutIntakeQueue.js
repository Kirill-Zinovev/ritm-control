// Layout intake entries contain only short identifiers and display metadata.
// Persist retry checkpoints beside their existing durable source receipts.
const dueAt = "coalesce(json_extract(payload,'$.nextAttemptAt'),cast(strftime('%s',created_at) as integer)*1000,0)";
const pending = "kind='layout-intake' AND json_extract(payload,'$.status')='pending'";
const queueIndex = `CREATE INDEX IF NOT EXISTS cloud_layout_intake_due
  ON cloud_operations(${dueAt},ordinal,created_at,id) WHERE ${pending}`;
const reconcileLease = "layout-intake";
const retryBase = 30_000;
const retryCap = 30 * 60_000;
const setup = new WeakMap();

export async function drainLayoutIntake(store, binding, process) {
  let index = setup.get(binding);
  if (!index) {
    index = store.db.prepare(queueIndex).run().catch(error => {
      setup.delete(binding);
      throw error;
    });
    setup.set(binding, index);
  }
  await index;
  const now = store.now();
  const { results: due } = await store.db.prepare(
    `SELECT id,payload,created_at FROM cloud_operations WHERE ${pending}
      AND ${dueAt}<=? ORDER BY ${dueAt},ordinal,created_at,id LIMIT 8`,
  ).bind(now).all();
  if (!due?.length) return;
  let lease;
  try { lease = await store.acquire(reconcileLease, 60_000); }
  catch (error) {
    if (error?.code === "cloud_operation_busy") return;
    throw error;
  }
  try {
    for (const received of due) {
      const { id, payload, created_at: createdAt } = received;
      const current = await store.db.prepare("SELECT payload FROM cloud_operations WHERE kind='layout-intake' AND id=?").bind(id).first("payload");
      if (current !== payload) continue;
      await store.renew(lease);
      const row = JSON.parse(payload);
      const attempts = (row.attempts || 0) + 1;
      let result;
      try {
        await process(row, createdAt);
        result = { status: "complete", outcome: "registered", nextAttemptAt: null, reason: null };
      } catch (error) {
        if (error?.code === "layout_source_missing") {
          result = { status: "complete", outcome: "source-removed", nextAttemptAt: null, reason: null };
        } else {
          result = {
            status: "pending",
            nextAttemptAt: store.now() + Math.min(retryCap, retryBase * 2 ** Math.min(attempts - 1, 6)),
            reason: error?.code === "layouts_unavailable" || error?.code === "layout_unavailable" ? "registry" : "temporary",
          };
        }
      }
      const value = { ...row, ...result, attempts, updatedAt: new Date(store.now()).toISOString() };
      await store.db.prepare(
        `UPDATE cloud_operations SET payload=? WHERE kind='layout-intake' AND id=? AND payload=?
         AND EXISTS (SELECT 1 FROM cloud_leases WHERE name=? AND owner=? AND fence=? AND expires_at>?)`,
      ).bind(JSON.stringify(value), id, payload, lease.name, lease.owner, lease.fence, store.now()).run();
    }
  } finally { await store.release(lease); }
}
