import type {
  CatalogEntry,
  CatalogManifest,
  CatalogPhoto,
  CatalogPage,
  CatalogDetail,
  CatalogListItem,
} from "../shared/catalog";
import { catalogKey, missingPrintExtension } from "../shared/catalog";
import { catalogArticleForMarket, catalogFamilyKey, type CatalogFamilyCard, type CatalogFamilyMatches } from "../shared/catalog-editor";
import {
  catalogBaseSku, catalogFamilyConflicts, catalogGroupedItem, catalogNewPeriodMs, catalogSharedFields,
  type CatalogFamilyDetail, type CatalogGroupedPage,
} from "../shared/catalog-family";
import { returnCard, type ReturnBatchSearch, type ReturnSearchCard, type ReturnSearchPage } from "../shared/returns";
import type { Scope, SupplyImport } from "../shared/model";
import type { SqlStore, Statement } from "./database";
import { positionNeedsStoreReviewSql } from "./position-search";

// Keep moved cards available to historical positions while excluding them from
// catalog selection. Their managed row also masks the old key in later imports.
export const selectableCatalog = "(select * from av2_resolved_catalog_entries where json_extract(data,'$.retiredIdentity') is null)";
export function catalogBarcodeMatches(store: SqlStore, importId: string, market: string, shop: string, barcode: string) {
  return store.all<{ entryId: string }>(`select entry_id from ${selectableCatalog}
    where import_id=? and market=? and store=? and json_extract(data,'$.barcode')=? limit 2`,
    [importId, market, shop, barcode]);
}
const q = (sql: string, ...args: (string | number | null)[]): Statement => ({
  sql,
  args,
});
export function requireCatalog(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(message);
}
export async function importManifest(
  store: SqlStore,
  id: string,
): Promise<{ manifest: CatalogManifest; state: string }> {
  const row = (
    await store.all<{ manifest: string; state: string }>(
      "select manifest,state from av2_catalog_imports where id=?",
      [id],
    )
  )[0];
  requireCatalog(row, "Импорт справочника не найден.");
  return { manifest: JSON.parse(row.manifest), state: row.state };
}

export function catalogEntryWithStore(entry: CatalogEntry, shop: string): CatalogEntry {
  return {
    ...entry,
    id: JSON.stringify([entry.market, shop, catalogKey(entry.sku)]),
    store: shop,
    issues: entry.issues.filter(issue => issue !== 'Ошибка Excel: store' && issue !== 'Не заполнено поле: store'),
  };
}

export function catalogSourceStoreUpdates(importId: string, previousId: string, entry: CatalogEntry): Statement[] {
  return [
    q('update av2_catalog_entries set entry_id=?,store=?,data=?,review=? where import_id=? and entry_id=?',
      entry.id, entry.store, JSON.stringify(entry), entry.issues.length ? 1 : 0, importId, previousId),
    q('update av2_catalog_aliases set entry_id=?,store=? where import_id=? and entry_id=?',
      entry.id, entry.store, importId, previousId),
    q('update av2_positions set catalog_entry_id=? where catalog_import_id=? and catalog_entry_id=?',
      entry.id, importId, previousId),
  ];
}

export async function catalogActivationPlan(
  store: SqlStore,
  id: string,
): Promise<Statement[]> {
  const { manifest } = await importManifest(store, id);
  const [counts] = await store.all<{
    entries: number;
    photos: number;
    chunks: number;
    files: number;
    rows: number;
    missing: number;
  }>(
    `select
    (select count(*) from av2_catalog_entries where import_id=?) entries,
    (select count(*) from av2_catalog_photos where import_id=?) photos,
    (select count(*) from av2_catalog_chunks where import_id=?) chunks,
    (select count(*) from av2_catalog_files where import_id=?) files,
    (select coalesce(sum(json_array_length(data,'$.rows')),0) from av2_catalog_entries where import_id=?) rows,
    (select count(*) from av2_catalog_entries e where import_id=? and json_extract(e.data,'$.photoId') is not null and not exists(select 1 from av2_catalog_photos p where p.import_id=e.import_id and p.photo_id=json_extract(e.data,'$.photoId'))) missing`,
    [id, id, id, id, id, id],
  );
  requireCatalog(
    counts.entries === manifest.entries &&
      counts.photos === manifest.photos &&
      counts.chunks === manifest.chunks.length &&
      counts.rows === manifest.sourceRows &&
      counts.files === 2 &&
      counts.missing === 0,
    "Импорт ещё не завершён: проверьте пакеты, исходные файлы и ссылки фотографий.",
  );

  // Reapply explicitly saved assignments when a later Excel still omits the store.
  // A real row at the target key or conflicting links require manual review.
  const assignments = await store.all<{ data: string; shop: string }>(`
    with confirmed as (
      select json_extract(r.before,'$.entry.id') source_id, min(p.entry_id) target_id
      from av2_quality_repairs r join av2_catalog_products p on p.entry_id=json_extract(r.after,'$.id')
      where r.kind='catalog.assignStore'
      group by source_id having count(distinct p.entry_id)=1
    )
    select e.data, p.store shop
    from confirmed c join av2_catalog_entries e on e.import_id=? and e.entry_id=c.source_id and e.store=''
    join av2_catalog_products p on p.entry_id=c.target_id
    where not exists(select 1 from av2_imported_catalog_entries t where t.import_id=e.import_id and t.entry_id=p.entry_id)
      and not exists(select 1 from av2_positions pos join av2_supplies s on s.id=pos.supply_id
        where pos.catalog_import_id=e.import_id and pos.catalog_entry_id=e.entry_id and (s.market<>e.market or s.store<>p.store))
      and not exists(select 1 from av2_resolved_catalog_aliases a
        where a.import_id=e.import_id and a.market=p.market and a.store=p.store and a.entry_id<>p.entry_id
          and a.alias in(select value from json_each(e.data,'$.aliases')))`, [id]);
  return [
    ...assignments.flatMap(({ data, shop }) => {
      const entry = JSON.parse(data) as CatalogEntry;
      return catalogSourceStoreUpdates(id, entry.id, catalogEntryWithStore(entry, shop));
    }),
    q("update av2_catalog_imports set state='active' where id=?", id),
    q(
      "insert into av2_meta(id,revision,active_catalog_id) values(1,0,?) on conflict(id) do update set active_catalog_id=excluded.active_catalog_id",
      id,
    ),
  ];
}
// Scope aliases before joining entries. Joining both UNION views can materialize
// the entire catalog repeatedly during each source shipment import in D1.
function catalogAliasRows(
  matches: (scope: string, alias: string) => string,
  effective = false,
): string {
  const data = (entry: string) => effective ? effectiveCatalogData(entry) : `${entry}.data`;
  return `
    select a.alias sku,a.alias,a.import_id,e.entry_id,a.store,${data("e")} data,a.is_primary
    from av2_catalog_aliases a join av2_catalog_entries e on e.import_id=a.import_id and e.entry_id=a.entry_id
    where a.import_id=(select active_catalog_id from av2_meta where id=1)
      and ${matches("a", "a.alias")}
      and not exists(select 1 from av2_catalog_products p where p.entry_id=a.entry_id)
    union all
    select j.value sku,j.value alias,r.import_id,r.entry_id,r.store,${data("r")} data,(j.value=r.sku) is_primary
    from av2_catalog_references r join json_each(r.data,'$.aliases') j
    where r.import_id=(select active_catalog_id from av2_meta where id=1)
      and ${matches("r", "j.value")}
      and not exists(select 1 from av2_catalog_products p where p.entry_id=r.entry_id)
      and not exists(select 1 from av2_catalog_aliases a where a.import_id=r.import_id and a.market=r.market
        and a.alias in(select value from json_each(r.data,'$.aliases')))
    union all
    select j.value sku,j.value alias,m.active_catalog_id import_id,c.entry_id,c.store,${data("c")} data,(j.value=c.sku) is_primary
    from av2_catalog_products c join av2_meta m on m.id=1 join json_each(c.data,'$.aliases') j
    where ${matches("c", "j.value")}`;
}

