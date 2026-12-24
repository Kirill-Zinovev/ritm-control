import { labelArticle, type LabelMime } from "../shared/labels";
import { catalogBarcodeMatches, catalogDetail, catalogEntryWithStore, catalogFamilyDetails, catalogLabelTargets, catalogReturnIdentifierConflicts, requireCatalog as check, selectableCatalog } from './catalog-store';
import { catalogKey, digest, photoAllowed, spreadsheetError } from '../shared/catalog';
import { catalogHandoffBarcode, catalogHandoffStore, emptyCatalogProduct, isCatalogMedia, productFields, type ManagedDetail, type ManagedProduct } from '../shared/catalog-editor';
import { catalogBaseSku, catalogSharedFields } from '../shared/catalog-family';
import type { PrintingCatalogChange } from './printing-catalog-sync';
import type { SqlStore, Statement } from './database';
import { labelInputKey, missingLabelFields } from '../shared/product-label-fields';
import { qualityPlan } from './quality';
import { staleCatalogRouteCard, validateCatalogRouteSave, type CatalogRouteReviewServices } from './catalog-route-review';
import { printingCatalogChange } from './printing-catalog-sync';

const q = (sql: string, ...args: (string | number | null)[]): Statement => ({ sql, args });
const clean = (v: unknown, max = 1000): string => {
  check(typeof v === 'string' && v.length <= max, 'Проверьте текстовые поля карточки.');
  return v.trim();
};

type LabelAttachment = {
  id: string;
  sha256: string;
  inputKey: string;
  revision: number;
};

const cardSearch = (product: ManagedProduct) => catalogKey(
  [product.sku, ...product.aliases, product.name, product.barcode, ...(product.wbExport?.barcodes ?? []), product.kind, product.machine].join(' '),
);
export function saveCard(product: ManagedProduct, actor: string, now: string) {
  return q(`insert into av2_catalog_products(entry_id,market,store,sku,search,machine,review,data,revision,actor,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?) on conflict(entry_id) do update set search=excluded.search,machine=excluded.machine,
    review=excluded.review,data=excluded.data,revision=excluded.revision,actor=excluded.actor,updated_at=excluded.updated_at`,
    product.id, product.market, product.store, product.sku, cardSearch(product), product.machine, product.issues.length ? 1 : 0,
    JSON.stringify(product), product.editRevision ?? 0, actor, now);
}

export function catalogEditAudit(
  before: ManagedProduct | null, product: ManagedProduct, actor: string, now: string, evidence: string,
) {
  return q('insert into av2_quality_repairs(id,kind,entity_id,"before","after",evidence,actor,created_at) values(?,?,?,?,?,?,?,?)',
    crypto.randomUUID(), 'catalog.edit', product.id + ':' + product.editRevision,
    JSON.stringify(before), JSON.stringify(product), evidence, actor, now);
}

