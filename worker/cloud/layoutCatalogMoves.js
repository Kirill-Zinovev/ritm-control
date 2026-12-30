import { assemblyV2Configured, callAssemblyV2 } from "./assemblyV2Transport.js";

// Persist the change in the same transaction as the layout rename. The signed
// catalog service deduplicates by command ID, including a lost HTTP response.
export const layoutChangeTable = "ritm_layout_catalog_moves";
export const layoutChangeSchema = "CREATE TABLE IF NOT EXISTS ritm_layout_catalog_moves (" +
  "id TEXT PRIMARY KEY NOT NULL, article TEXT NOT NULL, previous TEXT NOT NULL, next TEXT NOT NULL)";

export async function deliverLayoutChanges(bindings, fetcher, limit = 8) {
  if (bindings.RITM_LOCAL_D1_PRODUCTION !== "true" || bindings.RITM_LOCAL_LAYOUTS !== "true" ||
      !assemblyV2Configured(bindings)) return;
  const db = bindings.DB;
  try {
    if (!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").bind(layoutChangeTable).first()) return;
    const {results} = await db.prepare("SELECT * FROM ritm_layout_catalog_moves ORDER BY rowid LIMIT ?").bind(limit).all();
    for (const {id,article,previous:from,next:to} of results) {
      const response = await callAssemblyV2(bindings, "/api/ritm/production-extensions", {
        method:"POST", body:JSON.stringify({layoutEdit:{id,article,from,to}}), fetcher, timeout:3000,
      });
      if (!response.ok) return;
      const receipt = await response.json();
      if (receipt?.ok !== true || !Number.isSafeInteger(receipt.updated)) return;
      await db.prepare("DELETE FROM ritm_layout_catalog_moves WHERE id=?").bind(id).run();
    }
  } catch {
    // A scheduled catalog tick will resend the same command in order.
  }
}