export async function findCatalogAliases(
  store: SqlStore, market: string, skus: string[], shop: string | null = null,
): Promise<{ sku: string; alias: string; importId: string; data: string; isPrimary: number }[]> {
  const params = [market, shop, shop, JSON.stringify(skus)];
  return store.all(catalogAliasRows((scope, alias) =>
    `${scope}.market=? and (? is null or ${scope}.store=?) and ${alias} in(select value from json_each(?))`,
  ), [...params, ...params, ...params]);
}

export async function readCatalogSizeEdits(store: SqlStore, entries: CatalogEntry[]): Promise<Map<string, string>> {
  if (!entries.length) return new Map();
  const cards = new Map(entries.map(({ id, market, store, sku, size, sheetsPerUnit }) =>
    [id, { id, market, store, sku, size, sheetsPerUnit }]));
  const latest = await store.all<{ id: string; createdAt: string }>(`
    with cards as (
      select json_extract(value,'$.id') id, json_extract(value,'$.market') market,
        json_extract(value,'$.store') store, json_extract(value,'$.sku') sku,
        json_extract(value,'$.size') size, json_extract(value,'$.sheetsPerUnit') sheets
      from json_each(?)
    ), edits as (
      select card.id, card.size, card.sheets, audit.created_at,
        json_extract(audit."after",'$.size') after_size,
        json_extract(audit."after",'$.sheetsPerUnit') after_sheets,
        json_extract(audit."before",'$.id') = card.id
          and json_extract(audit."before",'$.market') = card.market
          and json_extract(audit."before",'$.store') = card.store
          and json_extract(audit."before",'$.sku') = card.sku as same_identity,
        row_number() over (partition by card.id order by json_extract(audit."after",'$.editRevision') desc) as newest
      from cards card join av2_quality_repairs audit
        on audit.kind='catalog.edit' and audit.entity_id>=card.id||':' and audit.entity_id<card.id||';'
      where json_extract(audit."after",'$.id')=card.id and json_extract(audit."after",'$.market')=card.market
        and json_extract(audit."after",'$.store')=card.store and json_extract(audit."after",'$.sku')=card.sku
        and json_type(audit."after",'$.editRevision')='integer'
        and audit.entity_id=card.id||':'||json_extract(audit."after",'$.editRevision')
        and (json_extract(audit."before",'$.size') is not json_extract(audit."after",'$.size')
          or json_extract(audit."before",'$.sheetsPerUnit') is not json_extract(audit."after",'$.sheetsPerUnit')
          or json_extract(audit."before",'$.id') is not card.id)
    )
    select id, created_at from edits where newest=1 and same_identity and after_size is size and after_sheets is sheets`,
    [JSON.stringify([...cards.values()])]);
  return new Map(latest.filter(({ createdAt }) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt) && Number.isFinite(Date.parse(createdAt)),
  ).map(({ id, createdAt }) => [id, createdAt]));
}

// An unlinked position can use an unambiguous card for norms and display.
// Keep its shop, barcode, carton capacity, and historical catalog binding intact.
export function positionWorkCatalogSql(history = false, includeStoreReview = false): string {
  const candidates = catalogAliasRows((scope, alias) => {
    // Supply the store prefix of the imported-alias index even for unconfirmed shops.
    // This uncorrelated list is built once per read, not once per missing position.
    const indexedStores = scope === "a" ? `and a.store in (
      select distinct store from av2_catalog_aliases
      where import_id=(select active_catalog_id from av2_meta where id=1)
    )` : "";
    return `${scope}.market=s.market and (s.store='Не подтверждён' or ${scope}.store=s.store)
      and ${alias}=upper(trim(p.sku)) ${indexedStores}`;
  }, true);
  const active = history ? "" : includeStoreReview
    ? `s.source_active=1 and (p.source_active=1 or (${positionNeedsStoreReviewSql})) and `
    : "p.source_active=1 and s.source_active=1 and ";
  const card = includeStoreReview ? "json_set(min(data),'$.lookupImportId',min(import_id))" : "min(data)";
  return `coalesce(pc.value,case when ${active}s.is_demo=0
    and p.catalog_import_id is null and p.catalog_entry_id is null then
    (select ${card} from (${candidates})
     where import_id is not null and json_extract(data,'$.retiredIdentity') is null
       and (p.barcode='' or json_extract(data,'$.barcode')=p.barcode)
     having count(distinct entry_id)=1
       and min(store) glob '[1-9]*' and min(store) not glob '*[^0-9]*')
  end)`;
}

export function catalogForPositionScope<T extends CatalogEntry & { retiredIdentity?: true }>(
  card: T | null, scope: Pick<Scope, "market" | "store">, positionBarcode: string,
): T | null {
  return card && !card.retiredIdentity && card.market === scope.market && card.store === scope.store &&
    /^[1-9]\d*$/.test(card.store) && (!positionBarcode || card.barcode === positionBarcode) ? card : null;
}