export async function catalogAttachLabelsPlan(store: SqlStore, payload: Record<string, unknown>, actor: string, now: string) {
  const { importId, entries } = payload;
  check(typeof importId === 'string' && Array.isArray(entries) && entries.length >= 1 && entries.length <= 12,
    'Выберите от 1 до 12 карточек для этикеток.');
  const records = entries as LabelAttachment[];
  check(records.every(e => e && typeof e.id === 'string' && e.id.length > 0 && e.id.length <= 1500 &&
    typeof e.sha256 === 'string' && /^[a-f0-9]{64}$/.test(e.sha256) &&
    typeof e.inputKey === 'string' && e.inputKey.length <= 10000 &&
    Number.isSafeInteger(e.revision) && e.revision >= 0) &&
    new Set(records.map(e => e.id)).size === records.length, 'Проверьте карточки и файлы этикеток.');
  const [meta] = await store.all<{activeCatalogId: string | null}>('select active_catalog_id from av2_meta where id=1');
  check(meta?.activeCatalogId === importId, 'Версия справочника изменилась. Обновите страницу.');
  const targets = new Map((await catalogLabelTargets(store, importId, records.map(e => e.id))).map(row => [row.entryId, row]));
  const uploaded = new Set((await store.all<{sha256: string}>(
    "select sha256 from av2_catalog_media where mime_type='image/png' and sha256 in (select value from json_each(?))",
    [JSON.stringify(records.map(e => e.sha256))],
  )).map(file => file.sha256));
  const statements: Statement[] = [];
  const attached: string[] = [], skipped: {id: string; reason: string}[] = [];
  for (const { id, sha256, revision, inputKey } of records) {
    const row = targets.get(id);
    const before = row && JSON.parse(row.data) as ManagedProduct;
    const reason = !row || !before ? 'Карточка не найдена' :
      before.labelSha && !before.labelNeedsRefresh || !row.needsLabel ? 'В карточке уже есть этикетка' :
      revision !== (before.editRevision ?? 0) || inputKey !== labelInputKey(before) ? 'Карточка изменилась' :
      missingLabelFields(before).length ? 'Не хватает данных для этикетки' :
      !uploaded.has(sha256) ? 'PNG не загружен' : '';
    if (reason || !row || !before) {
      skipped.push({ id, reason });
      continue;
    }
    const updated = { ...before, labelSha: sha256, labelNeedsRefresh: undefined, editRevision: revision + 1, updatedAt: now };
    statements.push(
      q(`insert into av2_catalog_products(entry_id,market,store,sku,search,machine,review,data,revision,actor,updated_at)
        values(?,?,?,?,?,?,?,?,?,?,?) on conflict(entry_id) do update set
          data=excluded.data,revision=excluded.revision,actor=excluded.actor,updated_at=excluded.updated_at`,
        id, before.market, before.store, before.sku, row.search, before.machine, row.review, JSON.stringify(updated), revision + 1, actor, now),
      q(`insert into av2_quality_repairs(id,kind,entity_id,before,after,evidence,actor,created_at) values(?,'catalog.edit',?,?,?,?,?,?)`,
        crypto.randomUUID(), id + ':' + (revision + 1), row.data, JSON.stringify(updated), 'Этикетка сгенерирована из данных карточки', actor, now),
    );
    attached.push(id);
  }
  return { statements, result: { attached, skipped } };
}
export interface PendingCatalogMedia { sha256: string; mimeType: LabelMime; bytes: number }

function readWbIdentifiers(value: unknown, before?: ManagedProduct['wbExport']): NonNullable<ManagedProduct['wbExport']> {
  check(record(value) && (value.id === undefined || typeof value.id === 'string') && Array.isArray(value.barcodes) &&
    value.barcodes.length <= 100 && value.barcodes.every(barcode => typeof barcode === 'string'),
    'Проверьте код WB и дополнительные штрихкоды.');
  const id = typeof value.id === 'string' ? value.id.trim() : before?.id;
  const barcodes = [...new Set((value.barcodes as string[]).map(barcode => barcode.trim()))].filter(Boolean);
  // Keep old imported identifiers until the operator explicitly replaces them.
  check(id === before?.id || !id || /^\d{3,30}$/.test(id), 'Код WB должен содержать от 3 до 30 цифр.');
  check(barcodes.every(barcode => before?.barcodes.includes(barcode) || /^\d{6,30}$/.test(barcode)),
    'Дополнительные штрихкоды WB должны содержать от 6 до 30 цифр.');
  return { ...(id !== undefined && { id }), barcodes };
}

