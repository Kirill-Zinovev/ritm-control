import type { ManagedProduct } from "../shared/catalog-editor";
import { spreadsheetError } from "../shared/catalog";
import {
  normalizeWbExternalLines, validateWbExternalCartons,
  type WbExternalLine, type WbExternalResolvedLine,
  type WbExternalShipment, type WbExternalShipmentSummary,
} from "../shared/wb-external-shipment";
import { json } from "./api";
import { catalogCartonCapacity, findCatalogAliases, selectableCatalog } from "./catalog-store";
import type { SqlStore, Statement } from "./database";

const stores = [1, 2] as const;
const table = "av2_wb_external_shipments";
const fields = "id,store,destination,status,revision,created_at,updated_at,lines,cartons";
const draftConflict = "Подготовка уже изменилась. Откройте её заново.";
const shipmentId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const maxRequestBytes = 1_500_000;

type ShipmentRow = Omit<WbExternalShipment, "lines" | "cartons"> & { lines: string; cartons: string };

// Existing ZZZ installations can roll forward without migrating their working data.
// Keep this additive schema in sync with drizzle/0034_wb_external_shipments.sql.
const schema: Statement[] = [
  { sql: `create table if not exists ${table} (
    id text primary key not null,
    store integer not null,
    destination text not null,
    status text not null check(status in ('draft','mapped')),
    revision integer not null,
    created_at text not null,
    updated_at text not null,
    created_by text not null,
    updated_by text not null,
    lines text not null,
    cartons text not null
  )`, args: [] },
  { sql: `create index if not exists av2_wb_external_shipments_date on ${table}(updated_at,id)`, args: [] },
];

function fromRow(row: ShipmentRow): WbExternalShipment {
  return { ...row, lines: JSON.parse(row.lines), cartons: JSON.parse(row.cartons) };
}

function revisionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

async function resolveLines(store: SqlStore, shop: number, lines: WbExternalLine[]): Promise<WbExternalResolvedLine[]> {
  const found = await findCatalogAliases(store, "WB", lines.map(({ sku }) => sku), String(shop));
  const cards = new Map<string, { card: ManagedProduct; primary: boolean }[]>();
  for (const match of found) {
    const card = JSON.parse(match.data) as ManagedProduct;
    if (card.retiredIdentity || card.market !== "WB" || card.store !== String(shop)) continue;
    const candidates = cards.get(match.sku) ?? [];
    candidates.push({ card, primary: Boolean(match.isPrimary) });
    cards.set(match.sku, candidates);
  }
  const resolved = lines.map((line): WbExternalResolvedLine => {
    const matches = cards.get(line.sku) ?? [];
    const exact = matches.filter(({ primary }) => primary);
    const distinct = new Map((exact.length ? exact : matches).map(({ card }) => [card.id, card]));
    const missing = { ...line, title: null, barcode: null, capacity: null };
    if (!distinct.size) return { ...missing, issue: "Артикул не найден в справочнике выбранного магазина WB." };
    if (distinct.size > 1) return { ...missing, issue: "В справочнике найдено несколько карточек этого артикула." };
    const card = distinct.values().next().value!;
    const barcode = card.barcode.trim();
    const common = { ...line, title: card.name || null, capacity: catalogCartonCapacity(card) };
    if (card.issues.includes("Расхождение строк: barcode"))
      return { ...common, barcode: null, issue: "У карточки расходятся баркоды в справочнике." };
    if (!barcode || barcode.length > 128 || /[\s\p{Cc}]/u.test(barcode) || spreadsheetError(barcode))
      return { ...common, barcode: null, issue: "Укажите действительный баркод WB в карточке товара." };
    return { ...common, barcode, issue: null };
  });
  const counts = new Map<string, number>();
  for (const { barcode } of resolved) if (barcode) counts.set(barcode, (counts.get(barcode) ?? 0) + 1);
  if (!counts.size) return resolved;
  const duplicates = await store.all<{ barcode: string }>(`
    select json_extract(data,'$.barcode') barcode from ${selectableCatalog}
    where import_id=(select active_catalog_id from av2_meta where id=1) and market='WB' and store=?
      and json_extract(data,'$.barcode') in (select value from json_each(?))
    group by barcode having count(distinct entry_id)>1`, [String(shop), JSON.stringify([...counts.keys()])]);
  for (const { barcode } of duplicates) counts.set(barcode, 2);
  return resolved.map((line) => line.barcode && (counts.get(line.barcode) ?? 0) > 1
    ? { ...line, barcode: null, issue: "Этот баркод связан с несколькими артикулами в выбранном магазине WB." }
    : line);
}