export function catalogCartonCapacity(card: Pick<CatalogEntry, "unitsPerBox" | "boxType"> | null): number | null {
  const units = card?.unitsPerBox;
  return card?.boxType?.trim() && units && Number.isSafeInteger(units) && units > 0 ? units : null;
}

// A common WB/Ozon product may have a confirmed box norm on just one member.
// Probe the exact primary identities in the active import only, never aliases
// or similar articles. Keep the recipient's identity, barcode and other data.
// Existing position norms and historical allocations remain authoritative.
export function positionPlacementCatalogSql(): string {
  const own = positionWorkCatalogSql(false, true);
  return `(with own as materialized (select ${own} data)
    select case when p.units_per_box is null and p.source_active=1 and s.source_active=1 and s.is_demo=0
      and json_extract(own.data,'$.unitsPerBox') is null
      and json_extract(own.data,'$.market')=s.market and json_extract(own.data,'$.store')=s.store
      and s.store glob '[1-9]*' and s.store not glob '*[^0-9]*'
    then coalesce((
      with member as (select json_extract(own.data,'$.sku') sku,json_extract(own.data,'$.market') market),
      base as materialized (select ${familyBaseSql("member")} sku from member),
      keys as materialized (select json_array('WB',s.store,sku) id from base
        union all select json_array('OZON',s.store,sku) from base
        union all select json_array('OZON',s.store,sku||'(OZ)') from base
        union all select json_array('OZON',s.store,sku||' (OZ)') from base),
      pair as materialized (select e.entry_id,e.market,e.data from (
        select c.entry_id,c.market,c.store,c.sku,c.data from keys k cross join av2_catalog_products c
        where c.entry_id=k.id and exists(select 1 from av2_meta m join av2_catalog_imports i on i.id=m.active_catalog_id where m.id=1)
        union all
        select c.entry_id,c.market,c.store,c.sku,c.data from keys k cross join av2_catalog_entries c
        where c.import_id=(select active_catalog_id from av2_meta where id=1) and c.entry_id=k.id
          and not exists(select 1 from av2_catalog_products p where p.entry_id=c.entry_id)
        union all
        select r.entry_id,r.market,r.store,r.sku,r.data from keys k cross join av2_catalog_references r
        where r.import_id=(select active_catalog_id from av2_meta where id=1) and r.entry_id=k.id
          and not exists(select 1 from av2_catalog_products p where p.entry_id=r.entry_id)
          and not exists(select 1 from av2_catalog_aliases a where a.import_id=r.import_id and a.market=r.market
            and a.alias in(select value from json_each(r.data,'$.aliases')))
      ) e where e.store=s.store and json_extract(e.data,'$.retiredIdentity') is null
          and ${familyBaseSql("e")}=(select sku from base))
      select json_set(own.data,'$.boxType',json_extract(donor.data,'$.boxType'),
        '$.unitsPerBox',json_extract(donor.data,'$.unitsPerBox'),
        '$.capacitySource',json_extract(donor.data,'$.capacitySource'))
      from pair donor
      where donor.market<>s.market
        and (select count(*) from pair)=2
        and exists(select 1 from pair recipient where recipient.market=s.market
          and recipient.entry_id=json_extract(own.data,'$.id')
          and json_extract(recipient.data,'$.unitsPerBox') is null
          and json_extract(recipient.data,'$.barcode')=json_extract(own.data,'$.barcode'))
        and json_extract(donor.data,'$.capacitySource') in ('user','consistent')
        and json_type(donor.data,'$.unitsPerBox')='integer' and json_extract(donor.data,'$.unitsPerBox')>0
        and nullif(trim(json_extract(donor.data,'$.boxType')),'') is not null
        and (nullif(trim(json_extract(own.data,'$.boxType')),'') is null
          or upper(trim(json_extract(own.data,'$.boxType')))=upper(trim(json_extract(donor.data,'$.boxType'))))
        and (nullif(trim(json_extract(own.data,'$.packaging')),'') is null
          or nullif(trim(json_extract(donor.data,'$.packaging')),'') is null
          or upper(trim(json_extract(own.data,'$.packaging')))=upper(trim(json_extract(donor.data,'$.packaging'))))
        and not exists(select 1 from json_each(own.data,'$.rows') r
          where nullif(trim(json_extract(r.value,'$.raw.unitsPerBoxNumber')),'') is not null
            or nullif(trim(json_extract(r.value,'$.raw.unitsPerBoxText')),'') is not null
            or (nullif(trim(json_extract(r.value,'$.raw.boxType')),'') is not null
              and upper(trim(json_extract(r.value,'$.raw.boxType')))<>upper(trim(json_extract(donor.data,'$.boxType')))))
      ),own.data) else own.data end from own)`;
}
export async function resolveCatalogPositions(
  store: SqlStore,
  data: SupplyImport,
): Promise<Map<string, { importId: string; entry: CatalogEntry }>> {
  const found = await findCatalogAliases(store,data.market,data.positions.map(p=>catalogKey(p.sku)),data.store);
  const grouped = new Map<string, typeof found>();
  for (const r of found) grouped.set(r.sku, [...(grouped.get(r.sku) ?? []), r]);
  const out = new Map<string, { importId: string; entry: CatalogEntry }>();
  for (const [sku, rows] of grouped) {
    const primary = rows.filter((r) => r.isPrimary);
    const candidates = primary.length ? primary : rows;
    const distinct = [
      ...new Map(
        candidates.map((r) => {
          const e = JSON.parse(r.data) as CatalogEntry;
          return [e.id, { importId: r.importId, entry: e }];
        }),
      ).values(),
    ];
    if (distinct.length === 1) out.set(sku, distinct[0]);
  }
  return out;
}
function effectiveCatalogPrintExtension(alias: string): string {
  const legacy = `(select case when count(distinct x.extension)=1 then min(x.extension) end
    from av2_print_extensions x where x.sku in(select value from json_each(${alias}.data,'$.aliases')))`;
  return `coalesce(json_extract(${alias}.data,'$.printExtension'),${legacy},'')`;
}

export const catalogMachineExtensionsSql = `select distinct e.machine,trim(${effectiveCatalogPrintExtension("e")}) print_extension
  from ${selectableCatalog} e where e.import_id=(select active_catalog_id from av2_meta where id=1) order by e.machine`;

