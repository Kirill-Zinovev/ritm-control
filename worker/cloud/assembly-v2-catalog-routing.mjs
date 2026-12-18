import { CloudError, json, readBytes } from "./access.js";
import { callAssemblyV2 } from "./assemblyV2Transport.js";
import { localProductionEnabled } from "./localProduction.js";

const pageSize = 50;
const maxBytes = 4_000_000;
const changesPath = "/api/ritm/catalog-route-changes";
const probePath = "/api/ritm/catalog-route-probe";
const holdPath = "/api/ritm/catalog-route-hold";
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

function reviewChoices(review) {
  if (!review || !/^[a-f0-9]{64}$/i.test(review.token ?? "") || !Array.isArray(review.choices) || review.choices.length > 500) return null;
  const choices = [];
  const ids = new Set();
  for (const choice of review.choices) {
    if (!choice) return null;
    const { id, kind, sourceSupplyId, sourceRowId, sourceRawUid, sourceRevision, targetSupplyId, from, to,
      fromCode, toCode, originalQuantity, quantity } = choice;
    if (!["supply", "stock"].includes(kind) || !bounded(sourceSupplyId, 120) || !bounded(sourceRowId, 240) ||
        !bounded(targetSupplyId, 120) || (sourceRawUid !== undefined && !bounded(sourceRawUid, 240)) ||
        ![from, to].every(value => ["roll", "box"].includes(value)) ||
        ![fromCode, toCode].every(value => bounded(value, 160, false)) ||
        !Number.isSafeInteger(sourceRevision) || sourceRevision < 0 ||
        ![originalQuantity, quantity].every(value => Number.isSafeInteger(value) && value > 0) ||
        id !== JSON.stringify([kind, sourceSupplyId, sourceRowId]) || ids.has(id)) return null;
    ids.add(id);
    choices.push({ id, kind, sourceSupplyId, sourceRowId, ...(sourceRawUid && { sourceRawUid }), sourceRevision, targetSupplyId, from, to,
      fromCode, toCode, originalQuantity, quantity });
  }
  return { token: review.token, choices };
}

function routeChange(change) {
  const reapply = change?.reapply === true;
  if (!change || typeof change.id !== "string" || !uuid.test(change.id) ||
      typeof change.createdAt !== "string" || !instant.test(change.createdAt) || !Number.isFinite(Date.parse(change.createdAt)) ||
      (change.reapply !== undefined && !reapply) ||
      !Number.isSafeInteger(change.revision) || change.revision < (reapply ? 0 : 1) ||
      !Number.isSafeInteger(change.currentRevision) || change.currentRevision < change.revision) return null;
  const before = catalogRecord(change.before);
  const after = catalogRecord(change.after);
  if (!before || !after) return null;
  const routeConfirmation = change.routeConfirmation === undefined ? undefined : reviewChoices(change.routeConfirmation);
  if (routeConfirmation === null || (reapply && !routeConfirmation?.choices.length)) return null;
  const { id, createdAt, revision, currentRevision } = change;
  return { id, createdAt, revision, currentRevision, before, after, ...(reapply && { reapply }), ...(routeConfirmation && { routeConfirmation }) };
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
    if (path === changesPath)
      throw new CloudError("zzz_catalog_routing_cursor_changed", "Позиция чтения справочника требует сверки.", 409);
    if (path === holdPath)
      throw new CloudError("zzz_catalog_route_hold_conflict", "Состояние блокировки позиции Сборки требует сверки.", 409);
    throw unavailable();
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
  const rawPage = await localRoutingRequest(bindings, changesPath, { cursor, limit: pageSize }, fetcher);
  const page = routingPage(rawPage, cursor);
  if (!page) throw unavailable();
  return page;
}

function requirePositionScope({ shipmentId, externalId }) {
  if (!bounded(shipmentId, 120) || !bounded(externalId, 500) || !externalId.startsWith(shipmentId + "|")) throw invalidQuery();
}

function confirmedProof(proof, { shipmentId, externalId }, allowReady) {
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
  if (position.ready && !allowReady) return null;
  const { supplyId, positionId, sku, market, store, plan, ready } = position;
  return { supplyId, positionId, sku, market, store, plan, ready, active: true, hasWork: false, packed: 0, sent: 0, cartons: [], revision: proof.revision };
}

export async function readAssemblyCatalogRouteProof(bindings, input, fetcher, { allowReady = false } = {}) {
  const { shipmentId, externalId } = input;
  requirePositionScope(input);
  const response = await localRoutingRequest(bindings, probePath, { shipmentId, externalId }, fetcher);
  return confirmedProof(response, input, allowReady === true);
}

export async function setAssemblyCatalogRouteHold(bindings, input, fetcher) {
  const { action, shipmentId, externalId, moveId, requireInactive } = input;
  requirePositionScope(input);
  if (!["hold", "release"].includes(action) || typeof moveId !== "string" || !uuid.test(moveId) ||
      (requireInactive !== undefined && (action !== "release" || requireInactive !== true))) throw invalidQuery();
  const raw = await localRoutingRequest(bindings, holdPath, {
    action, shipmentId, externalId, moveId, ...(requireInactive && { requireInactive }),
  }, fetcher);
  const state = action === "hold" ? "held" : requireInactive ? "retired" : "released";
  if (raw?.ok !== true || raw.hold?.moveId !== moveId || raw.hold.state !== state) throw unavailable();
  if (state === "released" && raw.matched === false && raw.reason === "missing" && raw.position === null)
    return { moveId, state, proof: null };
  if (raw.matched !== true ||
      raw.position?.supplyId !== shipmentId || raw.position.positionId !== externalId ||
      (requireInactive && (raw.position.active !== false || raw.position.ready !== false))) throw unavailable();
  const proof = action === "hold" ? confirmedProof(raw, input, false) : null;
  if (action === "hold" && !proof) throw unavailable();
  return { moveId, state, proof };
}

export async function localCatalogRoutingFeed(values, bindings, fetcher) {
  const cursor = values.get("after");
  if (values.get("catalogRouting") !== "1" ||
      [...values].some(([name]) => !["catalogRouting", "after"].includes(name) || values.getAll(name).length !== 1)) throw invalidQuery();
  return json(await readAssemblyCatalogRoutePage(bindings, cursor, fetcher));
}
