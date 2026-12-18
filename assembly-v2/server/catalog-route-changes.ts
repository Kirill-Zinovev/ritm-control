import { json } from "./api";
import type { SqlStore } from "./database";
import { ritmShipmentId } from "../shared/ritm";
import { activeCatalogRouteHold } from "./catalog-route-hold-sql";
import { catalogRouteReapplyKind, readCatalogRouteReceipt } from "./catalog-route-review";
import { effectiveCatalogData, selectableCatalog } from "./catalog-store";

type Route = {
  id: string;
  market: "OZON" | "WB";
  store: string;
  article: string;
  machine: string;
  printExtension: string;
};
type CatalogAudit = {
  seq: number;
  id: string;
  kind: string;
  entityId: string;
  createdAt: string;
  beforeJson: string;
  afterJson: string;
  evidence: string | null;
  currentJson: string | null;
  currentRevision: number | null;
};
type Cursor = { seq: number; id: string };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function bounded(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value === value.trim() && value.length >= min &&
    value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

function route(value: Record<string, unknown> | null): Route | null {
  if (!value || value.retiredIdentity === true) return null;
  const { id, market, store, sku, machine, printExtension = "" } = value;
  if (!bounded(id, 1, 1500) || (market !== "OZON" && market !== "WB") ||
    !bounded(store, 1, 100) || !bounded(sku, 1, 300) ||
    !bounded(machine, 0, 4000) || !bounded(printExtension, 0, 32)) return null;
  return { id, market, store, article: sku, machine, printExtension };
}

function sameIdentity(left: Route, right: Route): boolean {
  return left.id === right.id && left.market === right.market &&
    left.store === right.store && left.article === right.article;
}

function sameRouting(left: Route, right: Route): boolean {
  const key = (value: string) => value.normalize("NFC").toLocaleUpperCase("ru-RU");
  return key(left.machine) === key(right.machine) &&
    key(left.printExtension) === key(right.printExtension);
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readCursor(value: string): Cursor | null {
  const [, sequence, id] = /^v1:([1-9]\d{0,15}):([a-f0-9-]{36})$/i.exec(value) ?? [];
  const seq = Number(sequence);
  return positiveInt(seq) && uuid.test(id ?? "") ? { seq, id } : null;
}

function change(row: CatalogAudit) {
  const reapply = row.kind === catalogRouteReapplyKind;
  const before = route(parseRecord(row.beforeJson));
  const saved = parseRecord(row.afterJson);
  const after = route(saved);
  const currentRecord = parseRecord(row.currentJson);
  const current = route(currentRecord);
  const revision = saved?.editRevision;
  const currentRevision = reapply ? currentRecord?.editRevision ?? 0 : row.currentRevision;
  if (!before || !after || !current || !sameIdentity(before, after) ||
    !sameIdentity(after, current) || !sameRouting(after, current) ||
    !(positiveInt(revision) || reapply && revision === 0) ||
    row.entityId !== after.id + ":" + revision + (reapply ? ":" + row.id : "") ||
    (reapply ? currentRevision !== revision : sameRouting(before, after) ||
      !positiveInt(currentRevision) || currentRevision < revision || currentRecord?.editRevision !== currentRevision) ||
    !uuid.test(row.id) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.createdAt) ||
    !Number.isFinite(Date.parse(row.createdAt))) return null;
  const routeConfirmation = readCatalogRouteReceipt(row.evidence);
  if (reapply && (!routeConfirmation?.choices.length || sameRouting(before, after) &&
      routeConfirmation.choices.every(choice => choice.from === choice.to && choice.quantity === choice.originalQuantity))) return null;
  return { id: row.id, createdAt: row.createdAt, revision, currentRevision, before, after, ...(reapply && { reapply: true }),
    ...(routeConfirmation && { routeConfirmation }) };
}

export async function catalogRouteChanges(request: Request, store: SqlStore): Promise<Response> {
  if (new URL(request.url).search || request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
    return json({ error: "Укажите курсор и размер страницы в JSON." }, 400);
  const raw = await request.text();
  if (raw.length > 1024) return json({ error: "Слишком большой запрос." }, 413);
  const input = parseRecord(raw);
  if (!input || Object.keys(input).some(key => key !== "cursor" && key !== "limit") ||
    !(input.cursor === null || bounded(input.cursor, 1, 128))) {
    return json({ error: "Некорректный курсор правок справочника." }, 400);
  }
  const cursor = typeof input.cursor === "string" ? readCursor(input.cursor) : null;
  if (input.cursor !== null && !cursor)
    return json({ error: "Некорректный курсор правок справочника." }, 400);
  const limit = input.limit === undefined ? 50 : input.limit;
  if (!positiveInt(limit) || limit > 100)
    return json({ error: "Размер страницы должен быть от 1 до 100." }, 400);
  // Pair the append order with the immutable audit ID so a restore that
  // reassigns SQLite rowids cannot quietly skip changes.
  const rows = await store.all<CatalogAudit & { cursorValid: number }>(`
    with anchor as (
      select (? = 0 or exists(
        select 1 from av2_quality_repairs where rowid=? and id=? and kind in ('catalog.edit','${catalogRouteReapplyKind}')
      )) as valid
    ), page as (
      select rowid as seq,id,kind,entity_id,created_at,"before","after",evidence from av2_quality_repairs
      where kind in ('catalog.edit','${catalogRouteReapplyKind}') and rowid>? order by rowid limit ?
    )
    select anchor.valid as cursor_valid,page.seq,page.id,page.kind,page.entity_id,page.created_at,
      page."before" as before_json,page."after" as after_json,page.evidence,
      case when page.kind='${catalogRouteReapplyKind}' then (
        select ${effectiveCatalogData()} from ${selectableCatalog} e
        where e.import_id=(select active_catalog_id from av2_meta where id=1)
          and e.import_id=json_extract(page."after",'$.importId') and e.entry_id=json_extract(page."after",'$.id')
      ) else product.data end as current_json,product.revision as current_revision
    from anchor left join page on anchor.valid=1
    left join av2_catalog_products product on product.entry_id=case
      when page.kind='catalog.edit' and json_valid(page."after") then json_extract(page."after",'$.id') end
    order by page.seq`, [cursor?.seq ?? 0, cursor?.seq ?? 0, cursor?.id ?? "", cursor?.seq ?? 0, limit + 1]);
  if (rows[0]?.cursorValid !== 1) {
    return json({ error: "Курсор правок больше не соответствует локальной базе.", code: "CATALOG_ROUTE_CURSOR_STALE" }, 409);
  }
  const validRows = rows.filter(row => positiveInt(row.seq));
  const page = validRows.slice(0, limit);
  const last = page.at(-1);
  return json({
    ok: true,
    changes: page.map(change).filter(value => value !== null),
    nextCursor: last ? `v1:${last.seq}:${last.id}` : input.cursor,
    hasMore: validRows.length > limit,
  });
}

type ProbeRow = {
  revision: number;
  id: string | null;
  sku: string;
  market: string;
  store: string;
  plan: number;
  department: string;
  cutOperation: string;
  sourceActive: number;
  supplyActive: number;
  ready: number;
  packed: number;
  boxed: number;
  cut: number;
  assemblyCut: number;
  workRecords: number;
  allocationRecords: number;
  warehouseReceipts: number;
  activeCartonCount: number;
  dispatchRecords: number;
  heldJson: string | null;
};

async function readCatalogRouteProof(store: SqlStore, shipmentId: string, externalId: string) {
  const found = await store.all<ProbeRow>(`
    with scope as materialized (
      select p.id,p.sku,p.plan,p.department,p.cut_operation,p.source_active,p.ready,
        s.market,s.store,s.source_active supply_active
      from av2_positions p join av2_supplies s on s.id=p.supply_id
      where s.origin_shipment_id=? and p.external_id=? and s.is_demo=0
      limit 2
    ), revision as (select coalesce((select revision from av2_meta where id=1),0) revision)
    select revision.revision,p.*,coalesce(t.packing,0) packed,coalesce(t.boxed,0) boxed,
      coalesce(t.cut,0) cut,coalesce(t.assembly,0) assembly_cut,
      (select count(*) from av2_work where position_id=p.id) work_records,
      (select count(*) from av2_all_allocations where position_id=p.id) allocation_records,
      (select count(*) from av2_warehouse_receipts where position_id=p.id) warehouse_receipts,
      (select count(distinct carton_id) from av2_all_allocations where position_id=p.id and removed_at is null) active_carton_count,
      (select count(*) from av2_dispatches d
        where d.market=p.market and d.store=p.store and (
          exists(select 1 from av2_all_allocations a join av2_production_cartons c on c.id=a.carton_id
            where a.position_id=p.id and c.dispatch_id=d.id)
          or exists(select 1 from json_each(case when json_valid(d.sent_payload) then d.sent_payload end,'$.cartons') box
            join json_each(case when box.type='object' then box.value end,'$.items') item
            where json_extract(case when item.type='object' then item.value end,'$.positionId')=p.id
              or (json_extract(case when item.type='object' then item.value end,'$.externalSupplyId')=?
                and json_extract(case when item.type='object' then item.value end,'$.externalPositionId')=?))
        )) dispatch_records,
      (${activeCatalogRouteHold("p.id")}) held_json
    from revision left join scope p on 1 left join av2_position_totals t on t.position_id=p.id`,
    [shipmentId, externalId, shipmentId, externalId]);
  const revision = found[0].revision;
  const rows = found.filter(row => row.id !== null);
  if (rows.length !== 1) return {
    ok: true, matched: false, safe: false, hasWork: null,
    reason: rows.length ? "ambiguous" : "missing", revision, position: null, hold: null,
  };
  const { id, sku, market, store: storeNumber, plan, department, cutOperation, ready, packed, boxed,
    cut, assemblyCut, workRecords, allocationRecords, warehouseReceipts, activeCartonCount, dispatchRecords } = rows[0];
  const active = rows[0].sourceActive === 1;
  const supplyActive = rows[0].supplyActive === 1;
  const hasWork = [packed, boxed, cut, assemblyCut, workRecords, allocationRecords, warehouseReceipts, dispatchRecords]
    .some(quantity => quantity !== 0);
  const scoped = (market === "OZON" || market === "WB") && /^[1-9]\d*$/.test(storeNumber) &&
    positiveInt(plan) && bounded(sku, 1, 300) && bounded(department, 1, 100);
  const safe = active && supplyActive && scoped && !hasWork;
  const moveId = parseRecord(rows[0].heldJson)?.moveId;
  return {
    ok: true, matched: true, safe, hasWork,
    reason: !active || !supplyActive ? "inactive" : !scoped ? "scope-unverified" : hasWork ? "has-work" : "eligible",
    revision,
    hold: typeof moveId === "string" ? { moveId, state: "held" as const } : null,
    position: {
      id, supplyId: shipmentId, positionId: externalId, sku, market, store: storeNumber, plan, department, cutOperation,
      active, supplyActive, ready: ready === 1, packed, boxed, cut, assemblyCut,
      sent: dispatchRecords ? null : 0, cartons: activeCartonCount ? null : [],
      workRecords, allocationRecords, warehouseReceipts, activeCartonCount, dispatchRecords,
    },
  };
}

function isSourcePosition(input: Record<string, unknown> | null):
    input is Record<string, unknown> & { shipmentId: string; externalId: string } {
  return !!input && bounded(input.shipmentId, 1, 100) && ritmShipmentId(input.shipmentId) &&
    bounded(input.externalId, 1, 1500) && input.externalId.startsWith(input.shipmentId + "|");
}

async function routeInput(request: Request): Promise<Record<string, unknown> | Response | null> {
  if (new URL(request.url).search || request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
    return json({ error: "Укажите поставку и исходный ID позиции в JSON." }, 400);
  const raw = await request.text();
  return raw.length > 4096 ? json({ error: "Слишком большой запрос." }, 413) : parseRecord(raw);
}

export async function catalogRouteProbe(request: Request, store: SqlStore): Promise<Response> {
  const input = await routeInput(request);
  if (input instanceof Response) return input;
  if (!isSourcePosition(input) || Object.keys(input).some(key => key !== "shipmentId" && key !== "externalId"))
    return json({ error: "Не подтверждены поставка и исходный ID позиции." }, 400);
  return json(await readCatalogRouteProof(store, input.shipmentId, input.externalId));
}

export async function catalogRouteHold(request: Request, store: SqlStore): Promise<Response> {
  const input = await routeInput(request);
  if (input instanceof Response) return input;
  if (!isSourcePosition(input) || Object.keys(input).some(key => !["shipmentId", "externalId", "action", "moveId", "requireInactive"].includes(key)) ||
    (input.action !== "hold" && input.action !== "release") || !bounded(input.moveId, 16, 150) ||
    !/^[a-zA-Z0-9._:-]+$/.test(input.moveId) ||
    (input.requireInactive !== undefined && (input.action !== "release" || input.requireInactive !== true)))
    return json({ error: "Не подтверждены позиция и операция переноса.", code: "CATALOG_ROUTE_HOLD_INPUT" }, 400);
  const { shipmentId, externalId, action, moveId, requireInactive } = input;
  const proof = await readCatalogRouteProof(store, shipmentId, externalId);
  const positionId = proof.position?.id;
  const abort = action === "release" && !requireInactive;
  if (!positionId && abort && !proof.matched && proof.reason === "missing")
    return json({ ...proof, hold: { moveId, state: "released" } });
  if (!positionId || (!abort && proof.hold && proof.hold.moveId !== moveId))
    return json({ ...proof, ok: false, code: "CATALOG_ROUTE_HOLD_CONFLICT" }, 409);

  const key = positionId + ":" + moveId;
  const [history] = await store.all<{ released: number; retired: number }>(`
    select exists(select 1 from av2_quality_repairs where kind='catalog.route.release' and entity_id=?) released,
      exists(select 1 from av2_quality_repairs where kind='catalog.route.retire' and entity_id=?) retired`, [key, key]);
  const ownsHold = proof.hold?.moveId === moveId;
  if (action === "hold") {
    if (history.released || history.retired || !proof.safe || (proof.hold && proof.position?.ready))
      return json({ ...proof, ok: false, code: "CATALOG_ROUTE_HOLD_INELIGIBLE" }, 409);
    if (proof.hold) return json(proof);
  } else {
    if (requireInactive && proof.position?.active !== false)
      return json({ ...proof, ok: false, code: "CATALOG_ROUTE_SOURCE_STILL_ACTIVE" }, 409);
    if (requireInactive && history.retired) return json({ ...proof, hold: { moveId, state: "retired" } });
    if (abort && history.retired)
      return json({ ...proof, ok: false, code: "CATALOG_ROUTE_HOLD_RETIRED" }, 409);
    if (abort && history.released)
      return json({ ...proof, hold: { moveId, state: "released" } });
    if (!ownsHold && !abort)
      return json({ ...proof, ok: false, code: "CATALOG_ROUTE_HOLD_CONFLICT" }, 409);
    if (ownsHold && (proof.hasWork || (!requireInactive && !proof.safe)))
      return json({ ...proof, ok: false, code: "CATALOG_ROUTE_HOLD_INELIGIBLE" }, 409);
  }

  const eventId = crypto.randomUUID();
  const state = action === "hold" ? "held" : requireInactive ? "retired" : "released";
  const kind = action === "hold" ? "catalog.route.hold" : requireInactive ? "catalog.route.retire" : "catalog.route.release";
  // An abort for an unheld intent marks only the audit, fencing a late hold
  // retry for that intent without touching the actual position or another hold.
  const modifyPosition = !abort || ownsHold;
  const latestSourceReady = `coalesce((
    select json_extract(item.value,'$.ready')=1
    from av2_supplies s, json_each(s.source_payload,'$.positions') item
    where s.id=av2_positions.supply_id and s.source_active=1
      and json_extract(item.value,'$.externalId')=av2_positions.external_id
  ),0)`;
  // The revision covers all work/allocations, including racing atomic entries.
  // All three SQLite statements commit together. Existing work/allocations
  // also recheck ready at commit, so only one operation can win.
  await store.batch([
    { sql: `insert into av2_quality_repairs(id,kind,entity_id,"before","after",evidence,actor,created_at)
      select ?,?,?,?,?,?,'ritm-service',? where (select revision from av2_meta where id=1)=?
      and exists(select 1 from av2_positions where id=? and source_active=?)`,
      args: [eventId, kind, key, JSON.stringify({ ready: proof.position?.ready }),
        JSON.stringify({ moveId, state }), JSON.stringify({ shipmentId, externalId }),
        new Date().toISOString(), proof.revision, positionId, proof.position?.active ? 1 : 0] },
    { sql: `update av2_positions set ready=${state === "released" ? latestSourceReady : "0"}
      where ?=1 and id=? and exists(select 1 from av2_quality_repairs where id=?)`,
      args: [modifyPosition ? 1 : 0, positionId, eventId] },
    { sql: `update av2_meta set revision=revision+1 where id=1
      and exists(select 1 from av2_quality_repairs where id=?)`, args: [eventId] },
  ]);
  const after = await readCatalogRouteProof(store, shipmentId, externalId);
  const [saved] = await store.all<{ id: string }>("select id from av2_quality_repairs where id=?", [eventId]);
  if (!saved) return json({ ...after, ok: false, code: "CATALOG_ROUTE_HOLD_RETRY" }, 409);
  if ((action === "hold" && (after.hold?.moveId !== moveId || after.position?.ready !== false)) ||
      (action === "release" && modifyPosition && after.hold) ||
      (requireInactive && (after.position?.active !== false || after.position.ready !== false)))
    return json({ ...after, ok: false, code: "CATALOG_ROUTE_HOLD_CONFLICT" }, 409);
  return json({ ...after, hold: { moveId, state } });
}