export function effectiveCatalogData(alias="e"):string {
  if(!/^[a-z]+$/.test(alias))throw new Error("Недопустимая таблица справочника.");
  const correction=`(select o.kind from av2_catalog_kind_overrides o where o.market=${alias}.market and o.store=${alias}.store and o.sku=${alias}.sku)`;
  const photo=`coalesce((select o.url from av2_photo_overrides o where o.sku=upper(${alias}.sku)),(select case when count(distinct o.url)=1 then min(o.url) end from av2_photo_overrides o where o.sku in(select upper(value) from json_each(${alias}.data,'$.aliases'))))`;
  return `json_set(${alias}.data,'$.photoUrl',coalesce(json_extract(${alias}.data,'$.photoUrl'),${photo}),'$.kind',coalesce(nullif(trim(json_extract(${alias}.data,'$.kind')),''),${correction},''),'$.kindCorrection',case when nullif(trim(json_extract(${alias}.data,'$.kind')),'') is null then coalesce((select o.reason from av2_catalog_kind_overrides o where o.market=${alias}.market and o.store=${alias}.store and o.sku=${alias}.sku),'') else '' end,'$.printExtension',${effectiveCatalogPrintExtension(alias)})`;
}

export async function productionCatalogFamily(
  store: SqlStore,
  sku: string,
  market: string,
  shop: string,
  search: string,
  exclude: string,
): Promise<CatalogFamilyMatches> {
  const base = catalogArticleForMarket(sku, "WB");
  if (!base) return { cards: [], hasMore: false };
  const family = catalogFamilyKey(base);
  const variants = [base, base + "(OZ)", base + " (OZ)", base + "(WB)", base + " (WB)"];
  const cards = await store.all<CatalogFamilyCard>(
    `with variants as (select value sku from json_each(?)), candidates as materialized (
      select e.entry_id id,e.sku,e.market,e.store,
        coalesce(json_extract(e.data,'$.name'),'') name,
        e.sku in (select sku from variants) same_sku,${effectiveCatalogData()} data
      from ${selectableCatalog} e
      where e.import_id=(select active_catalog_id from av2_meta where id=1) and e.entry_id<>?
        and (e.sku in (select sku from variants) or (e.sku>=? and e.sku<?))
        and instr(e.search,?)>0
    )
    select id,sku,market,store,name from candidates c
    where exists (
      select 1 from json_each(c.data) f
      where (f.key in ('kind','machine','printExtension','catalogDepartment','packaging','size','printFolder','boxType')
        and f.type='text' and ltrim(f.value,char(9)||char(10)||char(13)||char(160)||' ') not like '#%'
        and trim(f.value,char(9)||char(10)||char(13)||char(160)||' ')<>'')
      or (f.key in ('sheetsPerUnit','rollMultiplicity','xeroxMultiplicity') and f.type in ('text','integer','real')
        and trim(f.value) not glob '*[^0-9.,]*'
        and length(trim(f.value))-length(replace(replace(trim(f.value),'.',''),',',''))<=1
        and cast(replace(trim(f.value),',','.') as real)>0)
      or (f.key='unitsPerBox' and f.type='integer' and f.value>0)
    )
    order by same_sku desc,(market=?) desc,(store=?) desc,sku,market,store,id limit 31`,
    [JSON.stringify(variants), exclude, family ? family + "." : "", family ? family + "/" : "", search, market, shop],
  );
  return { cards: cards.slice(0, 30), hasMore: cards.length > 30 };
}
// A LEFT JOIN to the compound resolved view makes SQLite materialize the whole
// imported catalog. Probe the exact position key instead, keeping a nullable row.
export function positionCatalogJoin(position="p", result="pc", live=false):string {
  if(!/^[a-z]+$/.test(position)||!/^[a-z]+$/.test(result))throw new Error("Недопустимая таблица справочника.");
  const savedImport = `${position}.catalog_import_id`;
  const catalogImport = live ? `coalesce((select fresh.import_id
    from av2_catalog_entries fresh
    where fresh.import_id=(select active_catalog_id from av2_meta where id=1)
      and fresh.entry_id=${position}.catalog_entry_id and fresh.market=s.market and fresh.store=s.store
      and ${position}.source_active=1 and s.source_active=1),${savedImport})` : savedImport;
  const data = live ? `json_set(${effectiveCatalogData()},'$.lookupImportId',e.import_id)` : effectiveCatalogData();
  return `left join json_each((select json_array(json(${data})) from (
    select market,store,sku,data,${savedImport} import_id from av2_catalog_products where entry_id=${position}.catalog_entry_id
      and exists(select 1 from av2_catalog_imports where id=${position}.catalog_import_id)
    union all
    select market,store,sku,data,import_id from av2_catalog_entries where import_id=${catalogImport} and entry_id=${position}.catalog_entry_id
      and not exists(select 1 from av2_catalog_products where entry_id=${position}.catalog_entry_id)
    union all
    select r.market,r.store,r.sku,r.data,r.import_id from av2_catalog_references r where r.import_id=${position}.catalog_import_id and r.entry_id=${position}.catalog_entry_id
      and not exists(select 1 from av2_catalog_products where entry_id=${position}.catalog_entry_id)
      and not exists(select 1 from av2_catalog_aliases a where a.import_id=r.import_id and a.market=r.market and a.alias in(select value from json_each(r.data,'$.aliases')))
  ) e limit 1)) ${result}`;
}

// Both inputs are catalog keys: aliases and the SKU embedded in entry_id are
// already trimmed and uppercased at import/save time. Strip only this market's suffix.
function labelArticleSql(key: string, market: string): string {
  return `case when substr(${key},-4)=case ${market} when 'OZON' then '(OZ)' else '(WB)' end
    then rtrim(substr(${key},1,length(${key})-4)) else ${key} end`;
}

const managedLabelIndex = `with managed_label_keys as (
  select market,store,article,count(distinct label_sha) files,max(available) available
  from (
    select p.market,p.store,${labelArticleSql('a.value', 'p.market')} article,
      json_extract(p.data,'$.labelSha') label_sha,f.sha256 is not null available
    from av2_catalog_products p join json_each(p.data,'$.aliases') a
    left join av2_catalog_media f on f.sha256=json_extract(p.data,'$.labelSha')
    where json_extract(p.data,'$.labelSha') is not null and coalesce(json_extract(p.data,'$.labelNeedsRefresh'),0)<>1
  )
  group by market,store,article
)`;
const catalogLabelKey = labelArticleSql("json_extract(e.entry_id,'$[2]')", "e.market");
const catalogWithLabels = `${selectableCatalog} e
  left join managed_label_keys k on k.market=e.market and k.store=e.store and k.article=${catalogLabelKey}`;