export async function catalogSavePlan(store: SqlStore, payload: Record<string, unknown>, actor: string, now: string,
  options: { media?: PendingCatalogMedia[]; auditReason?: string; routeReview?: CatalogRouteReviewServices; familyFields?: ReadonlySet<keyof ManagedProduct>; enforceFamilyShopForCreate?: boolean; editWbIdentifiers?: boolean } = {}) {
  const reviewingRoute = options.routeReview && payload.routeConfirmation !== undefined;
  const [meta] = await store.all<{ activeCatalogId: string | null }>('select active_catalog_id from av2_meta where id=1');
  check(meta?.activeCatalogId && payload.importId === meta.activeCatalogId,
    reviewingRoute ? staleCatalogRouteCard : 'Версия справочника изменилась. Обновите страницу.');
  const input = payload.product as ManagedProduct;
  check(input && typeof input === 'object', 'Заполните карточку товара.');
  check(input.market === 'OZON' || input.market === 'WB', 'Выберите маркетплейс.');
  const sku = catalogKey(clean(input.sku, 300)), shop = clean(input.store, 100);
  check(sku && (shop || options.familyFields), 'Укажите артикул и магазин.');
  const derivedId = JSON.stringify([input.market, shop, sku]);
  check(!payload.id || typeof payload.id === 'string', 'Карточка не найдена. Обновите справочник.');
  const sourceId = payload.id ? String(payload.id) : derivedId;
  const before = await catalogDetail(store, meta.activeCatalogId, sourceId) as (ManagedProduct | null);
  const familyEdit = !!options.familyFields && !!before;
  const changed = (field: keyof ManagedProduct) => !familyEdit || options.familyFields!.has(field);
  if (familyEdit) check(before.market === input.market && before.store === shop && before.sku === sku,
    'Нельзя менять исходный артикул, магазин или маркетплейс связанной карточки.');
  const entryId = familyEdit ? sourceId : derivedId;
  const rawBefore = familyEdit ? JSON.parse((await store.all<{data: string}>(
    `select data from ${selectableCatalog} where import_id=? and entry_id=?`,
    [meta.activeCatalogId, sourceId]))[0].data) as ManagedProduct : before;
  check(payload.create ? !before : !!before, payload.create ? 'Такой товар уже есть. Откройте его карточку.' :
    reviewingRoute ? staleCatalogRouteCard : 'Карточка не найдена. Обновите справочник.');
  check(payload.revision === (before?.editRevision || 0), reviewingRoute ? staleCatalogRouteCard :
    'Карточка изменена в другом окне. Обновите её перед сохранением.');
  if (options.enforceFamilyShopForCreate && payload.create === true) {
    // The old barcode-handoff editor remains available. Interactive creation
    // must obey the same shop identity as the unified card; existing repairs
    // and imported historical cards still use their original identities.
    check(catalogHandoffStore(shop), 'Выберите магазин 1 или 2.');
    const family = await catalogFamilyDetails(store, catalogBaseSku(sku, input.market), meta.activeCatalogId);
    const existingStores = [...new Set(family.members.map(member => member.store))];
    check(!existingStores.length || existingStores.length === 1 && catalogHandoffStore(existingStores[0]),
      'У старых карточек разные или неизвестные магазины. Сначала подтвердите магазин товара.');
    check(!existingStores.length || existingStores[0] === shop,
      'WB и OZON одного артикула должны относиться к одному магазину.');
    check(!family.members.some(member => member.market === input.market && member.store === shop),
      'В этом магазине уже есть карточка товара. Откройте её для сверки.');
  }
  const identityChanged = sourceId !== entryId;
  const sameScope = before?.market === input.market && before.store === shop;
  const assigningStore = identityChanged && before?.store === '' && before.market === input.market && before.sku === sku;
  if (identityChanged) {
    check(before && !payload.create, 'Карточка не найдена. Обновите справочник.');
    check(shop === before.store || shop === '1' || shop === '2', 'Выберите магазин 1 или 2.');
    const existing = await store.all(`select entry_id from ${selectableCatalog} where import_id=? and entry_id=?`, [meta.activeCatalogId, entryId]);
    check(!existing.length, 'Карточка с таким артикулом уже есть в этом магазине. Откройте её для сверки.');
  }
  const [previousTarget] = identityChanged || payload.create
    ? await store.all<{revision:number}>('select revision from av2_catalog_products where entry_id=?', [entryId]) : [];
  const fields = Object.fromEntries(productFields.map(([key]) => [
    key, !changed(key) ? before?.[key] ?? '' :
      key === 'printExtension' ? clean(input[key] ?? before?.[key] ?? '', 32).toUpperCase() : clean(input[key], 4000),
  ]));
  if (payload.barcodeHandoff === true) {
    check(payload.create === true && catalogHandoffStore(shop) && catalogHandoffBarcode(fields.barcode, input.market),
      'Укажите магазин и действительный штрихкод.');
    const existing = await catalogBarcodeMatches(store, meta.activeCatalogId, input.market, shop, fields.barcode);
    check(!existing.length, 'Карточка с таким штрихкодом уже есть в этом магазине. Откройте её для сверки.');
  }
  let wbExport = identityChanged ? undefined : before?.wbExport;
  if (options.editWbIdentifiers && changed('wbExport') && Object.hasOwn(input, 'wbExport')) {
    check(input.market === 'WB', 'Код и дополнительные штрихкоды WB относятся только к карточке WB.');
    wbExport = readWbIdentifiers(input.wbExport, before?.wbExport);
    const newBarcodes = wbExport.barcodes.filter(barcode => !before?.wbExport?.barcodes.includes(barcode));
    // The marketplace code triggers counterpart lookup, whereas a scanned
    // barcode identifies a specific product. New values must not blur those.
    if (wbExport.id && wbExport.id !== before?.wbExport?.id)
      check(wbExport.id !== fields.barcode && !wbExport.barcodes.includes(wbExport.id),
        'Код WB должен отличаться от штрихкода товара.');
    check(!wbExport.id || !newBarcodes.includes(wbExport.id), 'Код WB должен отличаться от штрихкода товара.');
    const newIdentifiers = [
      ...(wbExport.id && wbExport.id !== before?.wbExport?.id ? [wbExport.id] : []),
      ...newBarcodes,
    ];
    if (newIdentifiers.length) {
      const conflicts = await catalogReturnIdentifierConflicts(store, meta.activeCatalogId, entryId, newIdentifiers);
      check(!conflicts.length, `Код или штрихкод ${conflicts[0] ?? ''} уже связан с другим товаром.`);
    }
  }
  if (changed('printExtension')) check(/^[\p{L}\p{N}._-]*$/u.test(fields.printExtension), 'Проверьте расширение печати.');
  if (changed('name')) check(fields.name || assigningStore && !before?.name, 'Укажите название товара.');
  const units = changed('unitsPerBox') ? input.unitsPerBox : before!.unitsPerBox;
  if (changed('unitsPerBox')) check(units === null || Number.isSafeInteger(units) && units > 0 && units <= 10000000, 'Вместимость короба: целое число больше нуля.');
  if (changed('unitsPerBox') || changed('boxType')) check(units === null || fields.boxType || assigningStore && units === before?.unitsPerBox && !before.boxType, 'Для вместимости укажите тип короба.');
  for (const field of ['sheetsPerUnit', 'rollMultiplicity', 'xeroxMultiplicity'] as const) {
    if (!changed(field)) continue;
    const value = fields[field];
    check(!value || assigningStore && value === before?.[field] || Number(value.replace(',', '.')) > 0 && Number(value.replace(',', '.')) <= 10000000, 'Листы и кратность должны быть положительными числами.');
  }
  const inputAliases = changed('aliases') ? input.aliases : before!.aliases;
  check(Array.isArray(inputAliases) && (!changed('aliases') || inputAliases.length <= 100 && inputAliases.every(a => typeof a === 'string' && a.length <= 300)), 'Проверьте связанные артикулы.');
  const previousSku = identityChanged && sameScope ? before.sku : '';
  const aliases = changed('aliases') ? [...new Set([sku, labelArticle(sku,input.market), previousSku, labelArticle(previousSku,input.market), ...inputAliases.map(catalogKey)].filter(Boolean))] : inputAliases;
  const newAliases = identityChanged ? aliases : aliases.filter(a => !before?.aliases.includes(a));
  if (newAliases.length) {
    const conflicts = await store.all<{ alias: string }>(`select alias from av2_resolved_catalog_aliases
      where import_id=? and market=? and store=? and entry_id not in (?,?) and alias in(select value from json_each(?)) limit 1`,
      [meta.activeCatalogId, input.market, shop, entryId, sourceId, JSON.stringify(newAliases)]);
    check(!conflicts.length, `Артикул ${conflicts[0]?.alias || ''} уже связан с другим товаром этого магазина.`);
  }
  let workNorms: ManagedProduct['workNorms'] = before?.workNorms;
  if (changed('workNorms')) {
    workNorms = familyEdit ? { ...before?.workNorms } : {};
    for (const op of ['cut', 'assembly', 'packing'] as const) {
      const value = input.workNorms?.[op] ?? null;
      if (familyEdit && sameValue(value, before?.workNorms?.[op])) continue;
      check(value === null || typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10000000, 'Норма за смену должна быть больше нуля.');
      workNorms[op] = value;
    }
  }
  const photoUrl = changed('photoUrl') ? clean(input.photoUrl ?? '', 2048) || null : before?.photoUrl;
  if (changed('photoUrl')) check(!photoUrl || photoAllowed(photoUrl) || isCatalogMedia(photoUrl), 'Загрузите фото файлом или укажите ссылку на фото WB.');
  const labelSha = changed('labelSha') ?
    identityChanged && input.labelSha === before?.labelSha ? null : input.labelSha ?? null : before?.labelSha;
  if (changed('labelSha')) check(labelSha === null || typeof labelSha === 'string' && /^[a-f0-9]{64}$/.test(labelSha), 'Проверьте файл этикетки.');
  const hashes = [...new Set([changed('photoUrl') && photoUrl && isCatalogMedia(photoUrl) ? photoUrl.split('=')[1] : null,
    changed('labelSha') ? labelSha : null].filter((s): s is string => !!s))];
  const pendingMedia = (options.media ?? []).filter(media => hashes.includes(media.sha256));
  const storedHashes = hashes.filter(hash => !pendingMedia.some(media => media.sha256 === hash));
  if (storedHashes.length) {
    const media = await store.all<{ sha256: string }>('select sha256 from av2_catalog_media where sha256 in(select value from json_each(?))', [JSON.stringify(storedHashes)]);
    check(media.length === storedHashes.length, 'Сначала дождитесь загрузки фото и этикетки.');
  }
  const assigned = assigningStore && before ? catalogEntryWithStore(before, shop) : null;
  const assignment = assigned && before ? await qualityPlan(store, 'quality.assignCatalogStore', {
    importId: meta.activeCatalogId, entryId: sourceId, store: shop,
    sourceRowsDigest: await digest(JSON.stringify(before.rows)), reason: 'Магазин указан в карточке товара',
  }, actor, now) : null;
  const product: ManagedProduct = {
    ...before, ...fields, id: entryId, market: input.market, store: shop, sku, aliases,
    wbExport,
    unitsPerBox: units, capacitySource: assigned && units === assigned.unitsPerBox ? assigned.capacitySource : units === null ? 'review' : 'user',
    photoId: before?.photoId || null, photoUrl, labelSha, workNorms,
    issues: assigned?.issues ?? (units === null ? ['Вместимость короба не задана'] : []),
    rows: before?.rows || [], sheetCountSourceError: undefined,
    editRevision: Math.max(before?.editRevision ?? 0, previousTarget?.revision ?? 0) + 1, updatedAt: now,
  } as ManagedProduct;
  // Keep the previous label SHA for immutable history; the label API must not
  // return an old image when edited label fields have made it obsolete.
  const replacedLabel = !!labelSha && labelSha !== before?.labelSha;
  if (before?.labelNeedsRefresh || familyEdit && labelInputKey(before!) !== labelInputKey(product))
    product.labelNeedsRefresh = replacedLabel ? undefined : true;
  // A grouped edit must not normalize unrelated legacy data, retire identities,
  // clear media or discard source rows merely because a different field changed.
  let savedProduct = product;
  if (familyEdit) {
    const raw = rawBefore!;
    const edits = Object.fromEntries([...options.familyFields!].map(key => [key, product[key]]));
    const issues = changed('unitsPerBox')
      ? [...raw.issues.filter(issue => !['Вместимость короба требует проверки','Вместимость короба не задана'].includes(issue)),
        ...(units === null ? ['Вместимость короба не задана'] : [])]
      : raw.issues;
    const metadata = { issues, labelNeedsRefresh: product.labelNeedsRefresh, capacitySource: changed('unitsPerBox') ? product.capacitySource : raw.capacitySource,
      sheetCountSourceError: changed('sheetsPerUnit') ? undefined : raw.sheetCountSourceError };
    savedProduct = { ...raw, ...edits, ...metadata, editRevision: product.editRevision, updatedAt: now };
    Object.assign(product, metadata);
  }
  const routeEvidence = await validateCatalogRouteSave(options.routeReview, before, product,
    payload.routeConfirmation, meta.activeCatalogId, actor);
  const search = cardSearch(product);
  const uniqueAliases = `select value from json_each(?) j where not exists(
    select 1 from av2_resolved_catalog_aliases a where a.import_id=? and a.market=? and a.store=?
      and a.alias=j.value and a.entry_id<>?)`;
  const matches = familyEdit
    ? `select p.id from av2_positions p join av2_supplies s on s.id=p.supply_id
      where s.market=? and s.store=? and (p.catalog_entry_id=? or
        (p.catalog_entry_id is null and upper(p.sku) in(${uniqueAliases})))`
    : `select p.id from av2_positions p join av2_supplies s on s.id=p.supply_id
      where s.market=? and s.store=? and (p.catalog_entry_id in (?,?) or upper(p.sku) in(select value from json_each(?)))`;
  const aliasArgs = [JSON.stringify(aliases), meta.activeCatalogId, input.market, shop, entryId];
  const matchArgs = familyEdit
    ? [input.market, shop, entryId, ...aliasArgs]
    : [input.market, shop, entryId, sameScope || assigningStore ? sourceId : entryId, JSON.stringify(aliases)];
  const [count] = await store.all<{ n: number }>(`select count(*) n from av2_positions where id in(${matches})`, matchArgs);
  const statements: Statement[] = [
    ...pendingMedia.map(media => q(`insert into av2_catalog_media(sha256,mime_type,bytes,created_at)
      values(?,?,?,?) on conflict(sha256) do nothing`, media.sha256, media.mimeType, media.bytes, now)),
    ...(assignment?.statements ?? []),
    ...(identityChanged && before && !assigningStore
      ? [saveCard({ ...before, aliases: [], retiredIdentity: true }, actor, now)]
      : []),
    saveCard(savedProduct, actor, now),
    catalogEditAudit(before, product, actor, now, routeEvidence ?? options.auditReason ?? 'Редактор справочника'),
  ];
  if (!familyEdit) statements.push(q(`update av2_positions set name=?,barcode=?,units_per_box=?,catalog_import_id=?,catalog_entry_id=? where id in(${matches})`,
    product.name, product.barcode, units, meta.activeCatalogId, entryId, ...matchArgs));
  else {
    const positionFields = [
      ['name', 'name'],
      ['barcode', 'barcode'],
      ['unitsPerBox', 'units_per_box'],
    ] as const;
    const edited = positionFields.filter(([key]) => changed(key));
    // Binding of a native work/carton position is immutable in family mode.
    // Update only the explicitly edited metadata of already matched positions.
    if (edited.length) statements.push(q(`update av2_positions set ${edited.map(([, column]) => column + '=?').join(',')}
      where id in(${matches})`, ...edited.map(([key]) => product[key]), ...matchArgs));
  }
  // Recalculate capacity only for cartons not reserved/sent. Quantities and work are immutable here.
  if (identityChanged || units !== before?.unitsPerBox) for (const table of ['av2_allocations', 'av2_legacy_allocations'])
    statements.push(q(`update ${table} set units_per_box=? where removed_at is null and position_id in(${matches})
      and carton_id in(select id from av2_cartons where dispatch_id is null)`, units, ...matchArgs));
  if (!familyEdit) statements.push(q(`update av2_warehouse_receipts as r set name=?,search=?
    where r.voided_at is null and upper(r.sku) in(select value from json_each(?))
      and exists(select 1 from av2_warehouse_cartons c where c.id=r.carton_id
        and coalesce(r.market,c.market)=? and coalesce(r.store,c.store)=?)`,
    product.name, search, JSON.stringify(aliases), input.market, shop));
  else if (['name','barcode','aliases','kind','machine','wbExport'].some(key => changed(key as keyof ManagedProduct))) {
    statements.push(q(`update av2_warehouse_receipts as r set ${changed('name') ? 'name=?,' : ''}search=?
      where r.voided_at is null and upper(r.sku) in(${uniqueAliases})
        and exists(select 1 from av2_warehouse_cartons c where c.id=r.carton_id
          and coalesce(r.market,c.market)=? and coalesce(r.store,c.store)=?)`,
      ...(changed('name') ? [product.name] : []), search, ...aliasArgs, input.market, shop));
  }
  return {
    statements,
    result: { entryId, revision: product.editRevision, updatedPositions: count.n },
    printingCatalogChange: printingCatalogChange(before, product),
  };
}