// Use the same code and QR semantics as the internal WB shipment. Drafts may be
// explored freely. Only confirmed external compositions participate in the claim.
const claimedCode = `with candidate as (
    select upper(json_extract(value,'$.code')) code,json_extract(value,'$.printCode') qr from json_each(?)
  ), claimed as (
    select json_extract(carton.value,'$.code') code,json_extract(carton.value,'$.printCode') qr
      from ${table} shipment join json_each(shipment.cartons) carton
      where shipment.status='mapped' and shipment.id<>? and json_array_length(carton.value,'$.items')>0
    union all
    select code.value code,json_extract(labels.payload,'$.printCodes[' || code.key || ']') qr
      from av2_exports labels join json_each(labels.payload,'$.codes') code where labels.kind='wb-labels'
  ) select claimed.code from claimed join candidate wanted
    on upper(claimed.code)=wanted.code or claimed.qr=wanted.qr limit 1`;

export function wbExternalShipments(store: SqlStore) {
  async function hasTable() {
    const [row] = await store.all<{ name: string }>("select name from sqlite_schema where type='table' and name=?", [table]);
    return Boolean(row);
  }

  async function find(id: string) {
    const [row] = await store.all<ShipmentRow>(`select ${fields} from ${table} where id=?`, [id]);
    return row ? fromRow(row) : null;
  }

  async function list() {
    const shipments = await hasTable() ? await store.all<WbExternalShipmentSummary>(`
      select id,store,destination,status,revision,created_at,updated_at,
        json_array_length(lines) line_count,
        (select count(*) from json_each(cartons) where status='draft' or json_array_length(value,'$.items')>0) carton_count,
        (select sum(json_extract(value,'$.qty')) from json_each(lines)) unit_count
      from ${table} order by updated_at desc,id desc`) : [];
    return json({ shipments, stores });
  }

  async function create(actor: string, input: Record<string, unknown>) {
    const { id, store: shop } = input;
    const destination = typeof input.destination === "string" ? input.destination.trim() : "";
    if (typeof id !== "string" || !shipmentId.test(id))
      return json({ error: "Укажите корректный номер подготовки." }, 400);
    if (shop !== 1 && shop !== 2) return json({ error: "Выберите магазин WB." }, 400);
    if (!destination || destination.length > 160 || /\p{Cc}/u.test(destination))
      return json({ error: "Укажите направление отгрузки (до 160 символов)." }, 400);
    const lines = normalizeWbExternalLines(input.lines);
    if (!(await hasTable())) await store.batch(schema);
    // The request id also protects against a browser retry after losing the response.
    const existing = await find(id);
    if (existing) return repeatCreate(existing, shop, destination, lines);
    const resolved = await resolveLines(store, shop, lines);
    const now = new Date().toISOString();
    const [row] = await store.all<ShipmentRow>(`
      insert into ${table} (id,store,destination,status,revision,created_at,updated_at,created_by,updated_by,lines,cartons)
      values(?,?,?,'draft',1,?,?,?,?,?,'[]') on conflict(id) do nothing returning ${fields}
    `, [id, shop, destination, now, now, actor, actor, JSON.stringify(resolved)]);
    if (row) return json(fromRow(row));
    return repeatCreate((await find(id))!, shop, destination, lines);
  }

  function repeatCreate(shipment: WbExternalShipment, shop: number, destination: string, lines: WbExternalLine[]) {
    const accepted = shipment.lines.map(({ sku, qty }) => ({ sku, qty }));
    return shipment.store === shop && shipment.destination === destination && JSON.stringify(accepted) === JSON.stringify(lines)
      ? json(shipment)
      : json({ error: "Номер подготовки уже занят. Создайте новую подготовку." }, 409);
  }

  async function refresh(shipment: WbExternalShipment, revision: number, actor: string) {
    if (shipment.status !== "draft" || shipment.revision !== revision) return json({ error: draftConflict }, 409);
    const lines = await resolveLines(store, shipment.store, shipment.lines.map(({ sku, qty }) => ({ sku, qty })));
    const previousBarcodes = new Map(shipment.lines.map(({ sku, barcode }) => [sku, barcode]));
    const changed = new Set(lines.filter(({ sku, barcode }) => barcode !== previousBarcodes.get(sku)).map(({ sku }) => sku));
    if (shipment.cartons.some(({ items }) => items.some(({ sku }) => changed.has(sku)))) {
      return json({ error: "Баркоды товаров, уже разложенных по коробам, изменились. Удалите их из раскладки, сохраните черновик и повторите сверку. Затем скачайте новый файл товаров для WB." }, 409);
    }
    const [row] = await store.all<ShipmentRow>(`
      update ${table} set lines=?,updated_at=?,updated_by=?,revision=revision+1
      where id=? and status='draft' and revision=? returning ${fields}
    `, [JSON.stringify(lines), new Date().toISOString(), actor, shipment.id, revision]);
    return row ? json(fromRow(row)) : json({ error: draftConflict }, 409);
  }

  async function save(shipment: WbExternalShipment, revision: number, actor: string, cartonInput: unknown, confirm: boolean) {
    const cartons = validateWbExternalCartons(shipment.lines, cartonInput, confirm);
    const status = confirm ? "mapped" : "draft";
    const encoded = JSON.stringify(cartons);
    if (shipment.status !== "draft" || shipment.revision !== revision) {
      if (shipment.revision === revision + 1 && shipment.status === status && JSON.stringify(shipment.cartons) === encoded)
        return json(shipment);
      return json({ error: draftConflict }, 409);
    }
    const codes = JSON.stringify(cartons.filter(({ items }) => items.length).map(({ code, printCode }) => ({ code, printCode })));
    // The claim check is in the update, so simultaneous confirmations cannot
    // claim a carton in two external preparations.
    const claimArgs = confirm ? [codes, shipment.id] : [];
    const [row] = await store.all<ShipmentRow>(`
      update ${table} set cartons=?,status=?,updated_at=?,updated_by=?,revision=revision+1
      where id=? and status='draft' and revision=? ${confirm ? `and not exists(${claimedCode})` : ""}
      returning ${fields}
    `, [encoded, status, new Date().toISOString(), actor, shipment.id, revision, ...claimArgs]);
    if (row) return json(fromRow(row));
    const current = await find(shipment.id);
    if (current?.revision === revision + 1 && current.status === status && JSON.stringify(current.cartons) === encoded)
      return json(current);
    if (confirm && current?.revision === revision) {
      const [claimed] = await store.all<{ code: string }>(claimedCode, claimArgs);
      if (claimed) return json({ error: `ШК короба ${claimed.code} или его QR уже сохранён в другой отгрузке WB.` }, 409);
    }
    return json({ error: draftConflict }, 409);
  }

  return async (request: Request, actor: string): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const [, id, action] = pathname.slice("/api/wb/external-shipments".length).split("/");
    if (id !== undefined && !shipmentId.test(id)) return json({ error: "Проверьте номер подготовки." }, 400);
    if ((action !== undefined && action !== "refresh") || pathname.split("/").length > 6)
      return json({ error: "Страница не найдена." }, 404);
    if (request.method === "GET" && !action) {
      if (!id) return list();
      const shipment = await hasTable() ? await find(id) : null;
      return shipment ? json(shipment) : json({ error: "Подготовка не найдена." }, 404);
    }
    if (request.method !== "POST") return json({ error: "Этот метод запроса недоступен." }, 405);
    if (request.headers.get("sec-fetch-site") === "cross-site")
      return json({ error: "Недопустимый источник запроса." }, 403);
    if (!/^application\/json(?:\s*;|$)/iu.test(request.headers.get("content-type") ?? ""))
      return json({ error: "Ожидается JSON." }, 415);
    if (Number(request.headers.get("content-length")) > maxRequestBytes)
      return json({ error: "Слишком много строк. Разделите подготовку на части." }, 413);
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > maxRequestBytes)
      return json({ error: "Слишком много строк. Разделите подготовку на части." }, 413);
    let input: Record<string, unknown>;
    try { input = JSON.parse(raw); }
    catch { return json({ error: "Проверьте формат запроса." }, 400); }
    if (!input || typeof input !== "object" || Array.isArray(input))
      return json({ error: "Проверьте формат запроса." }, 400);
    if (!id) return create(actor, input);
    if (!revisionNumber(input.revision)) return json({ error: "Откройте подготовку заново." }, 400);
    const shipment = await hasTable() ? await find(id) : null;
    if (!shipment) return json({ error: "Подготовка не найдена." }, 404);
    if (action === "refresh") return refresh(shipment, input.revision, actor);
    if (typeof input.confirm !== "boolean") return json({ error: "Укажите, нужно ли подтвердить состав коробов." }, 400);
    return save(shipment, input.revision, actor, input.cartons, input.confirm);
  };
}