const missingLabel = `case
  when json_extract(e.data,'$.labelNeedsRefresh')=1 then 1
  when json_extract(e.data,'$.labelSha') is not null then not exists(
    select 1 from av2_catalog_media f where f.sha256=json_extract(e.data,'$.labelSha')
  )
  when k.files is not null then k.files<>1 or k.available=0
  else not exists (
    select 1 from av2_label_entries l join av2_label_files f on f.sha256=l.sha256
    where l.import_id=(select id from av2_label_imports where state='active')
      and l.market=e.market and l.sku=${catalogLabelKey} and l.status='found'
  )
end`;

export function catalogLabelTargets(store: SqlStore, importId: string, entryIds: string[]) {
  return store.all<{entryId: string; data: string; search: string; review: number; needsLabel: number}>(
    `${managedLabelIndex}
    select e.entry_id,e.data,e.search,e.review,${missingLabel} needs_label
    from ${catalogWithLabels}
    where e.import_id=? and e.entry_id in (select value from json_each(?))`,
    [importId, JSON.stringify(entryIds)],
  );
}

export async function catalogList(
  store: SqlStore,
  url: URL,
): Promise<CatalogPage> {
  const where = [
    "e.import_id=(select active_catalog_id from av2_meta where id=1)",
  ];
  const args: (string | number | null)[] = [];
  for (const key of ["market", "store", "machine"]) {
    const v = url.searchParams.get(key);
    if (v) {
      where.push(`e.${key}=?`);
      args.push(v.slice(0, 300));
    }
  }
  const extensionField = `trim(${effectiveCatalogPrintExtension("e")})`;
  const extension = url.searchParams.get("printExtension")?.trim();
  if (extension) {
    where.push(`${extensionField}=?`);
    args.push(extension === missingPrintExtension ? "" : extension.slice(0, 300));
  }
  const search = catalogKey(url.searchParams.get("q") ?? "").slice(0, 150);
  if (search) {
    where.push("instr(e.search,?)>0");
    args.push(search);
  }
  if (url.searchParams.get("review") === "1") where.push("e.review=1");
  const missingOnly = url.searchParams.get("missingLabel") === "1";
  const prefix = missingOnly ? managedLabelIndex : "";
  const from = missingOnly ? catalogWithLabels : `${selectableCatalog} e`;
  if (missingOnly) where.push(missingLabel);
  const requested =
    Math.max(0, Math.min(10000, Number(url.searchParams.get("page")) || 0)) | 0;
  const filter = where.join(" and ");
  const rows = await store.readBatch([
    q(
      "select i.id,i.manifest,i.created_at from av2_catalog_imports i join av2_meta m on m.active_catalog_id=i.id where m.id=1",
    ),
    q(
      `${prefix} select count(*) total from ${from} where ${filter}`,
      ...args,
    ),
    q(
      `${managedLabelIndex} select e.import_id,${missingLabel} needs_label,
        json_remove(${effectiveCatalogData()},'$.rows','$.aliases') data
        from ${catalogWithLabels} where ${filter} order by e.sku,e.market,e.store
        limit 30 offset min(?,max(0,((select count(*) from ${from} where ${filter})-1)/30)*30)`,
      ...args,
      requested * 30,
      ...args,
    ),
    q(catalogMachineExtensionsSql),
  ]);
  const total = Number(rows[1][0].total);
  const active = rows[0][0];
  return {
    total,
    page: Math.min(requested, Math.max(0, Math.ceil(total / 30) - 1)),
    items: rows[2].map((r) => ({
      ...JSON.parse(r.data as string),
      importId: r.importId,
      hasLabel: r.needsLabel === 0,
    })),
    active: active
      ? {
          id: active.id as string,
          createdAt: active.createdAt as string,
          manifest: JSON.parse(active.manifest as string),
        }
      : null,
    machines: [...new Set(rows[3].map((r) => r.machine as string).filter(Boolean))],
    printExtensions: [...new Set(rows[3].map((r) => r.printExtension as string).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "ru", { numeric: true })),
  };
}

// The primary SKU is canonical on new imports and saves; upper also handles
// older ASCII indices. A literal WB "(OZ)" suffix is never stripped as an alias.
const familyBaseSql = (alias: string) => {
  const sku = `upper(trim(${alias}.sku))`;
  const base = `rtrim(substr(${sku},1,length(${sku})-4))`;
  return `case when ${alias}.market='OZON' and substr(${sku},-4)='(OZ)' and length(${base})>0
    then ${base} else ${sku} end`;
};

function newProductWindow(asOf: Date) {
  return { now: asOf.toISOString(), since: new Date(asOf.getTime() - catalogNewPeriodMs).toISOString() };
}
function firstSeenMetadata(firstSeenAt: string | null, window: ReturnType<typeof newProductWindow>) {
  return { firstSeenAt, isNew: firstSeenAt !== null && firstSeenAt > window.since && firstSeenAt <= window.now };
}