const familyCommonKeys = new Set<keyof ManagedProduct>([
  ...catalogSharedFields.map(([key]) => key), 'workNorms',
]);
const familyMemberKeys = ['barcode', 'aliases', 'labelSha', 'wbExport'] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function comparable(value: unknown): string {
  if (record(value)) return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
  return JSON.stringify(value ?? null);
}

function sameValue(first: unknown, second: unknown) {
  return comparable(first) === comparable(second);
}

function known(value: unknown) {
  return value !== undefined && value !== null && (typeof value !== 'string' || !!value.trim() && !spreadsheetError(value));
}

function uniqueKnown(values: unknown[]) {
  const present = values.filter(known);
  return new Set(present.map(comparable)).size === 1 ? present[0] : undefined;
}

function readCommon(input: unknown) {
  check(record(input), 'Проверьте общие параметры товара.');
  for (const key of Object.keys(input))
    check(familyCommonKeys.has(key as keyof ManagedProduct), 'Нельзя менять индивидуальные данные через общие поля.');
  if (Object.hasOwn(input, 'workNorms')) {
    check(record(input.workNorms) && Object.keys(input.workNorms).every(key => ['cut','assembly','packing'].includes(key)),
      'Проверьте нормы за смену.');
  }
  return input as Partial<ManagedProduct>;
}

