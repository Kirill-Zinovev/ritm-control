import type { ManagedProduct } from "../shared/catalog-editor";
import { catalogKey, spreadsheetError } from "../shared/catalog";
import type { Market } from "../shared/model";
import { ozonArticle } from "../shared/ozon-shipment";
import {
  normalizeWbExternalLines, validateOzonExternalCartons, validateWbExternalCartons,
  type WbExternalLine, type WbExternalResolvedLine,
  type WbExternalShipment, type WbExternalShipmentSummary,
} from "../shared/wb-external-shipment";
import { json } from "./api";
import { catalogCartonCapacity, findCatalogAliases, selectableCatalog } from "./catalog-store";
import type { FileStore } from "./catalog-api";
import type { SqlStore, Statement } from "./database";
import { externalShipmentTables, hasExternalShipmentTable, marketplaceLabelClaim } from "./marketplace-label-claims";
import { ozonExternalTemplate } from "./ozon-external-template";

const stores = [1, 2] as const;
const baseFields = "id,store,destination,status,revision,created_at,updated_at,lines,cartons";
const draftConflict = "Подготовка уже изменилась. Откройте её заново.";
const missingShipment = "Подготовка не найдена.";
const removalTable = "av2_wb_external_shipment_removals";
const shipmentId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const maxRequestBytes = 1_500_000;

type ShipmentRow = Omit<WbExternalShipment, "lines" | "cartons" | "extended"> & { lines: string; cartons: string; extended?: number };
type SummaryRow = Omit<WbExternalShipmentSummary, "extended"> & { extended?: number };

