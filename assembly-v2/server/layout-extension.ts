import { catalogKey, digest } from "../shared/catalog";
import type { ManagedProduct } from "../shared/catalog-editor";
import { catalogBaseSku } from "../shared/catalog-family";
import { catalogEditAudit, saveCard } from "./catalog-editor";
import { effectiveCatalogData, selectableCatalog } from "./catalog-store";
import type { SqlStore, Statement } from "./database";
import { json } from "./api";

const actor = "РИТМ · Макеты";
const action = "layout.extension";
const code = /^[A-Z0-9._ -]{1,32}$/;

// Only the authenticated layout service can submit a move. Keep the exact old
// code as a precondition: one SKU can have several unrelated print routes.
export async function applyLayoutExtension(store: SqlStore, body: unknown) {
  const { id, article, from, to } = (body ?? {}) as Record<string, unknown>;
  if (typeof id !== "string" || !id.trim() || id.length > 240 ||
      typeof article !== "string" || !article || article.length > 240 || catalogKey(article) !== article ||
      typeof from !== "string" || (from && !code.test(from)) ||
      typeof to !== "string" || !code.test(to) || !to.trim() || to.includes("..") || from === to)
    return json({error:"Некорректная смена расширения."},400);
  const key = "layout:" + await digest(id);
  const payload = JSON.stringify({article,from,to});
  for (let attempt=0; attempt<4; attempt++) {
    const [receipt] = await store.all<{payload:string;result:string}>("select payload,result from av2_commands where key=?",[key]);
    if (receipt) return receipt.payload === payload ? json(JSON.parse(receipt.result)) : json({error:"Конфликт операции."},409);
    const [meta] = await store.all<{revision:number}>("select revision from av2_meta where id=1");
    if (!meta) return json({error:"Справочник недоступен."},503);
    const rows = await store.all<{raw:string;effective:string}>(
      "select e.data raw,"+effectiveCatalogData()+" effective from "+selectableCatalog+" e "+
      "where e.import_id=(select active_catalog_id from av2_meta where id=1) and e.entry_id in "+
      "(select entry_id from av2_search where base_sku=? and (import_id is null or import_id=(select active_catalog_id from av2_meta where id=1)))",
      [article]);
    const now = new Date().toISOString();
    const writes: Statement[] = [];
    let matched=0, updated=0;
    for (const row of rows) {
      const before: ManagedProduct = JSON.parse(row.raw);
      if (catalogBaseSku(before.sku,before.market)!==article || before.retiredIdentity) continue;
      matched++;
      if (catalogKey(JSON.parse(row.effective).printExtension ?? "")!==from) continue;
      const after = {...before,printExtension:to,editRevision:(before.editRevision??0)+1,updatedAt:now};
      writes.push(saveCard(after,actor,now),catalogEditAudit(before,after,actor,now,"Макеты · "+from+" → "+to));
      updated++;
    }
    const result={ok:true,matched,updated};
    try {
      await store.batch([
        {sql:"insert into av2_commands(key,action,payload,result,expected_revision,actor,created_at) values(?,?,?,?,?,?,?)",
          args:[key,action,payload,JSON.stringify(result),meta.revision,actor,now]},
        ...writes,
        ...(updated ? [{sql:"update av2_meta set revision=revision+1 where id=1",args:[]}] : []),
      ]);
      return json(result);
    } catch (e) {
      if (!/ASSEMBLY_REVISION_CONFLICT|UNIQUE constraint failed: av2_commands.key/.test(String(e))) throw e;
    }
  }
  return json({error:"Справочник занят."},503);
}
