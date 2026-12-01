import { CloudError, json, readBytes } from "./access.js";
import { callAssemblyV2 } from "./assemblyV2Transport.js";
import { localProductionEnabled } from "./localProduction.js";

const pageSize = 50;
const maxBytes = 4_000_000;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const bounded = (value, limit, required = true) => typeof value === "string" &&
  value.length <= limit && (!required || value.trim().length > 0);
const cursorValid = value => value === null || (bounded(value, 128) && !/[\u0000-\u0020\u007f]/u.test(value));

function catalogRecord(card) {
  if (!card || !["OZON", "WB"].includes(card.market) || !bounded(card.id, 1500) ||
      !bounded(card.store, 100) || !bounded(card.article, 300) ||
      !bounded(card.machine, 4000, false) || !bounded(card.printExtension, 32, false)) return null;
  const { id, market, store, article, machine, printExtension } = card;
  return { id, market, store, article, machine, printExtension };
}

function routeChange(change) {
  if (!change || typeof change.id !== "string" || !uuid.test(change.id) ||
      typeof change.createdAt !== "string" || !instant.test(change.createdAt) || !Number.isFinite(Date.parse(change.createdAt)) ||
      !Number.isSafeInteger(change.revision) || change.revision < 1 ||
      !Number.isSafeInteger(change.currentRevision) || change.currentRevision < change.revision) return null;
  const before = catalogRecord(change.before);
  const after = catalogRecord(change.after);
  if (!before || !after) return null;
  const { id, createdAt, revision, currentRevision } = change;
  return { id, createdAt, revision, currentRevision, before, after };
}

function routingPage(payload, cursor) {
  if (payload?.ok !== true || !Array.isArray(payload.changes) || payload.changes.length > pageSize ||
      typeof payload.hasMore !== "boolean" || !cursorValid(payload.nextCursor)) return null;
  const { nextCursor, hasMore } = payload;
  if ((hasMore || payload.changes.length > 0) && (!nextCursor || nextCursor === cursor)) return null;
  const changes = payload.changes.map(routeChange);
  if (changes.some(change => !change) || new Set(changes.map(change => change.id.toLowerCase())).size !== changes.length) return null;
  return { ok: true, changes, nextCursor, hasMore };
}

function requireLocalProduction(bindings) {
  if (!localProductionEnabled(bindings)) {
    throw new CloudError("zzz_catalog_routing_local_only", "Изменения маршрутов доступны в локальном РИТМе.", 404);
  }
}

const invalidQuery = () => new CloudError("zzz_catalog_routing_query_invalid", "Укажите корректную позицию чтения справочника.", 400);
const unavailable = () => new CloudError("zzz_catalog_routing_unavailable", "Не удалось прочитать изменения маршрутов в справочнике Сборки.", 503);

async function localRoutingRequest(bindings, path, input, fetcher) {
  requireLocalProduction(bindings);
  let response;
  try {
    response = await callAssemblyV2(bindings, path, {
      method: "POST", body: JSON.stringify(input), fetcher,
    });
  } catch {
    throw unavailable();
  }
  if (response.status === 409) {
    await response.body?.cancel();
    throw new CloudError("zzz_catalog_routing_cursor_changed", "Позиция чтения справочника требует сверки.", 409);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable();
  }
  try {
    const bytes = await readBytes(response, maxBytes);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw unavailable();
  }
}

export async function readAssemblyCatalogRoutePage(bindings, cursor, fetcher) {
  if (!cursorValid(cursor)) throw invalidQuery();
  const rawPage = await localRoutingRequest(bindings, "/api/ritm/catalog-route-changes", { cursor, limit: pageSize }, fetcher);
  const page = routingPage(rawPage, cursor);
  if (!page) throw unavailable();
  return page;
}

export async function readAssemblyCatalogRouteProof(bindings, { shipmentId, externalId }, fetcher) {
  if (!bounded(shipmentId, 120) || !bounded(externalId, 500) || !externalId.startsWith(shipmentId + "|")) throw invalidQuery();
  const proof = await localRoutingRequest(bindings, "/api/ritm/catalog-route-probe", { shipmentId, externalId }, fetcher);
  if (proof?.ok !== true || typeof proof.safe !== "boolean" || typeof proof.matched !== "boolean" ||
      !Number.isSafeInteger(proof.revision) || proof.revision < 0) throw unavailable();
  if (!proof.safe) return null;
  const position = proof.position;
  if (!proof.matched || proof.hasWork !== false || position?.supplyId !== shipmentId || position.positionId !== externalId ||
      position.active !== true || position.supplyActive !== true || !bounded(position.sku, 160) ||
      typeof position.ready !== "boolean" ||
      !["OZON", "WB"].includes(position.market) || !bounded(position.store, 100) ||
      !Number.isSafeInteger(position.plan) || position.plan < 1 ||
      position.packed !== 0 || position.sent !== 0 || !Array.isArray(position.cartons) || position.cartons.length !== 0) throw unavailable();
  if (position.ready) return null;
  const { supplyId, positionId, sku, market, store, plan, ready } = position;
  return { supplyId, positionId, sku, market, store, plan, ready, active: true, hasWork: false, packed: 0, sent: 0, cartons: [], revision: proof.revision };
}

export async function localCatalogRoutingFeed(values, bindings, fetcher) {
  const cursor = values.get("after");
  if (values.get("catalogRouting") !== "1" ||
      [...values].some(([name]) => !["catalogRouting", "after"].includes(name) || values.getAll(name).length !== 1)) throw invalidQuery();
  return json(await readAssemblyCatalogRoutePage(bindings, cursor, fetcher));
}