type FamilyMemberEdit = {
  id?: string;
  revision: number;
  create?: boolean;
  product: ManagedProduct;
  routeConfirmation?: unknown;
};

function readFamilyMembers(input: unknown): FamilyMemberEdit[] {
  check(Array.isArray(input) && input.length <= 20, 'Проверьте связанные карточки.');
  return input.map(value => {
    check(record(value) && record(value.product) &&
      Number.isSafeInteger(value.revision) && Number(value.revision) >= 0 &&
      (value.id === undefined || typeof value.id === 'string') &&
      (value.create === undefined || typeof value.create === 'boolean'), 'Проверьте связанные карточки.');
    return value as unknown as FamilyMemberEdit;
  });
}

// The existing per-market entries remain authoritative to Returns, Printing
// and Assembly. The family command validates all member revisions before
// planning and commits all selected field edits as one database command.
export async function catalogFamilySavePlan(store: SqlStore, payload: Record<string, unknown>, actor: string, now: string,
  options: { routeReview?: CatalogRouteReviewServices } = {}) {
  const baseSku = catalogKey(clean(payload.baseSku, 300));
  check(baseSku && typeof payload.importId === 'string', 'Проверьте артикул и справочник.');
  const family = await catalogFamilyDetails(store, baseSku, payload.importId);
  check(family.members.length <= 20, 'Слишком много связанных карточек. Сначала проверьте дубликаты.');
  const actual = new Map(family.members.map(member => [member.id, member]));
  check(Array.isArray(payload.expected) && payload.expected.length === actual.size && payload.expected.every(value =>
    record(value) && typeof value.id === 'string' && actual.has(value.id) &&
    value.revision === (actual.get(value.id)!.editRevision ?? 0)) &&
    new Set(payload.expected.map(value => value.id)).size === actual.size,
    'Связанные карточки изменились. Обновите товар перед сохранением.');
  const common = readCommon(payload.common);
  const members = readFamilyMembers(payload.members);
  const byId = new Map<string, FamilyMemberEdit>();
  const drafts: FamilyMemberEdit[] = [];
  const occupiedScopes = new Set(family.members.map(member => JSON.stringify([member.market, member.store])));
  const existingStores = [...new Set(family.members.map(member => member.store))];
  const knownFamilyStore = existingStores.length === 1 && catalogHandoffStore(existingStores[0])
    ? existingStores[0] : undefined;
  let draftStore: string | undefined = knownFamilyStore;
  for (const member of members) {
    const { market, store: shop, sku } = member.product;
    check((market === 'WB' || market === 'OZON') && typeof shop === 'string' && typeof sku === 'string' &&
      catalogBaseSku(sku, market) === baseSku, 'Карточка относится к другому товару.');
    if (member.create) {
      const expectedSku = market === 'OZON' ? baseSku + '(OZ)' : baseSku;
      const scope = JSON.stringify([market, shop]);
      check(!member.id && member.revision === 0 && catalogHandoffStore(shop) && catalogKey(sku) === expectedSku &&
        !occupiedScopes.has(scope), 'В этом магазине уже есть карточка товара или артикул не совпадает.');
      check(!existingStores.length || knownFamilyStore,
        'У старых карточек разные или неизвестные магазины. Сначала подтвердите магазин товара.');
      check(draftStore === undefined || draftStore === shop,
        'WB и OZON одного артикула должны относиться к одному магазину.');
      draftStore = shop;
      check(catalogHandoffBarcode(member.product.barcode, market), 'Укажите действительный штрихкод нового товара.');
      occupiedScopes.add(scope);
      drafts.push(member);
    } else {
      const before = member.id && actual.get(member.id);
      check(before && !byId.has(before.id) && member.revision === (before.editRevision ?? 0) &&
        before.market === market && before.store === shop && before.sku === catalogKey(sku),
        'Нельзя менять исходную карточку товара. Откройте её заново.');
      byId.set(before.id, member);
    }
  }

  const statements: Statement[] = [];
  const printingCatalogChanges: PrintingCatalogChange[] = [];
  const entryIds = [...actual.keys()];
  let updatedPositions = 0;
  let updatedCards = 0;
  // A single family command plans all writes against the same snapshot. Check
  // newly supplied identifiers against other writes in that command as well as
  // the existing catalog checked by catalogSavePlan.
  const identifierClaims = new Map<string, { entryId: string; wb: boolean }[]>();
  function claimIdentifier(value: string, entryId: string, wb: boolean) {
    if (!value) return;
    const claims = identifierClaims.get(value) ?? [];
    check(!claims.some(claim => claim.entryId !== entryId && (claim.wb || wb)),
      `Код или штрихкод ${value} уже указан в другой карточке товара.`);
    claims.push({ entryId, wb });
    identifierClaims.set(value, claims);
  }
  async function planMember(product: ManagedProduct, member: FamilyMemberEdit | undefined, fields?: Set<keyof ManagedProduct>) {
    const before = member?.id ? actual.get(member.id) : undefined;
    const entryId = before?.id ?? JSON.stringify([product.market, product.store, product.sku]);
    if (!before || fields?.has('barcode')) claimIdentifier(clean(product.barcode, 4000), entryId, false);
    if ((!before || fields?.has('wbExport')) && Object.hasOwn(product, 'wbExport')) {
      const identifiers = readWbIdentifiers(product.wbExport, before?.wbExport);
      if (identifiers.id && identifiers.id !== before?.wbExport?.id) claimIdentifier(identifiers.id, entryId, true);
      for (const barcode of identifiers.barcodes)
        if (!before?.wbExport?.barcodes.includes(barcode)) claimIdentifier(barcode, entryId, true);
    }
    const prepared = await catalogSavePlan(store, {
      importId: family.importId, id: member?.id, create: member?.create === true,
      revision: member?.revision ?? product.editRevision ?? 0, product,
      ...(member?.create && { barcodeHandoff: true }),
      ...(member?.routeConfirmation !== undefined && { routeConfirmation: member.routeConfirmation }),
    }, actor, now, { ...options, familyFields: fields, auditReason: 'Единая карточка товара', editWbIdentifiers: true });
    statements.push(...prepared.statements);
    updatedPositions += prepared.result.updatedPositions;
    updatedCards++;
    if (member?.create) entryIds.push(prepared.result.entryId);
    if (prepared.printingCatalogChange) printingCatalogChanges.push(prepared.printingCatalogChange);
  }

  for (const before of family.members) {
    const member = byId.get(before.id);
    // Copy only fields the operator explicitly edited, never all values of the
    // selected card, since historical cards can legitimately contain conflicts.
    const patch: Partial<ManagedProduct> = { ...common };
    if (common.workNorms) patch.workNorms = { ...before.workNorms, ...common.workNorms };
    for (const key of familyMemberKeys) {
      if (member && Object.hasOwn(member.product, key))
        Object.assign(patch, { [key]: member.product[key] });
    }
    const fields = new Set((Object.keys(patch) as (keyof ManagedProduct)[]).filter(key => !sameValue(patch[key], before[key])));
    if (!fields.size) {
      check(member?.routeConfirmation === undefined, staleCatalogRouteCard);
      continue;
    }
    check(before.store.trim(), 'Укажите магазин в исходной карточке перед изменением общих данных.');
    if (fields.has('barcode') && patch.barcode) {
      check(catalogHandoffBarcode(patch.barcode, before.market), 'Проверьте штрихкод товара.');
      const matches = await catalogBarcodeMatches(store, family.importId, before.market, before.store, patch.barcode);
      check(matches.every(match => match.entryId === before.id), 'Этот штрихкод уже используется в другой карточке магазина.');
    }
    const product = { ...before, ...Object.fromEntries([...fields].map(key => [key, patch[key]])) };
    await planMember(product, member ?? { id: before.id, product, revision: before.editRevision ?? 0 }, fields);
  }

  // A new marketplace draft inherits only unambiguous common values.
  // Never pick one conflicting marketplace's values over another implicitly.
  const source = family.members.length ? family.members : drafts.map(member => member.product);
  const defaults: Partial<ManagedProduct> = {};
  for (const key of familyCommonKeys) {
    if (key === 'workNorms') {
      defaults.workNorms = Object.fromEntries((['cut', 'assembly', 'packing'] as const).map(operation =>
        [operation, Object.hasOwn(common.workNorms ?? {}, operation) ? common.workNorms![operation] :
          uniqueKnown(source.map(member => member.workNorms?.[operation])) ?? null]));
    } else if (Object.hasOwn(common, key)) {
      Object.assign(defaults, { [key]: common[key] });
    } else {
      const value = uniqueKnown(key === 'photoUrl' ? source.map(member => {
        const url = member.photoUrl ?? (member as Partial<ManagedDetail>).photo?.primary;
        return url && (photoAllowed(url) || isCatalogMedia(url)) ? url : null;
      }) : source.map(member => member[key]));
      if (value !== undefined) Object.assign(defaults, { [key]: value });
    }
  }
  for (const member of drafts) {
    const product: ManagedProduct = {
      ...emptyCatalogProduct(), ...defaults, market: member.product.market,
      store: member.product.store, sku: catalogKey(member.product.sku), barcode: member.product.barcode,
      aliases: member.product.aliases ?? [], labelSha: member.product.labelSha,
      ...(Object.hasOwn(member.product, 'wbExport') && { wbExport: member.product.wbExport }),
    };
    await planMember(product, member);
  }
  return { statements, result: { entryIds, updatedPositions, updatedCards }, printingCatalogChanges };
}
