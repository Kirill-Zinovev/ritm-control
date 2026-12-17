import { createHash } from "node:crypto";
import { DEPARTMENTS, ProductionSupplyService, normalizeMissingCatalogRoutes, requireMissingCatalogRoutes, routeAssemblyCatalogLines, shipmentMarketplace } from "../../agent/productionSupplies.js";
import { remainingSkippedLines, selectSkippedCancellation, validateSkippedCancellation } from "../../agent/productionSkipped.js";
import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { importedRetirementTargets, productionShipmentId } from "./importedSupplyRetirement.js";
import { projectLocalCatalogRoutes } from "./localCatalogRouteProjection.mjs";
import { resolvePositionTargets } from "./localPositionTargets.js";
import { awaitingLayoutLookup } from "./layout-workflow-store.js";

const kind = "local-production-supply";
const retirementKind = "local-production-retirement";
const positionRetirementKind = "local-production-position-retirement";
const skippedCancellationKind = "local-production-skipped-cancellation";
const previewTtl = 600_000;
const departments = ["roll", "box"];
const idPattern = /^[a-f0-9-]{36}$/i;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const localProductionEnabled = bindings => bindings.RITM_LOCAL_D1_PRODUCTION === "true";
export const localPrintingDocuments = Object.freeze({
  "roll-printing": "RITM_LOCAL_D1_ROLL_PRINTING",
  "box-printing": "RITM_LOCAL_D1_BOX_PRINTING",
});

// Import confirmed archive rows only for new sheet identities. Local operations
// and recorded work stay in the separate staged journals and retain precedence.
export function withImportedProduction(saved, seed) {
  if (!seed) return saved;
  const record = JSON.parse(seed).operationalUpdate?.archive;
  if (!record) return saved;
  const key = row => `${row.sourceId}:${row.spreadsheetId}:${row.sheetId}`;
  const existing = new Set((saved.sheets || []).map(key));
  const sheets = record.sheets.filter(sheet => !existing.has(key(sheet)));
  if (!sheets.length) return saved;
  const imported = new Set(sheets.map(key));
  const extendJournal = (prior, incoming) => {
    const ids = new Set((prior || []).map(row => row.id));
    const parts = new Set(sheets.map(sheet => `${sheet.spreadsheetId}:${sheet.sheetId}`));
    return [...(prior || []), ...(incoming || []).filter(row => !ids.has(row.id) && parts.has(`${row.spreadsheetId}:${row.sheetId}`))];
  };
  return {
    ...saved,
    sheets: [...(saved.sheets || []), ...sheets],
    supplies: [...(saved.supplies || []), ...record.supplies.filter(row => imported.has(key(row)))],
    events: extendJournal(saved.events, record.events),
    cutEvents: extendJournal(saved.cutEvents, record.cutEvents),
    ...(record.boxPrinting && { boxPrinting: {
      ...saved.boxPrinting,
      status: saved.boxPrinting?.status === "available" || record.boxPrinting.status === "available" ? "available" : "unavailable",
      events: extendJournal(saved.boxPrinting?.events, record.boxPrinting.events),
      cutEvents: extendJournal(saved.boxPrinting?.cutEvents, record.boxPrinting.cutEvents),
    } }),
  };
}

function assertCreate(input) {
  if (input?.action !== "create") {
    throw new CloudError("local_production_action_unavailable", "Это действие недоступно для локальных поставок.", 409);
  }
}

class LocalSupplyPlan extends ProductionSupplyService {
  constructor(scope, bindings, fetcher) {
    super(scope, { writers: { roll: true, box: true }, recoverInterrupted: false, now: scope.store.now });
    this.bindings = bindings;
    this.fetcher = fetcher;
  }