// Existing ZZZ installations can roll forward without migrating their working data.
// Keep this additive schema in sync with the external shipments migrations.
function shipmentSchema(market: Market): Statement[] {
  const table = externalShipmentTables[market];
  return [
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
    cartons text not null${market === "OZON" ? ", extended integer not null default 0 check(extended in (0,1))" : ""}
    )`, args: [] },
    { sql: `create index if not exists ${table}_date on ${table}(updated_at,id)`, args: [] },
  ];
}

function fromRow(row: ShipmentRow): WbExternalShipment {
  const { extended, ...shipment } = row;
  return {
    ...shipment, lines: JSON.parse(row.lines), cartons: JSON.parse(row.cartons),
    ...(extended === undefined ? {} : { extended: Boolean(extended) }),
  };
}

function revisionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function articleKeys(market: Market, sku: string) {
  if (market === "WB") return [sku];
  const suffixed = catalogKey(ozonArticle(sku));
  return [...new Set([sku, suffixed, suffixed.slice(0, -4)])];
}

function sourceLines(lines: WbExternalLine[]): WbExternalLine[] {
  return lines.map(({ sku, qty, expiry, zone }) => ({
    sku, qty, ...(expiry ? { expiry } : {}), ...(zone ? { zone } : {}),
  }));
}

async function resolveLines(store: SqlStore, market: Market, shop: number, lines: WbExternalLine[]): Promise<WbExternalResolvedLine[]> {
  const name = market === "WB" ? "WB" : "Ozon";
  const found = await findCatalogAliases(store, market, [...new Set(lines.flatMap(({ sku }) => articleKeys(market, sku)))], String(shop));
  const cards = new Map<string, { card: ManagedProduct; primary: boolean }[]>();
  for (const match of found) {
    const card = JSON.parse(match.data) as ManagedProduct;
    if (card.retiredIdentity || card.market !== market || card.store !== String(shop)) continue;
    const candidates = cards.get(match.sku) ?? [];
    candidates.push({ card, primary: Boolean(match.isPrimary) });
    cards.set(match.sku, candidates);
  }
  const resolved = lines.map((line): WbExternalResolvedLine => {
    const matches = articleKeys(market, line.sku).flatMap((key) => cards.get(key) ?? []);
    const exact = matches.filter(({ primary }) => primary);
    const distinct = new Map((exact.length ? exact : matches).map(({ card }) => [card.id, card]));
    const missing = { ...line, title: null, barcode: null, capacity: null };
    if (!distinct.size) return { ...missing, issue: `Артикул не найден в справочнике выбранного магазина ${name}.` };
    if (distinct.size > 1) return { ...missing, issue: "В справочнике найдено несколько карточек этого артикула." };
    const card = distinct.values().next().value!;
    const barcode = card.barcode.trim();
    const common = {
      ...line, title: card.name || null, capacity: catalogCartonCapacity(card),
      ...(market === "OZON" ? { sellerSku: card.sku.trim() } : {}),
    };
    if (card.issues.includes("Расхождение строк: barcode"))
      return { ...common, barcode: null, issue: "У карточки расходятся баркоды в справочнике." };
    if (!barcode || barcode.length > 128 || /[\s\p{Cc}]/u.test(barcode) || spreadsheetError(barcode))
      return { ...common, barcode: null, issue: `Укажите действительный ${market === "WB" ? "баркод WB" : "штрихкод Ozon"} в карточке товара.` };
    return { ...common, barcode, issue: null };
  });
  const counts = new Map<string, number>();
  for (const { barcode } of resolved) if (barcode) counts.set(barcode, (counts.get(barcode) ?? 0) + 1);
  if (!counts.size) return resolved;
  const duplicates = await store.all<{ barcode: string }>(`
    select json_extract(data,'$.barcode') barcode from ${selectableCatalog}
    where import_id=(select active_catalog_id from av2_meta where id=1) and market=? and store=?
      and json_extract(data,'$.barcode') in (select value from json_each(?))
    group by barcode having count(distinct entry_id)>1`, [market, String(shop), JSON.stringify([...counts.keys()])]);
  for (const { barcode } of duplicates) counts.set(barcode, 2);
  return resolved.map((line) => line.barcode && (counts.get(line.barcode) ?? 0) > 1
    ? { ...line, barcode: null, issue: `Этот ${market === "WB" ? "баркод" : "штрихкод"} связан с несколькими артикулами в выбранном магазине ${name}.` }
    : line);
}

export function externalMarketplaceShipments(store: SqlStore, market: Market) {
  const isOzon = market === "OZON";
  const name = isOzon ? "Ozon" : "WB";
  const table = externalShipmentTables[market];
  const fields = baseFields + (isOzon ? ",extended" : "");
  const claimedCode = marketplaceLabelClaim(market, "external", true);
  const hasTable = () => hasExternalShipmentTable(store, market);
  const hasRemovals = async () => (await store.all(
    "select name from sqlite_schema where type='table' and name=?", [removalTable],
  )).length > 0;

  async function visibleShipment() {
    return !isOzon && await hasRemovals()
      ? `not exists(select 1 from ${removalTable} where shipment_id=shipment.id)`
      : "1";
  }

  async function find(id: string) {
    const [row] = await store.all<ShipmentRow>(`select ${fields} from ${table} shipment where id=? and ${await visibleShipment()}`, [id]);
    return row ? fromRow(row) : null;
  }

  async function list() {
    const rows = await hasTable() ? await store.all<SummaryRow>(`
      select id,store,destination,status,revision,created_at,updated_at${isOzon ? ",extended" : ""},
        json_array_length(lines) line_count,
        (select count(*) from json_each(cartons) where status='draft' or json_array_length(value,'$.items')>0) carton_count,
        (select sum(json_extract(value,'$.qty')) from json_each(lines)) unit_count
      from ${table} shipment where ${await visibleShipment()} order by updated_at desc,id desc`) : [];
    const shipments = rows.map(({ extended, ...summary }) => ({
      ...summary, ...(extended === undefined ? {} : { extended: Boolean(extended) }),
    }));
    return json({ shipments, stores });
  }

  async function create(actor: string, input: Record<string, unknown>) {
    const { id, store: shop } = input;
    const destination = typeof input.destination === "string" ? input.destination.trim() : "";
    if (typeof id !== "string" || !shipmentId.test(id))
      return json({ error: "Укажите корректный номер подготовки." }, 400);
    if (shop !== 1 && shop !== 2) return json({ error: `Выберите магазин ${name}.` }, 400);
    if (!destination || destination.length > 160 || /\p{Cc}/u.test(destination))
      return json({ error: "Укажите направление отгрузки (до 160 символов)." }, 400);
    if (isOzon && input.extended !== undefined && typeof input.extended !== "boolean")
      return json({ error: "Проверьте, включён ли увеличенный лимит коробок в заявке Ozon." }, 400);
    const extended = isOzon && input.extended === true;
    const lines = normalizeWbExternalLines(input.lines, market);
    if (!(await hasTable())) await store.batch(shipmentSchema(market));
    // The request id also protects against a browser retry after losing the response.
    const existing = await find(id);
    if (existing) return repeatCreate(existing, shop, destination, lines, extended);
    const resolved = await resolveLines(store, market, shop, lines);
    const now = new Date().toISOString();
    const [row] = await store.all<ShipmentRow>(`
      insert into ${table} (id,store,destination,status,revision,created_at,updated_at,created_by,updated_by,lines,cartons${isOzon ? ",extended" : ""})
      values(?,?,?,'draft',1,?,?,?,?,?,'[]'${isOzon ? ",?" : ""}) on conflict(id) do nothing returning ${fields}
    `, [id, shop, destination, now, now, actor, actor, JSON.stringify(resolved), ...(isOzon ? [Number(extended)] : [])]);
    if (row) return json(fromRow(row));
    const saved = await find(id);
    return saved ? repeatCreate(saved, shop, destination, lines, extended)
      : json({ error: "Номер подготовки уже занят. Создайте новую подготовку." }, 409);
  }

  function repeatCreate(shipment: WbExternalShipment, shop: number, destination: string, lines: WbExternalLine[], extended: boolean) {
    const sameLines = JSON.stringify(sourceLines(shipment.lines)) === JSON.stringify(sourceLines(lines));
    return shipment.store === shop && shipment.destination === destination && Boolean(shipment.extended) === extended && sameLines
      ? json(shipment)
      : json({ error: "Номер подготовки уже занят. Создайте новую подготовку." }, 409);
  }

  async function remove(id: string, revision: number, actor: string) {
    if (!await hasTable()) return json({ error: missingShipment }, 404);
    // Keep saved WB identifiers reserved by retaining the shipment and its cartons.
    // Advance the shipment revision in the same transaction to reject concurrent edits.
    const statements: Statement[] = [];
    if (!await hasRemovals()) statements.push({
      sql: `create table if not exists ${removalTable} (
        shipment_id text primary key not null, shipment_revision integer not null,
        removed_at text not null, removed_by text not null
      )`, args: [],
    });
    await store.batch([
      ...statements,
      { sql: `insert into ${removalTable}(shipment_id,shipment_revision,removed_at,removed_by)
          select id,revision,?,? from ${table} where id=? and revision=? on conflict(shipment_id) do nothing`,
        args: [new Date().toISOString(), actor, id, revision] },
      { sql: `update ${table} set revision=revision+1 where id=? and revision=? and changes()>0`, args: [id, revision] },
    ]);
    const [removal] = await store.all<{ shipmentRevision: number }>(
      `select shipment_revision from ${removalTable} where shipment_id=?`, [id]);
    if (removal?.shipmentRevision === revision) return json({ id });
    return !removal && await find(id) ? json({ error: draftConflict }, 409) : json({ error: missingShipment }, 404);
  }

  async function refresh(shipment: WbExternalShipment, revision: number, actor: string) {
    if (shipment.status !== "draft" || shipment.revision !== revision) return json({ error: draftConflict }, 409);
    const lines = await resolveLines(store, market, shipment.store, sourceLines(shipment.lines));
    const before = new Map(shipment.lines.map((line) => [line.sku, line]));
    const changed = new Set(lines.filter(({ sku, barcode, sellerSku }) => {
      const previous = before.get(sku);
      return previous?.barcode !== barcode || previous?.sellerSku !== sellerSku;
    }).map(({ sku }) => sku));
    if (shipment.cartons.some(({ items }) => items.some(({ sku }) => changed.has(sku)))) {
      const values = isOzon ? "Штрихкоды или артикулы товаров" : "Баркоды товаров";
      return json({ error: `${values}, уже разложенных по коробам, изменились. Удалите их из раскладки, сохраните черновик и повторите сверку. Затем скачайте новый файл товаров для ${name}.` }, 409);
    }
    const [row] = await store.all<ShipmentRow>(`
      update ${table} set lines=?,updated_at=?,updated_by=?,revision=revision+1
      where id=? and status='draft' and revision=? returning ${fields}
    `, [JSON.stringify(lines), new Date().toISOString(), actor, shipment.id, revision]);
    return row ? json(fromRow(row)) : json({ error: draftConflict }, 409);
  }

  async function save(shipment: WbExternalShipment, revision: number, actor: string, cartonInput: unknown, confirm: boolean) {
    const cartons = isOzon
      ? validateOzonExternalCartons(shipment.lines, cartonInput, confirm, shipment.extended ?? false)
      : validateWbExternalCartons(shipment.lines, cartonInput, confirm);
    const status = confirm ? "mapped" : "draft";
    const encoded = JSON.stringify(cartons);
    if (shipment.status !== "draft" || shipment.revision !== revision) {
      if (shipment.revision === revision + 1 && shipment.status === status && JSON.stringify(shipment.cartons) === encoded)
        return json(shipment);
      return json({ error: draftConflict }, 409);
    }
    const usedCodes = cartons.filter(({ items, codeKind }) => items.length && (!isOzon || codeKind === "barcode"));
    const codes = JSON.stringify(usedCodes.map(({ code, printCode }) => ({ code, printCode })));
    const claimArgs = confirm && usedCodes.length ? [codes, shipment.id] : [];
    const sql = `
      update ${table} set cartons=?,status=?,updated_at=?,updated_by=?,revision=revision+1
      where id=? and status='draft' and revision=? ${claimArgs.length ? `and not exists(${claimedCode})` : ""}
    `;
    const args = [encoded, status, new Date().toISOString(), actor, shipment.id, revision, ...claimArgs];
    if (claimArgs.length) {
      // Share the regular command revision guard. If its plan read the labels
      // before this confirmation committed, the command must read them again.
      // A refused or repeated confirmation leaves the shared revision intact.
      await store.batch([
        { sql, args },
        { sql: "update av2_meta set revision=revision+1 where id=1 and changes()>0", args: [] },
      ]);
    } else {
      const [row] = await store.all<ShipmentRow>(sql + ` returning ${fields}`, args);
      if (row) return json(fromRow(row));
    }
    const current = await find(shipment.id);
    if (current?.revision === revision + 1 && current.status === status && JSON.stringify(current.cartons) === encoded)
      return json(current);
    if (claimArgs.length && current?.revision === revision) {
      const [claimed] = await store.all<{ code: string }>(claimedCode, claimArgs);
      if (claimed) {
        const label = isOzon ? `Штрихкод грузоместа ${claimed.code}` : `ШК короба ${claimed.code} или его QR`;
        return json({ error: `${label} уже сохранён в другой отгрузке ${name}.` }, 409);
      }
    }
    return json({ error: draftConflict }, 409);
  }

  return async (request: Request, actor: string, files?: FileStore): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const segments = pathname.split("/");
    const id = segments[4];
    const action = segments[5];
    if (id !== undefined && !shipmentId.test(id)) return json({ error: "Проверьте номер подготовки." }, 400);
    if ((action !== undefined && action !== "refresh" && action !== (isOzon ? "template" : "remove")) || segments.length > 6)
      return json({ error: "Страница не найдена." }, 404);
    if (action === "template" && id) {
      const shipment = await hasTable() ? await find(id) : null;
      return shipment ? ozonExternalTemplate(request, shipment, files) : json({ error: missingShipment }, 404);
    }
    if (request.method === "GET" && !action) {
      if (!id) return list();
      const shipment = await hasTable() ? await find(id) : null;
      return shipment ? json(shipment) : json({ error: missingShipment }, 404);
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
    if (action === "remove") return remove(id, input.revision, actor);
    const shipment = await hasTable() ? await find(id) : null;
    if (!shipment) return json({ error: missingShipment }, 404);
    if (action === "refresh") return refresh(shipment, input.revision, actor);
    if (typeof input.confirm !== "boolean") return json({ error: "Укажите, нужно ли подтвердить состав коробов." }, 400);
    return save(shipment, input.revision, actor, input.cartons, input.confirm);
  };
}