export async function groupedCatalogList(store: SqlStore, url: URL, asOf?: Date): Promise<CatalogGroupedPage> {
  const base = familyBaseSql("e");
  const active = "e.import_id=(select active_catalog_id from av2_meta where id=1)";
  const newOnly = url.searchParams.get("newOnly") === "1";
  const where: string[] = [];
  const args: (string | number | null)[] = [];
  for (const key of ["market", "store", "machine"]) {
    const value = url.searchParams.get(key);
    if (value) {
      where.push(`e.${key}=?`);
      args.push(value.slice(0, 300));
    }
  }
  const extension = url.searchParams.get("printExtension")?.trim();
  if (extension) {
    where.push(`trim(${effectiveCatalogPrintExtension("e")})=?`);
    args.push(extension === missingPrintExtension ? "" : extension.slice(0, 300));
  }
  const search = catalogKey(url.searchParams.get("q") ?? "").slice(0, 150);
  if (search) {
    where.push(`(instr(e.search,?)>0 or json_extract(e.data,'$.wbExport.id')=?
      or json_extract(e.data,'$.barcode')=? or exists(select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value=?))`);
    args.push(search, search, search, search);
  }
  const missingOnly = url.searchParams.get("missingLabel") === "1";
  if (missingOnly) where.push(missingLabel);
  // Review applies to the whole family, including conflicts between two
  // otherwise valid cards. Compute effective values just once in review mode.
  const needsReview = url.searchParams.get("review") === "1";
  const reviewFields = [...catalogSharedFields.map(([field]) => field),
    "workNorms.cut", "workNorms.assembly", "workNorms.packing"];
  const reviewCte = needsReview ? `review_data as materialized (
      select ${base} base_sku,e.review,${effectiveCatalogData()} data
      from ${selectableCatalog} e where ${active}
    ), review_groups as (
      select base_sku from review_data group by base_sku
      having max(review)=1 or ${reviewFields.map(field =>
        `count(distinct nullif(trim(cast(json_extract(data,'$.${field}') as text)),''))>1`).join(" or ")}
    ),` : "";
  if (needsReview) where.push(`${base} in (select base_sku from review_groups)`);
  const from = missingOnly ? catalogWithLabels : `${selectableCatalog} e`;
  const requested = Math.max(0, Math.min(10000, Number(url.searchParams.get("page")) || 0)) | 0;
  const filtersIncluded = url.searchParams.get("catalogOptions") !== "0";
  // Evaluate the filters during the same catalog scan that resolves families.
  // Keep the materialized rows narrow, and retain all members of matching
  // families for the page, including cards that did not individually match.
  // Mirror the imported/managed precedence, including shadowed references.
  // Review, label and extension filters still use the full view.
  const compact = !needsReview && !missingOnly && !extension;
  const compactCte = compact ? `
    imported as materialized (
      select * from av2_search where src='e' and import_id=(select active_catalog_id from av2_meta where id=1)
      union all
      select r.* from av2_search r where r.src='r' and r.import_id=(select active_catalog_id from av2_meta where id=1)
        and not exists(select 1 from av2_catalog_aliases a where a.import_id=r.import_id and a.market=r.market
          and a.alias in (select value from json_each(r.aliases)))
    ), slim as (
      select b.entry_id,b.base_sku,b.market,b.store,coalesce(p.search,b.search) search,coalesce(p.machine,b.machine) machine,
        case when p.entry_id is null then b.barcode else p.barcode end barcode,
        case when p.entry_id is null then b.wb_id else p.wb_id end wb_id,
        case when p.entry_id is null then b.barcodes else p.barcodes end barcodes
      from imported b left join av2_search p on p.src='p' and p.source_id=b.entry_id where coalesce(p.retired,b.retired)=0
      union all
      select p.entry_id,p.base_sku,p.market,p.store,p.search,p.machine,p.barcode,p.wb_id,p.barcodes from av2_search p
      where p.src='p' and p.retired=0 and exists(select 1 from av2_catalog_imports where id=(select active_catalog_id from av2_meta where id=1))
        and not exists(select 1 from imported b where b.entry_id=p.entry_id)
    ),` : "";
  if (compact && search) where[where.length - 1] = `(instr(e.search,?)>0 or e.wb_id=? or e.barcode=?
    or exists(select 1 from json_each(e.barcodes) b where b.value=?))`;
  const indexBase = compact ? "e.base_sku" : base;
  const matches = where.length ? `case when ${where.join(" and ")} then 1 else 0 end` : "1";
  const rows = await store.readBatch([
    q("select i.id,i.manifest,i.created_at from av2_catalog_imports i join av2_meta m on m.active_catalog_id=i.id where m.id=1"),
    q(`${managedLabelIndex}, ${reviewCte} ${compactCte} clock as materialized (
        select coalesce(?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) new_as_of
      ), new_candidates as materialized (
        select base_sku, first_seen_at from av2_catalog_family_seen
        where first_seen_at>(select strftime('%Y-%m-%dT%H:%M:%fZ',new_as_of,?) from clock)
          and first_seen_at<=(select new_as_of from clock)
      ), family_index as materialized (
        select e.entry_id,${indexBase} base_sku,${matches} matches from ${compact ? "slim e" : from} where ${compact ? "1" : active}
        ${newOnly ? `and exists(select 1 from new_candidates) and ${indexBase} in (select base_sku from new_candidates)` : ""}
      ), new_families as materialized (
        select n.base_sku,n.first_seen_at from new_candidates n
        where n.base_sku in (select base_sku from family_index)
      ), matched as materialized (
        select distinct base_sku from family_index where matches=1
      ), page_keys as materialized (
        select base_sku from matched order by base_sku
        limit 30 offset min(?,max(0,((select count(*) from matched)-1)/30)*30)
      )
      select e.import_id,e.entry_id,${base} base_sku,${missingLabel} needs_label,
        json_remove(${effectiveCatalogData()},'$.rows','$.aliases') data,
        seen.first_seen_at,
        NULL total,NULL member_total,NULL new_total,NULL oldest_new,NULL new_as_of
      from ${catalogWithLabels}
      left join av2_catalog_family_seen seen on seen.base_sku=${base}
      where ${active} and exists(select 1 from page_keys)
        and e.entry_id in (select entry_id from family_index where base_sku in (select base_sku from page_keys))
      union all
      select NULL,NULL,NULL,NULL,NULL,NULL,
        (select count(*) from matched),
        (select count(*) from family_index where base_sku in (select base_sku from matched)),
        (select count(*) from new_families),
        (select min(first_seen_at) from new_families),
        (select new_as_of from clock)
      order by base_sku,entry_id`, asOf?.toISOString() ?? null, `-${catalogNewPeriodMs / 1000} seconds`, ...args, requested * 30),
    ...(filtersIncluded ? [q(catalogMachineExtensionsSql)] : []),
  ]);
  // Stats have their own row so counts and expiry are available even if the
  // selected filters found nothing. Use the same family index and read batch.
  const stats = rows[1].find(row => row.baseSku === null);
  const window = newProductWindow(new Date(stats?.newAsOf as string));
  const total = Number(stats?.total ?? 0);
  const memberTotal = Number(stats?.memberTotal ?? 0);
  const oldestNew = typeof stats?.oldestNew === 'string' ? stats.oldestNew : null;
  const groups = new Map<string, { members: CatalogListItem[]; firstSeenAt: string | null }>();
  for (const row of rows[1]) {
    if (row.baseSku === null) continue;
    const key = row.baseSku as string;
    if (!groups.has(key)) groups.set(key, { members: [], firstSeenAt: row.firstSeenAt as string | null });
    groups.get(key)!.members.push({ ...JSON.parse(row.data as string), importId: row.importId, hasLabel: row.needsLabel === 0 });
  }
  const current = rows[0][0];
  return {
    total, memberTotal, filtersIncluded,
    newTotal: Number(stats?.newTotal ?? 0), newAsOf: window.now,
    nextNewExpiry: oldestNew ? new Date(Date.parse(oldestNew) + catalogNewPeriodMs).toISOString() : null,
    page: Math.min(requested, Math.max(0, Math.ceil(total / 30) - 1)),
    items: [...groups].map(([key, group]) => {
      const item = catalogGroupedItem(key, group.members);
      return { ...item, family: { ...item.family, ...firstSeenMetadata(group.firstSeenAt, window) } };
    }),
    active: current ? {
      id: current.id as string,
      createdAt: current.createdAt as string,
      manifest: JSON.parse(current.manifest as string),
    } : null,
    machines: [...new Set((rows[2] ?? []).map(row => row.machine as string).filter(Boolean))],
    printExtensions: [...new Set((rows[2] ?? []).map(row => row.printExtension as string).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, "ru", { numeric: true })),
  };
}

