import type { SqlStore, Statement } from "./database";
import type { ManagedProduct } from "../shared/catalog-editor";
import { catalogBaseSku } from "../shared/catalog-family";
import { hasLabelPackaging, sameLabelIdentity, type LabelProduct } from "../shared/product-label-fields";
import { catalogSavePlan } from "./catalog-editor";
import { requireCatalog as check, selectableCatalog } from "./catalog-store";
import type { PrintingCatalogChange } from "./printing-catalog-sync";

// The collector can fill an empty physical packaging field only for the
// exact WB label being printed. No general catalog-edit permission is granted.
export async function labelPackagingOptions(store: SqlStore) {
  const rows = await store.all<{value:string}>(`select trim(json_extract(data,'$.packaging')) value
    from ${selectableCatalog} where import_id=(select active_catalog_id from av2_meta where id=1)
    and value<>'' and value not like '#%' and length(value)<=150 group by value order by count(*) desc,value limit 200`);
  return rows.map(r=>r.value).filter(hasLabelPackaging);
}

export async function confirmLabelPackagingPlan(store: SqlStore, payload: Record<string,unknown>, actor:string, now:string) {
  const positionId = typeof payload.positionId === "string" ? payload.positionId : "";
  const receiptId = typeof payload.receiptId === "string" ? payload.receiptId : "";
  check(Number(!!positionId)+Number(!!receiptId)===1 && (positionId||receiptId).length<=300,"Выберите товар поставки или склада.");
  const [target] = await store.all<{sku:string;market:string;store:string;barcode:string}>(positionId
    ? `select p.sku,s.market,s.store,p.barcode from av2_positions p join av2_supplies s on s.id=p.supply_id
       where p.id=? and p.source_active=1 and s.source_active=1 and s.is_demo=0`
    : `select r.sku,coalesce(r.market,c.market) market,coalesce(r.store,c.store) store,'' barcode
       from av2_warehouse_receipts r join av2_warehouse_cartons c on c.id=r.carton_id where r.id=? and r.voided_at is null`,
    [positionId||receiptId]);
  check(target?.market==="WB" && /^[1-9]\d*$/.test(target.store),"Товар WB и магазин должны быть подтверждены.");
  const base=catalogBaseSku(target.sku,"WB");
  const [meta]=await store.all<{activeCatalogId:string}>("select active_catalog_id from av2_meta where id=1");
  check(meta?.activeCatalogId && base,"Справочник не подключён.");
  const keys=[JSON.stringify(["WB",target.store,base]),... [base,base+"(OZ)",base+" (OZ)"].map(sku=>JSON.stringify(["OZON",target.store,sku]))];
  const cards=(await store.all<{data:string}>(`select data from ${selectableCatalog} where import_id=? and entry_id in(select value from json_each(?))`,
    [meta.activeCatalogId,JSON.stringify(keys)])).map(row=>JSON.parse(row.data) as ManagedProduct);
  const own=cards.filter(c=>c.market==="WB"), linked=cards.filter(c=>c.market==="OZON");
  const expected=payload.product as LabelProduct|undefined;
  check(own.length===1 && linked.length<=1 && expected && sameLabelIdentity(expected,own[0]) &&
    (!target.barcode||target.barcode===own[0].barcode),"Карточка или штрихкод изменились. Откройте этикетку заново.");
  const packaging=typeof payload.packaging==="string"?payload.packaging.trim():"";
  check(hasLabelPackaging(packaging)&&(await labelPackagingOptions(store)).includes(packaging),"Выберите существующий вид упаковки.");
  check(cards.every(c=>!hasLabelPackaging(c.packaging)||c.packaging.trim()===packaging),
    "У связанной карточки уже указан другой вид упаковки. Обратитесь к менеджеру.");
  const statements:Statement[]=[];
  const printingCatalogChanges:PrintingCatalogChange[]=[];
  let updatedCards=0;
  for(const card of cards.filter(c=>!hasLabelPackaging(c.packaging))){
    const plan=await catalogSavePlan(store,{importId:meta.activeCatalogId,id:card.id,revision:card.editRevision??0,
      product:{...card,packaging}},actor,now,{familyFields:new Set(["packaging"]),auditReason:"Упаковка подтверждена при печати этикетки"});
    statements.push(...plan.statements);updatedCards++;
    if(plan.printingCatalogChange)printingCatalogChanges.push(plan.printingCatalogChange);
  }
  return {statements,result:{updatedCards,packaging},printingCatalogChanges};
}