  normalize(input) {
    const { manualRoutes, ...request } = input || {};
    const result = super.normalize(request);
    if (this.bindings.RITM_LOCAL_LAYOUTS !== "true" && manualRoutes !== undefined)
      throw new CloudError("missing_catalog_route_unavailable", "Ручной выбор доступен при подключённом участке «Макеты».", 409);
    const routes = normalizeMissingCatalogRoutes(manualRoutes, result.payload.lines);
    if (routes.length) result.payload.manualRoutes = routes;
    return result;
  }

  async routedLines(payload) {
    const market = shipmentMarketplace(payload.name);
    if (!market) throw new CloudError("supply_marketplace_unknown", "Укажите в названии поставки OZON или WB.", 400);
    const entries = await readAssemblyProductionCatalog(
      this.bindings, market, payload.lines.map(line => line.article), this.fetcher,
      { includePhotos: true, includeProductDetails: true },
    );
    const manualRoutes = this.bindings.RITM_LOCAL_LAYOUTS === "true" ? payload.manualRoutes || [] : undefined;
    const details = routeAssemblyCatalogLines(payload.lines, entries, payload.name, { stock: true, manualRoutes });
    const awaitingLayout = await awaitingLayoutLookup(this.bindings, details);
    return routeAssemblyCatalogLines(payload.lines, entries, payload.name, { awaitingLayout, manualRoutes }).map((line, index) => ({
      ...line,
      ...details[index].stockDetails,
      sheetsInProduct: details[index].sheetsPerUnit || null,
      photoUrl: details[index].photoUrl || "",
    }));
  }
}

const localOperations = scope => [...scope.operations.values()].filter(row => row.kind === kind).map(row => row.value);
const localRetirements = scope => [...scope.operations.values()].filter(row => row.kind === retirementKind).map(row => row.value);
const localPositionRetirements = scope => [...scope.operations.values()]
  .filter(row => row.kind === positionRetirementKind).map(row => row.value);
const cancelledSkipped = (scope, id) => scope.operations.get(skippedCancellationKind + ":" + id)?.value.lines || [];

function publicOperation(operation, cancelled = [], active = true) {
  const { result } = operation;
  if (result.status !== "verified" || !result.skippedLines?.length) return result;
  const skippedLines = active ? remainingSkippedLines(result.skippedLines, cancelled) : [];
  return { ...result, skippedLines, ...(skippedLines.length > 0 && { canCancelSkipped: true }) };
}

function supplyState(scope) {
  const operations = localOperations(scope);
  const retirements = localRetirements(scope);
  const retiredIds = new Set(retirements.flatMap(receipt => receipt.shipmentIds || [receipt.shipmentId]));
  return { operations, retirements, retiredIds, active: operations.filter(operation => !retiredIds.has(operation.supply.id)) };
}

export async function readLocalSupplyReceipts(store) {
  const scope = await store.localProductionScope();
  const { active, retiredIds } = supplyState(scope);
  return { active, retiredIds, revision: scope.meta("localProductionRevision") };
}