export async function catalogFamilyDetails(store: SqlStore, baseSku: string, importId?: string, asOf?: Date): Promise<CatalogFamilyDetail> {
  const key = catalogBaseSku(baseSku);
  requireCatalog(key.length > 0 && key.length <= 300, "Проверьте артикул товара.");
  const [active] = await store.all<{ activeCatalogId: string | null }>("select active_catalog_id from av2_meta where id=1");
  requireCatalog(active?.activeCatalogId && (!importId || active.activeCatalogId === importId),
    "Версия справочника изменилась. Обновите страницу.");
  const current = active.activeCatalogId;
  const rows = await store.all<{ data: string; photo: string | null; firstSeenAt: string | null; newAsOf: string }>(
    `select ${effectiveCatalogData()} data,
      (select p.data from av2_catalog_photos p where p.import_id=e.import_id and p.photo_id=json_extract(e.data,'$.photoId')) photo,
      seen.first_seen_at,coalesce(?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) new_as_of
    from ${selectableCatalog} e left join av2_catalog_family_seen seen on seen.base_sku=${familyBaseSql("e")}
    where e.import_id=? and e.entry_id in (
      select entry_id from av2_search where base_sku=? and (import_id is null or import_id=?)
    ) and ${familyBaseSql("e")}=?
    order by (e.market<>'WB'),e.store,e.sku,e.entry_id`, [asOf?.toISOString() ?? null, current, key, current, key],
  );
  const members: CatalogDetail[] = rows.map(row => ({
    ...JSON.parse(row.data), importId: current, photo: row.photo ? JSON.parse(row.photo) : null,
  }));
  const window = newProductWindow(rows[0] ? new Date(rows[0].newAsOf) : asOf ?? new Date());
  return { importId: current, baseSku: key, members, conflicts: catalogFamilyConflicts(members), newAsOf: window.now,
    ...firstSeenMetadata(rows[0]?.firstSeenAt ?? null, window) };
}

type WbReturnReference = { entryId: string; barcodes: string[] };
// The office build can include a private lookup from the two existing WB exports.
declare const __AV2_WB_RETURN_REFERENCE__: Record<string, WbReturnReference>;

const wbReturnReference = typeof __AV2_WB_RETURN_REFERENCE__ === "undefined" ? undefined : __AV2_WB_RETURN_REFERENCE__;

// Returns search is not scoped to a single store: a new lookup identifier must
// not silently point to a second active product (including the legacy WB map).
export async function catalogReturnIdentifierConflicts(
  store: SqlStore, importId: string, entryId: string, identifiers: string[], reference = wbReturnReference,
): Promise<string[]> {
  const requested = [...new Set(identifiers.filter(Boolean))].map(code => ({ code, legacy: reference?.[code] }));
  if (!requested.length) return [];
  const rows = await store.all<{ code: string }>(
    `with codes as materialized (
      select value->>'code' code,value->>'legacy' legacy from json_each(?)
    ), requested_skus as materialized (
      select code,code sku from codes union all
      select code,code||'(OZ)' from codes union all select code,code||' (OZ)' from codes
    ), hits as materialized (
      select e.entry_id,e.market,e.sku,e.data from ${selectableCatalog} e
      where e.import_id=? and e.entry_id<>? and (
        e.sku collate nocase in (select sku from requested_skus)
        or json_extract(e.data,'$.barcode') in (select code from codes)
        or exists(select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value in (select code from codes))
        or e.market='WB' and (json_extract(e.data,'$.wbExport.id') in (select code from codes)
          or e.entry_id in (select legacy->>'entryId' from codes))
      )
    )
    select distinct q.code from hits e join codes q on (
      e.sku collate nocase=q.code
      or e.market='OZON' and e.sku collate nocase in (q.code||'(OZ)',q.code||' (OZ)')
      or json_extract(e.data,'$.barcode')=q.code
      or exists(select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value=q.code)
      or e.market='WB' and coalesce(json_extract(e.data,'$.wbExport.id')=q.code,
        e.entry_id=q.legacy->>'entryId' and exists(
          select 1 from json_each(q.legacy,'$.barcodes') b where b.value=json_extract(e.data,'$.barcode')))
    ) order by q.code`, [JSON.stringify(requested), importId, entryId],
  );
  return rows.map(({ code }) => code);
}

function catalogReturnCard(item: Parameters<typeof returnCard>[0]): ReturnSearchCard {
  return { ...returnCard(item), ...(item.market === "WB" && item.wbExport?.id ? { wbCode: item.wbExport.id } : {}) };
}

