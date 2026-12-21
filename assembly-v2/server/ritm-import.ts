import type { SqlStore } from "./database";
import type { CatalogEntry } from "../shared/catalog";
import { catalogKey, cleanCatalogText } from "../shared/catalog";
import type { SupplyImport, Position } from "../shared/model";
import type { RitmSupply, RitmIssue } from "../shared/ritm";
import { ritmShipmentId } from "../shared/ritm";
import { requireCatalog as check, findCatalogAliases } from "./catalog-store";
import { positionIsStoreDuplicateSql } from "./position-search";
type Previous = Position & {
  groupExternalId: string;
  store: string;
  destination: string;
  originShipmentId: string;
  catalogBindingRetired: number;
  isStoreDuplicate: number;
};
type PreviousGroup = {
  market:string;
  externalId: string;
  store: string;
  destination: string;
  sourceVersion: number;
  sourceActive: number;
};
const storeNumber = (v: string): string | null => {
  const m = v.trim().match(/^(?:магазин\s*)?([1-9]\d*)$/iu);
  return m ? String(Number(m[1])) : null;
};
export async function prepareRitmImport(
  store: SqlStore,
  source: RitmSupply,
): Promise<{ groups: SupplyImport[]; issues: RitmIssue[] }> {
  check(
    source &&
      ritmShipmentId(source.shipmentId) &&
      typeof source.title === "string" &&
      source.title.trim() &&
      (source.market === "WB" || source.market === "OZON") &&
      typeof source.locked === "boolean" &&
      Array.isArray(source.positions) &&
      source.positions.length > 0 &&
      source.positions.length <= 10000,
    "Не подтверждены ID и состав поставки РИТМ.",
  );
  check(
    new Set(source.positions.map((p) => p.positionId)).size ===
      source.positions.length,
    "Повторяются исходные ID РИТМ.",
  );
  const previous = await store.all<Previous>(
    `select p.*,s.external_id group_external_id,s.store,s.destination,s.origin_shipment_id,
      json_extract(c.data,'$.retiredIdentity') is not null catalog_binding_retired,
      ${positionIsStoreDuplicateSql} is_store_duplicate
      from av2_positions p join av2_supplies s on s.id=p.supply_id
      left join av2_catalog_products c on c.entry_id=p.catalog_entry_id where s.origin_shipment_id=?`,
    [source.shipmentId],
  );
  const previousGroups = await store.all<PreviousGroup>(
    `select external_id,store,market,destination,source_version,source_active from av2_supplies
      where origin_shipment_id=? order by source_active desc,external_id`,
    [source.shipmentId],
  );
  const newShop=source.positions[0]?.store;
  const rebind=Number.isSafeInteger(source.identityRevision)&&Number(source.identityRevision)>0&&previousGroups.length===1&&
    (previousGroups[0].market!==source.market||previousGroups[0].store!==newShop);
  if(rebind){
    check(/^[12]$/.test(newShop)&&source.positions.every(p=>p.storeStatus==="matched"&&p.store===newShop)&&
      previous.every(old=>!old.sourceActive||source.positions.some(p=>p.positionId===old.externalId&&p.sku===old.sku)),"Для смены магазина нужна полная сверка состава.");
    for(const old of previous)old.store=newShop;
    previousGroups[0].store=newShop;
  }
  const incomingIds = new Set(source.positions.map(p => p.positionId));
  const ambiguousIds = new Set<string>();
  const byPosition = new Map<string, Previous>();
  for (const old of previous) {
    if (old.isStoreDuplicate) continue;
    if (byPosition.has(old.externalId)) ambiguousIds.add(old.externalId);
    byPosition.set(old.externalId, old);
  }
  for (const externalId of ambiguousIds) byPosition.delete(externalId);
  const archivedOnlyIds = new Set(previous.filter(p => p.isStoreDuplicate &&
    !byPosition.has(p.externalId) && !ambiguousIds.has(p.externalId)).map(p => p.externalId));
  const preservedIds = new Set([...ambiguousIds, ...archivedOnlyIds]);
  for (const groupId of new Set(previous.filter(p => !storeNumber(p.store)).map(p => p.groupExternalId))) {
    const members = previous.filter(p => p.groupExternalId === groupId);
    if (members.some(p => p.isStoreDuplicate || preservedIds.has(p.externalId))) continue;
    const confirmed = members.map(old => source.positions.find(p => p.positionId === old.externalId)).map(p => p?.storeStatus === 'matched' ? storeNumber(p.store) : null);
    const shop = confirmed[0];
    if (!shop || confirmed.some(s => s !== shop)) continue;
    // A shop may already have a physical group, including an empty one after
    // an owner repair. Promoting another group must not merge their row IDs.
    if (previousGroups.some(g => g.externalId !== groupId && storeNumber(g.store) === shop)) continue;
    const activity = await store.all<{n:number}>(`select (select count(*) from av2_work where position_id in (select value from json_each(?)))+(select count(*) from av2_all_allocations where position_id in (select value from json_each(?)))+(select count(*) from av2_warehouse_receipts where position_id in (select value from json_each(?))) n`, Array(3).fill(JSON.stringify(members.map(p => p.id))));
    if (activity[0]?.n !== 0) continue;
    for (const old of members) old.store = shop;
    const group = previousGroups.find(g => g.externalId === groupId);
    if (group) group.store = shop;
  }
  const found = await findCatalogAliases(store,source.market,source.positions.map(p=>catalogKey(p.sku)));
  const candidates = new Map<string, CatalogEntry[]>();
  for (const row of found)
    candidates.set(row.alias, [
      ...(candidates.get(row.alias) || []),
      JSON.parse(row.data) as CatalogEntry,
    ]);
  const groups = new Map<string, SupplyImport>();
  const issues: RitmIssue[] = [];
  const warn = (message: string) => {
    if (!issues.some((i) => i.message === message))
      issues.push({
        shipmentId: source.shipmentId,
        title: source.title,
        message,
      });
  };
  const destination = previousGroups[0]?.destination || source.title;
  const groupFor = (shop: string, position?: Previous): SupplyImport => {
    const old = position
      ? previousGroups.find(g => g.externalId === position.groupExternalId)
      : previousGroups.find(g => g.store === shop);
    const externalId = position?.groupExternalId || old?.externalId ||
      `RITM-V2:${source.shipmentId}:${encodeURIComponent(shop)}`;
    let group = groups.get(externalId);
    if (!group) {
      group = {
        externalId,
        originShipmentId: source.shipmentId,
        ...(rebind&&{rebindRevision:source.identityRevision}),
        title: source.title,
        market: source.market,
        store: shop,
        destination: source.titleRevision && old?.destination.replace(/🔥/gu,"").trim()!==source.title.replace(/🔥/gu,"").trim() ? source.title : old?.destination || destination,
        ...(source.titleRevision && {titleRevision:source.titleRevision}),
        sourceVersion: 1,
        sourceActive: true,
        positions: [],
      };
      groups.set(externalId, group);
    }
    return group;
  };
  for (const p of source.positions) {
    check(
      p &&
        typeof p.positionId === "string" &&
        p.positionId.startsWith(source.shipmentId + "|") &&
        p.positionId.length <= 1500 &&
        typeof p.sku === "string" &&
        p.sku.trim() &&
        p.sku.length <= 300 &&
        Number.isSafeInteger(p.quantity) &&
        p.quantity > 0 &&
        ["roll-printing", "box-printing", "assembly-only"].includes(p.sourceId),
      "Не подтверждены артикул, количество или происхождение позиции РИТМ.",
    );
    if (preservedIds.has(p.positionId)) {
      warn(`${p.sku}: у исходной позиции нет однозначной действующей привязки. Прежние записи и работа сохранены; требуется сверка магазина.`);
      continue;
    }
    const old = byPosition.get(p.positionId);
    const matches = [
      ...new Map(
        (candidates.get(catalogKey(p.sku)) || []).map((e) => [e.id, e]),
      ).values(),
    ];
    const explicit = p.storeStatus === "matched" ? storeNumber(p.store) : null;
    const scoped = explicit
      ? matches.filter((e) => e.store === explicit)
      : matches;
    const primary = scoped.filter(
      (e) => catalogKey(e.sku) === catalogKey(p.sku),
    );
    const choices = primary.length ? primary : scoped;
    const shops = [
      ...new Set(
        choices
          .map((e) => storeNumber(e.store))
          .filter((v): v is string => !!v),
      ),
    ];
    const retainedShop = old?.catalogBindingRetired ? storeNumber(old.store) : null;
    let shop = explicit || retainedShop || (shops.length === 1 ? shops[0] : null);
    const scopeConflict = !!old && !!shop && old.store !== shop;
    if (explicit && explicit !== retainedShop && matches.length && !scoped.length) {
      shop = null;
      warn(
        `${p.sku}: магазин РИТМ расходится со справочником. Добавление в короб заблокировано.`,
      );
    }
    if (old) {
      if (shop && old.store !== shop)
        warn(
          `${p.sku}: магазин изменился; сохранена прежняя привязка ${old.store}, требуется проверка.`,
        );
      shop = old.store;
    }
    if (!shop) {
      shop = "Не подтверждён";
      warn(
        `${p.sku}: магазин не подтверждён. Можно записывать работу, но нельзя добавлять в короб.`,
      );
    }
    const inStore = choices.filter((e) => e.store === shop);
    const entry = inStore.length === 1 ? inStore[0] : null;
    if(rebind)check(entry&&entry.store===shop,"Для смены магазина требуется точная карточка "+p.sku);
    const group = groupFor(shop, old);
    group.positions.push({
      externalId: p.positionId,
      ...(p.urgent===true&&{urgent:true}),
      sku: p.sku,
      name: (cleanCatalogText(p.name || "") || entry?.name || p.sku).slice(
        0,
        300,
      ),
      barcode: (rebind?undefined:old?.barcode) ?? entry?.barcode ?? "",
      department:
        old?.department ||
        (p.sourceId === "roll-printing"
          ? "Рулонная печать"
          : p.sourceId === "box-printing"
            ? "Бокс"
            : "Дополнительные товары"),
      plan: p.quantity,
      unitsPerBox:
        (rebind?undefined:old?.unitsPerBox) ??
        (shop === "Не подтверждён" ? null : (entry?.unitsPerBox ?? (explicit && Number.isSafeInteger(p.unitsPerBox) && p.unitsPerBox! > 0 ? p.unitsPerBox! : null))),
      ready: !source.locked && !scopeConflict,
      cutOperation:
        old?.cutOperation ||
        (p.sourceId === "roll-printing" ? "cut" : "assembly"),
      sourceActive: !scopeConflict,
    });
  }
  // Retire source rows reversibly; preserve their IDs, facts and carton history.
  for (const old of previous)
    if (old.isStoreDuplicate || preservedIds.has(old.externalId) || !incomingIds.has(old.externalId)) {
      // An audited duplicate remains historical even while the canonical
      // source position is still incoming under its owner's confirmed group.
      const group = groupFor(old.store, old);
      group.positions.push({
        externalId: old.externalId,
        sku: old.sku,
        name: old.name,
        barcode: old.barcode,
        department: old.department,
        plan: old.plan,
        unitsPerBox: old.unitsPerBox,
        ready: !old.isStoreDuplicate && preservedIds.has(old.externalId) && incomingIds.has(old.externalId)
          ? Boolean(old.ready) : false,
        cutOperation: old.cutOperation,
        sourceActive: !old.isStoreDuplicate && preservedIds.has(old.externalId) && incomingIds.has(old.externalId)
          ? Boolean(old.sourceActive) : false,
      });
    }
  for (const g of groups.values()) {
    check(
      g.positions.length <= 500,
      `В магазине ${g.store} поставки «${source.title}» больше 500 позиций. Предыдущий состав сохранён целиком.`,
    );
    const existing = previousGroups.find(old => old.externalId === g.externalId);
    g.sourceActive = existing && g.positions.every(p => ambiguousIds.has(p.externalId) && incomingIds.has(p.externalId))
      ? Boolean(existing.sourceActive)
      : g.positions.some((p) => p.sourceActive);
    g.positions.sort((a, b) => a.externalId.localeCompare(b.externalId));
    g.sourceVersion = (existing?.sourceVersion || 0) + 1;
  }
  return { groups: [...groups.values()], issues };
}