async function importedTargets(store, bindings, registry) {
  const saved = await store.snapshot("printing");
  const archive = withImportedProduction(saved?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
  return importedRetirementTargets(archive, registry);
}

export async function localProductionStatus(store, bindings, removalId) {
  const [scope, registry, cancellations] = await Promise.all([
    store.localProductionScope(), store.readMeta("productionSupplies"), store.operationReadScope(skippedCancellationKind),
  ]);
  const { active, retiredIds } = supplyState(scope);
  if (removalId !== null && removalId !== undefined) {
    if (!idPattern.test(removalId)) throw new CloudError("local_position_invalid", "Неверный номер запроса.", 400);
    return { ok: true, operation: scope.operations.get(positionRetirementKind + ":" + removalId)?.value.result ?? null };
  }
  const operations = [...scope.operations.values()].filter(row => row.kind === kind || row.kind === retirementKind)
    .slice(-100).reverse().map(({ value }) => publicOperation(value, cancelledSkipped(cancellations, value.id),
      !retiredIds.has(value.supply?.id)));
  const [busy, imported] = await Promise.all([store.leaseIsActive("production"), importedTargets(store, bindings, registry)]);
  const activeIds = new Set(active.map(operation => operation.supply.id));
  const importedSupplies = imported.filter(({ id }) => !activeIds.has(id) && !retiredIds.has(id))
    .map(({ id, name, parts }) => ({ id, name, parts }));
  return {
    ok: true, available: false, busy, mode: "local", reason: null, operations,
    production: {
      available: true, canDeleteSupply: true, canRemoveItem: true, busy, operations, supplies: active.reverse().map(operation => operation.supply),
      importedSupplies,
    },
  };
}

export async function previewLocalSupply(input, bindings, store, fetcher) {
  assertCreate(input);
  return store.withRoutingPreview(scope => new LocalSupplyPlan(scope, bindings, fetcher).preview(input));
}

function productionParts(groups, scope) {
  let last = scope.meta("localProductionSheetSequence") || 0;
  const parts = groups.map(department => ({
    department, documentId: localPrintingDocuments[department + "-printing"], sheetId: ++last,
  }));
  scope.meta("localProductionSheetSequence", last);
  return parts;
}

export async function createLocalSupply(input, bindings, store, fetcher, manager) {
  return store.withScope(async scope => {
    if (input?.action === "resume") {
      const prior = (scope.operations.get(kind + ":" + input.operationId) ||
        scope.operations.get(retirementKind + ":" + input.operationId))?.value;
      if (!prior || input.explicitWriteApproval !== true || !idPattern.test(input.operationId || "")) {
        throw new CloudError("production_operation_missing", "Поставка не найдена.", 404);
      }
      return publicOperation(prior, cancelledSkipped(scope, prior.id), !supplyState(scope).retiredIds.has(prior.supply?.id));
    }
    assertCreate(input);
    const plan = new LocalSupplyPlan(scope, bindings, fetcher);
    const { payload, previewId, decisions } = plan.normalize(input);
    const requestHash = digest([payload, [...decisions.roll].sort(), [...decisions.xerox].sort()]);
    if (scope.operations.has(retirementKind + ":" + payload.operationId))
      throw new CloudError("production_operation_conflict", "Этот ID уже использован для другой операции.", 409);
    const prior = scope.operations.get(kind + ":" + payload.operationId)?.value;
    if (prior) {
      if (prior.requestHash !== requestHash) throw new CloudError("production_operation_conflict", "Этот ID уже использован для другого состава.", 409);
      return publicOperation(prior, cancelledSkipped(scope, prior.id), !supplyState(scope).retiredIds.has(prior.supply.id));
    }
    const preview = idPattern.test(previewId || "") ? plan.previewById(previewId) : null;
    if (!preview || store.now() - preview.at > previewTtl || preview.hash !== digest(payload)) {
      throw new CloudError("production_preview_required", "Проверьте распределение текущего состава перед записью.", 409);
    }
    if (supplyState(scope).active.some(operation => operation.supply.name.toLocaleLowerCase("ru") === payload.name.toLocaleLowerCase("ru"))) {
      throw new CloudError("local_production_name_conflict", "Поставка с таким названием уже есть.", 409);
    }
    const lines = await plan.confirmRouting(payload, preview, decisions);
    requireMissingCatalogRoutes(lines);
    const active = departments.filter(department => lines.some(line => line.department === department));
    const parts = productionParts(active, scope);
    const revision = Math.max(store.now(), (scope.meta("localProductionRevision") || 0) + 1);
    const at = new Date(revision).toISOString();
    const shipmentId = "RITM-SUPPLY-" + payload.operationId;
    const supply = {
      id: shipmentId, name: payload.name, parts, createdAt: at, planning: payload.planning,
      catalogStores: Object.fromEntries(lines.filter(line => line.department).map(line => [line.article.trim().normalize("NFC").toUpperCase(), line.store])),
    };
    const steps = parts.map(part => ({
      department: part.department, name: DEPARTMENTS[part.department].name, spreadsheetUrl: "",
      rows: lines.filter(line => line.department === part.department).length, status: "verified", message: null,
    }));
    const result = {
      id: payload.operationId, action: "create", status: "verified", name: payload.name,
      ...(payload.priority && { priority: payload.priority }),
      shipmentId, sheetId: parts.find(part => part.department === "roll")?.sheetId ?? null,
      rows: lines.filter(line => line.department).length, skippedLines: lines.filter(line => !line.department),
      steps, message: null, spreadsheetUrl: "", updatedAt: at, retryTarget: null,
    };
    scope.putOperation(kind, {
      id: payload.operationId, action: "create", status: "verified", createdAt: at, updatedAt: at,
      requestHash, supply, lines, result, manager,
    });
    if (bindings.RITM_LOCAL_LAYOUTS === "true") scope.putOperation("layout-intake", {
      id: payload.operationId, sourceKind: "supply", sourceId: shipmentId, sourceName: payload.name, status: "pending",
    });
    scope.meta("localProductionRevision", revision);
    if (payload.lockAfterCreate) {
      // The first confirmed feed includes the canonical lock in the same transaction.
      scope.putOperation("production-shipment-lock", {
        id: shipmentId, shipmentId, shipmentIds: [shipmentId], name: payload.name, status: "locked",
        targetLocked: true, eventId: crypto.randomUUID(), sourceOperationId: payload.operationId,
        changedAt: at, changedBy: manager, confirmedAt: at, deferDelivery: true,
      });
    }
    return publicOperation({ result });
  }, { waitMs: 5000, reportAdmission: true });
}

export async function cancelLocalSkipped(input, store, manager) {
  const requested = validateSkippedCancellation(input);
  return store.withScope(scope => {
    const { operationId } = input;
    const source = scope.operations.get(kind + ":" + operationId)?.value;
    if (!source || supplyState(scope).retiredIds.has(source.supply.id))
      throw new CloudError("production_operation_missing", "Действующая поставка не найдена.", 404);
    if (source.status !== "verified" || source.result.status !== "verified")
      throw new CloudError("production_skipped_unverified", "Сначала завершите сверку загрузки поставки.", 409);

    const prior = cancelledSkipped(scope, operationId);
    const skipped = publicOperation(source, prior).skippedLines || [];
    const selected = selectSkippedCancellation(requested, skipped, prior);
    if (!selected.length) return publicOperation(source, prior);

    const cancelledAt = new Date(store.now()).toISOString();
    const lines = [...prior, ...selected.map(line => ({ ...line, manager, cancelledAt }))];
    scope.putOperation(skippedCancellationKind, { id: operationId, lines });
    return publicOperation(source, lines);
  }, { waitMs: 5000, reportAdmission: true });
}

export async function retireLocalSupply(input, store, bindings, manager) {
  if (input?.action !== "deleteSupply" || Object.keys(input).sort().join(",") !== "action,explicitWriteApproval,name,operationId,shipmentId" ||
      input.explicitWriteApproval !== true || typeof input.operationId !== "string" || !idPattern.test(input.operationId) ||
      typeof input.shipmentId !== "string" || !productionShipmentId.test(input.shipmentId) || typeof input.name !== "string" ||
      !input.name.trim() || input.name.length > 100)
    throw new CloudError("local_production_delete_invalid", "Подтвердите точное название локальной поставки.", 400);

  return store.withScope(async scope => {
    const { operationId, shipmentId, name } = input;
    const prior = scope.operations.get(retirementKind + ":" + operationId)?.value;
    if (prior?.shipmentId === shipmentId && prior.result.name === name) return publicOperation(prior);
    if (prior || scope.operations.has(kind + ":" + operationId))
      throw new CloudError("production_operation_conflict", "Этот ID уже использован для другой операции.", 409);

    const { active, retiredIds } = supplyState(scope);
    if (retiredIds.has(shipmentId))
      throw new CloudError("local_production_already_retired", "Поставка уже снята с работы. Обновите список.", 409);
    const source = active.find(operation => operation.supply.id === shipmentId);
    const imported = source ? null : (await importedTargets(store, bindings, scope.meta("productionSupplies")))
      .find(supply => supply.id === shipmentId);
    const target = source?.supply || imported;
    if (!target || target.name !== name)
      throw new CloudError("local_production_supply_missing", "Локальная поставка с таким названием не найдена. Обновите список.", 404);

    const revision = Math.max(store.now(), (scope.meta("localProductionRevision") || 0) + 1);
    const at = new Date(revision).toISOString();
    const steps = source?.result.steps || target.parts.map((part, index) => ({
      department: part.department, name: DEPARTMENTS[part.department].name, spreadsheetUrl: "",
      rows: imported.partRows[index], status: "verified", message: null,
    }));
    const result = {
      id: operationId, action: input.action, status: "verified", shipmentId, name, mode: "local",
      sheetId: source ? source.result.sheetId : target.parts.find(part => part.department === "roll")?.sheetId ?? null,
      rows: source?.result.rows ?? steps.reduce((total, part) => total + part.rows, 0),
      steps, spreadsheetUrl: "", updatedAt: at, retryTarget: null,
      message: "Поставка снята с работы в РИТМе. Печать и Сборка обновят списки при синхронизации. Выработка сохранена.",
    };
    // Keep the original creation and journal identifiers for work records and reports.
    scope.putOperation(retirementKind, {
      id: operationId, shipmentId, ...(imported && { shipmentIds: imported.shipmentIds }),
      parts: target.parts, manager, createdAt: at, updatedAt: at, result,
    });
    scope.meta("localProductionRevision", revision);
    return result;
  }, { waitMs: 5000, reportAdmission: true });
}

function localOrder(operation, part, line, index) {
  const dimensions = line.size
    ? line.size.split(/[xх×]/iu).map(value => Number(value.trim().replace(",", ".")) / 100)
    : [];
  const [widthM, heightM] = dimensions;
  const areaKnown = widthM > 0 && heightM > 0 && line.sheetsInProduct > 0;
  const rawUid = `ritm-${operation.id}-${index + 1}`;
  const sourceId = part.department + "-printing";
  return {
    sourceId, sourceName: DEPARTMENTS[part.department].name, localD1: true, sheetId: part.sheetId,
    spreadsheetId: part.documentId, sheetName: operation.supply.name, assemblyShipmentId: operation.supply.id,
    printingSupplyId: `${part.documentId}:${part.sheetId}`,
    printingPositionId: `${part.sheetId}::${rawUid}:${index + 5}`,
    rawUid, uid: `${part.sheetId}::${rawUid}`, row: index + 5, article: line.article, quantity: line.quantity,
    machine: line.machine, machineSource: line.catalogMissing ? "manual" : "catalog", sourceMachine: line.machine, extension: line.extension,
    productName: line.name || "", photoUrl: line.photoUrl, workspaceLayout: "unknown", workspaceTaken: 0,
    widthM: widthM || null, heightM: heightM || null, sheetsInProduct: line.sheetsInProduct,
    multiplicity: line.rollMultiplicity ?? line.xeroxMultiplicity ?? null,
    ...(line.layoutCheckPending === true && { layoutCheckPending: true }),
    ...(line.catalogMissing === true && { catalogMissing: true }),
    ...(line.layoutMultiplicityPending === true && { layoutMultiplicityPending: true }),
    shop: line.store, shopCatalogStatus: line.store ? "matched" : "missing",
    plannedArea: areaKnown ? widthM * heightM * line.sheetsInProduct * line.quantity : 0, areaKnown,
    areaIssue: areaKnown ? null : "В справочнике не заполнен размер или листы на изделие.",
    printProgress: 0, cutProgress: 0, remainingPrint: line.quantity,
    planningPrinted: 0, planningCut: 0, planningPhysicalUnits: false, productionTabComplete: false,
  };
}

function localOrders(operations, options) {
  return projectLocalCatalogRoutes(operations.flatMap(operation => operation.supply.parts.flatMap(part => operation.lines
    .filter(line => line.department === part.department).map((line, index) => localOrder(operation, part, line, index)))), options);
}

function positionKey({ sourceId, spreadsheetId, sheetId, uid }) {
  return JSON.stringify([sourceId, spreadsheetId, sheetId, uid]);
}

export function excludeLocalRetiredPositions(orders, removals) {
  const keys = new Set(removals.map(({ position }) => positionKey(position)));
  return orders.filter(order => !keys.has(positionKey(order)));
}

export async function retireLocalPosition(input, store, bindings, manager) {
  const { action, operationId, explicitWriteApproval, sourceId, spreadsheetId, sheetId, uid, name, article, expectedQuantity } = input || {};
  const department = sourceId === "box-printing" ? "box" : sourceId === "roll-printing" ? "roll" : null;
  if (action !== "removeItem" || explicitWriteApproval !== true || !idPattern.test(operationId || "") ||
      !department || typeof spreadsheetId !== "string" || !/^[\w-]{20,100}$/.test(spreadsheetId) ||
      !Number.isSafeInteger(sheetId) || sheetId < 0 ||
      ![uid, name, article].every(value => typeof value === "string" && value.trim() && value.length <= 240) ||
      !Number.isSafeInteger(expectedQuantity) || expectedQuantity < 1 || expectedQuantity > 1_000_000)
    throw new CloudError("local_position_invalid", "Подтвердите конкретный артикул поставки.", 400);
  const position = { sourceId, spreadsheetId, sheetId, uid, name, article, quantity: expectedQuantity };
  return store.withScope(async scope => {
    const prior = scope.operations.get(positionRetirementKind + ":" + operationId)?.value;
    if (prior && digest(prior.position) === digest(position)) return prior.result;
    if (prior) throw new CloudError("local_position_conflict", "Этот запрос относится к другой позиции.", 409);

    const { active, retirements } = supplyState(scope);
    const matchesPart = part => part.department === department && part.documentId === spreadsheetId && part.sheetId === sheetId;
    const retiredPart = retirements.some(receipt => receipt.parts.some(matchesPart));
    const removals = localPositionRetirements(scope);
    if (retiredPart || removals.some(receipt => positionKey(receipt.position) === positionKey(position)))
      throw new CloudError("local_position_retired", "Позиция уже снята с работы. Обновите поставку.", 409);

    let rows = localOrders(active, scope.operations);
    let shipmentIds = [];
    let group;
    if (spreadsheetId !== localPrintingDocuments[sourceId]) {
      const saved = await store.snapshot("printing");
      const archive = withImportedProduction(saved?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
      const groups = importedRetirementTargets(archive, scope.meta("productionSupplies")).filter(group => group.parts.some(matchesPart));
      if (groups.length !== 1)
        throw new CloudError("local_position_source_unconfirmed", "Не удалось однозначно определить поставку этого артикула.", 409);
      group = groups[0];
      shipmentIds = group.shipmentIds;
      rows = archive.supplies || [];
    }
    const matches = rows.filter(order => positionKey(order) === positionKey(position));
    const order = matches[0];
    if (matches.length !== 1 || order.sheetName !== name || order.article !== article || order.quantity !== expectedQuantity ||
        !Number.isSafeInteger(order.row) || order.row < 1)
      throw new CloudError("local_position_changed", "Состав изменился. Обновите поставку и выберите артикул заново.", 409);
    if (!shipmentIds.length) shipmentIds = [order.assemblyShipmentId];
    if (!shipmentIds.every(value => typeof value === "string" && productionShipmentId.test(value)))
      throw new CloudError("local_position_source_unconfirmed", "Не подтверждена связь артикула со Сборкой.", 409);

    const supply = group ? scope.meta("productionSupplies")?.find(s => s.id === group.id)
      : active.find(op => op.supply.id === order.assemblyShipmentId)?.supply;
    const item = order.rawUid ? `uid:${order.rawUid}` : `row:${order.row}`;
    const targets = await resolvePositionTargets(bindings.RITM_LOCAL_POSITION_TARGETS, {
      position, rows, shipmentIds, parts: group?.parts ?? supply.parts, market: shipmentMarketplace(name),
      store: supply?.catalogStores?.[article.trim().normalize("NFC").toUpperCase()] || order.shop,
      assembly: shipmentIds.map(shipmentId =>
        `${shipmentId}|${department === "box" ? `box:${sheetId}|` : ""}${item}|${article}`),
      printing: { department, supplyId: `${spreadsheetId}:${sheetId}`, rowId: order.printingPositionId || `${uid}:${order.row}`,
        rawUid: order.rawUid || "", article },
    });

    const revision = Math.max(store.now(), (scope.meta("localProductionRevision") || 0) + 1);
    const at = new Date(revision).toISOString();
    const result = {
      id: operationId, action, mode: "local", status: "verified", name, sheetId, rows: 1,
      updatedAt: at, spreadsheetUrl: "", message: "Артикул снят с плана. Печать и Сборка обновят очереди при синхронизации.",
    };
    scope.putOperation(positionRetirementKind, {
      id: operationId, position, ...targets, manager, createdAt: at, updatedAt: at, result,
    });
    scope.meta("localProductionRevision", revision);
    return result;
  }, { waitMs: 5000, reportAdmission: true });
}

export async function localProductionSource(store, { includeRetired = false } = {}) {
  const source = await store.localProductionScope();
  const { active, operations, retirements } = supplyState(source);
  const selected = includeRetired ? operations : active;
  const removals = localPositionRetirements(source);
  const orders = localOrders(selected, source.operations);
  const registry = active.map(operation => operation.supply);
  const savedRevision = source.meta("localProductionRevision") || 0;
  const revision = savedRevision || store.now();
  const at = new Date(revision).toISOString();
  const localIds = new Set(registry.map(supply => supply.id));
  const localLocks = [...source.operations].filter(([, row]) => row.kind === "production-shipment-lock" && localIds.has(row.value.shipmentId));
  const verifiedOperations = active.map(({ id, action, status, createdAt, updatedAt, supply }) => [
    "production:" + id,
    { kind: "production", value: { id, action, status, createdAt, updatedAt, shipmentId: supply.id } },
  ]);
  const scopes = {
    operations: new Map([...verifiedOperations, ...localLocks]),
    meta(key) {
      if (key === "migrationReady") return true;
      if (key === "productionSupplies") return registry;
      if (key === "productionSupplyRevision") return revision;
      if (key === "productionPlanning") return source.meta(key);
      return null;
    },
    syncEvents: () => [],
  };
  const snapshot = {
    ok: true, schemaVersion: 2, updatedAt: at, snapshotAt: new Date(store.now()).toISOString(), stale: false,
    quality: { status: "valid", invalidRecords: 0 }, issues: [], events: [], cutEvents: [],
    productionSupplyRevision: revision,
    sheets: selected.flatMap(({ supply }) => supply.parts.map(part => ({
      sheetId: part.sheetId, name: supply.name, assemblyShipmentId: supply.id, localD1: true,
      sourceId: part.department + "-printing", sourceName: DEPARTMENTS[part.department].name,
      spreadsheetId: part.documentId,
    }))),
    supplies: includeRetired ? orders : excludeLocalRetiredPositions(orders, removals),
  };
  return { snapshot: { at: revision, value: snapshot }, scope: scopes, retirements, removals, savedRevision };
}