export async function searchReturnCatalogBatch(
  store: SqlStore, queries: string[], reference = wbReturnReference,
): Promise<ReturnBatchSearch> {
  const numeric = queries.flatMap((code, index) => /^\d{3,30}$/u.test(code)
    ? [{ code, index, legacy: reference?.[code] }] : []);
  const keys = queries.flatMap((query, index) => {
    const base = query.replace(/\(OZ\)$/u, "");
    const ozon = [base, base + "(OZ)", base + " (OZ)"].map((sku) => [index, "OZON", sku]);
    return base === query ? [...ozon, [index, "WB", base]] : ozon;
  });
  // Older imports keep the original ASCII SKU casing in the catalog index.
  const rows = await store.all<{ queryIndex: number; importId: string; data: string }>(
    `with requested as materialized (
      select value->>0 query_index,value->>1 market,value->>2 sku from json_each(?)
    ), matching as materialized (
      select e.import_id,e.entry_id,e.market,e.store,e.sku,
        json_remove(${effectiveCatalogData()},'$.rows','$.aliases') data
      from ${selectableCatalog} e
      where e.import_id=(select active_catalog_id from av2_meta where id=1)
        and (e.market,e.sku collate nocase) in (select market,sku from requested)
    )
    select q.query_index,e.import_id,e.data from requested q
    join matching e on e.market=q.market and e.sku collate nocase=q.sku
    order by q.query_index,e.sku,e.market,e.store,e.entry_id`,
    [JSON.stringify(keys)],
  );
  // Match all numeric keys in one catalog pass, including old WB cards without an export ID.
  if (numeric.length) {
    const matches = await store.all<{ queryIndex: number; importId: string; data: string }>(
      `with codes as materialized (
        select value->>'index' query_index,value->>'code' code,value->>'legacy' legacy from json_each(?)
      ), hits as materialized (
        select e.entry_id,e.import_id,e.market,e.sku,e.store,e.data from ${selectableCatalog} e
        where e.import_id=(select active_catalog_id from av2_meta where id=1) and (
          e.market='WB' and (json_extract(e.data,'$.wbExport.id') in (select code from codes)
            or e.entry_id in (select legacy->>'entryId' from codes))
          or json_extract(e.data,'$.barcode') in (select code from codes)
          or exists(select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value in (select code from codes))
        )
      )
      select q.query_index,e.import_id,json_remove(${effectiveCatalogData()},'$.rows','$.aliases') data
      from hits e join codes q on (
        e.market='WB' and coalesce(json_extract(e.data,'$.wbExport.id')=q.code,
          e.entry_id=q.legacy->>'entryId' and exists(
            select 1 from json_each(q.legacy,'$.barcodes') b where b.value=json_extract(e.data,'$.barcode')))
        or json_extract(e.data,'$.barcode')=q.code
        or exists(select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value=q.code)
      ) order by q.query_index,e.sku,e.market,e.store,e.entry_id`,
      [JSON.stringify(numeric)],
    );
    rows.push(...matches);
    rows.sort((a,b) => a.queryIndex - b.queryIndex);
  }
  const groups = queries.map(() => new Set<string>());
  const items = new Map<string, ReturnSearchCard>();
  for (const { queryIndex, importId, data } of rows) {
    const entry = JSON.parse(data) as ReturnSearchCard;
    groups[queryIndex].add(entry.id);
    if (!items.has(entry.id)) items.set(entry.id, catalogReturnCard({ ...entry, importId }));
  }
  return {
    items: [...items.values()],
    results: queries.map((query, index) => ({ query, total: groups[index].size, itemIds: [...groups[index]] })),
  };
}

// Resolve counterparts only for a verified WB product code, never for a scanned barcode.
export async function searchReturnMarkets(
  store: SqlStore, queries: string[], reference = wbReturnReference,
): Promise<ReturnBatchSearch> {
  const page = await searchReturnCatalogBatch(store, queries, reference);
  const cards = new Map(page.items.map(card => [card.id, card]));
  const targets = page.results.map(({ query, itemIds }) => itemIds.flatMap(id => {
    const card = cards.get(id);
    if (!card || card.market !== "WB" || !/^\d{3,30}$/u.test(query)) return [];
    const legacy = reference?.[query];
    const verified = card.wbExport?.id !== undefined ? card.wbExport.id === query
      : legacy?.entryId === id && legacy.barcodes.includes(card.barcode);
    return verified ? [catalogKey(card.sku).replace(/\s*\(OZ\)$/u, "") + "(OZ)"] : [];
  }));
  const keys = [...new Set(targets.flat())];
  if (!keys.length) return page;
  const ozon = await searchReturnCatalogBatch(store, keys, reference);
  const links = new Map(ozon.results.map(row => [row.query, row.itemIds]));
  for (const card of ozon.items) cards.set(card.id, card);
  return {
    items: [...cards.values()],
    results: page.results.map(({ query, itemIds }, index) => {
      const ids = [...new Set([...itemIds, ...targets[index].flatMap(key => links.get(key) ?? [])])];
      return { query, total: ids.length, itemIds: ids };
    }),
  };
}

export async function searchReturnCatalog(
  store: SqlStore,
  rawQuery: string,
  reference = wbReturnReference,
): Promise<ReturnSearchPage> {
  const search = catalogKey(rawQuery);
  requireCatalog(search.length >= 2 && search.length <= 150, "Укажите артикул, код WB или штрихкод.");
  if (/^\d{3,30}$/.test(search)) {
    const legacy = reference?.[search];
    const rows = await store.all<{ importId: string; data: string; wbMatch: number; total: number }>(
      `with matches as (
        select e.import_id,e.sku,e.market,e.store,e.data,
          (e.market='WB' and coalesce(json_extract(e.data,'$.wbExport.id')=?, e.entry_id=? and exists(
            select 1 from json_each(?) b where b.value=json_extract(e.data,'$.barcode')
          ))) wb_match,
          (e.sku=? or json_extract(e.data,'$.barcode')=? or exists(
            select 1 from json_each(e.data,'$.wbExport.barcodes') b where b.value=?
          )) item_match
        from ${selectableCatalog} e
        where e.import_id=(select active_catalog_id from av2_meta where id=1)
      )
      select e.import_id,${effectiveCatalogData()} data,e.wb_match,count(*) over () total
      from matches e where e.wb_match or e.item_match
      order by e.sku,e.market,e.store limit 30`,
      [search, legacy?.entryId ?? "", JSON.stringify(legacy?.barcodes ?? []), search, search, search],
    );
    if (rows.length) {
      return {
        exact: true,
        total: rows[0].total,
        items: rows.map((row) => ({
          ...returnCard({ ...JSON.parse(row.data), importId: row.importId }),
          ...(row.wbMatch ? { wbCode: search } : {}),
        })),
      };
    }
  }
  const url = new URL("https://catalog.local/api/catalog");
  url.searchParams.set("q", search);
  const { total, items } = await catalogList(store, url);
  return { total, items: items.map(catalogReturnCard) };
}

export async function catalogDetail(
  store: SqlStore,
  importId: string,
  id: string,
): Promise<CatalogDetail | null> {
  const e = (
    await store.all<{ data: string }>(
      `select ${effectiveCatalogData()} data from ${selectableCatalog} e where import_id=? and entry_id=?`,
      [importId, id],
    )
  )[0];
  if (!e) return null;
  const entry = JSON.parse(e.data) as CatalogEntry;
  const p = entry.photoId
    ? (
        await store.all<{ data: string }>(
          "select data from av2_catalog_photos where import_id=? and photo_id=?",
          [importId, entry.photoId],
        )
      )[0]
    : null;
  return {
    ...entry,
    importId,
    photo: p ? (JSON.parse(p.data) as CatalogPhoto) : null,
  };
}
