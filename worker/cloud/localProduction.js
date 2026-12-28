import { supplyCatalogShop } from "../../agent/productionCatalogSheet.js";
import { catalogRouteSource } from "./localCatalogRoutePlan.mjs";
import { validateDeadlines } from "../../shared/productionPlanning.js";
import { readPlanning } from "./productionPlanning.js";
import { createHash } from "node:crypto";
import { DEPARTMENTS, ProductionSupplyService, normalizeMissingCatalogRoutes, requireMissingCatalogRoutes, routeAssemblyCatalogLines, shipmentMarketplace } from "../../agent/productionSupplies.js";
import { remainingSkippedLines, selectSkippedCancellation, validateSkippedCancellation } from "../../agent/productionSkipped.js";
import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { importedRetirementTargets, productionShipmentId } from "./importedSupplyRetirement.js";
import { projectLocalCatalogRoutes } from "./localCatalogRouteProjection.mjs";
import { resolvePositionTargets } from "./localPositionTargets.js";
import { layoutRoutingLookup } from "./layout-workflow-store.js";
import { supplyLineGeometry, supplyPlanArea } from "../../shared/supplyPlanArea.js";

const kind = "local-production-supply";
const planKind = "local-production-plan";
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

function normalizeOzonSupplyArticles(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(row => typeof row?.article === "string"
    ? { ...row, article: row.article.replace(/(?:\s*\(OZ\))+\s*$/iu, "") }
    : row);
}

class LocalSupplyPlan extends ProductionSupplyService {
  constructor(scope, bindings, fetcher) {
    super(scope, { writers: { roll: true, box: true }, recoverInterrupted: false, now: scope.store.now });
    this.bindings = bindings;
    this.fetcher = fetcher;
  }

  normalize(input) {
    const { manualRoutes, ...request } = input || {};
    const ozon = request.action === "create" && typeof request.name === "string" && shipmentMarketplace(request.name) === "OZON";
    // Validate, preview and save the same production SKU, with the same keys for row decisions.
    if (ozon) {
      for (const field of ["lines", "rollRounding", "xeroxRounding"]) {
        if (Object.hasOwn(request, field)) request[field] = normalizeOzonSupplyArticles(request[field]);
      }
    }
    const result = super.normalize(request);
    if (this.bindings.RITM_LOCAL_LAYOUTS !== "true" && manualRoutes !== undefined)
      throw new CloudError("missing_catalog_route_unavailable", "Ручной выбор доступен при подключённом участке «Макеты».", 409);
    const routes = normalizeMissingCatalogRoutes(ozon ? normalizeOzonSupplyArticles(manualRoutes) : manualRoutes, result.payload.lines);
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
    const layouts = await layoutRoutingLookup(this.bindings, details);
    return routeAssemblyCatalogLines(payload.lines, entries, payload.name, {
      awaitingLayout: layouts?.awaiting, approvedLayout: market === "OZON" ? layouts?.approved : undefined, manualRoutes,
    }).map((line, index) => {
      const { stockDetails, sheetsPerUnit, photoUrl } = details[index];
      return {
        ...line, ...stockDetails, sheetsInProduct: sheetsPerUnit || null, photoUrl: photoUrl || "",
        areaPerItem: supplyLineGeometry(stockDetails?.size, sheetsPerUnit).areaPerItem,
      };
    });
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
  const [scope, registry, cancellations, plans] = await Promise.all([
    store.localProductionScope(), store.readMeta("productionSupplies"), store.operationReadScope(skippedCancellationKind),
    store.readOperationsByKind(planKind),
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
  const dates=readPlanning(scope,active.map(operation=>operation.supply)).deadlines;
  const activeIds = new Set(active.map(operation => operation.supply.id));
  const importedSupplies = imported.filter(({ id }) => !activeIds.has(id) && !retiredIds.has(id))
    .map(({ id, name, parts }) => ({ id, name, parts }));
  return {
    ok: true, available: false, busy, mode: "local", reason: null, operations,
    production: {
      available: true, canDeleteSupply: true, canRemoveItem: true, busy, operations, supplies: active.reverse().map(({supply})=>({...supply,...(dates["shipment:"+supply.id]&&{planning:dates["shipment:"+supply.id]})})),
      importedSupplies, plans: plans.filter(plan => plan.status === "planned").reverse().map(planSummary),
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

function planSummary({ id, revision, createdAt, updatedAt, payload, lines, area }) {
  const routed = lines.filter(line => line.department);
  return {
    id, revision, name: payload.name, priority: payload.priority || "normal", createdAt, updatedAt,
    rows: routed.length, quantity: routed.reduce((sum, line) => sum + line.quantity, 0),
    skipped: lines.length - routed.length, area,
  };
}

export async function localSupplyPlanDetail(store, id) {
  if (!idPattern.test(id || "")) throw new CloudError("local_supply_plan_invalid", "Неверный номер плана.", 400);
  const scope = await store.operationReadScope(planKind, id);
  const plan = scope.operations.get(planKind + ":" + id)?.value;
  if (plan?.status !== "planned")
    throw new CloudError("local_supply_plan_missing", "Поставка уже запущена или план недоступен. Обновите список.", 409);
  return {
    ...planSummary(plan), lines: plan.lines.map(line => {
      const { article, name, department, machine, store, quantity, areaPerItem, issue, rounding } = line;
      const geometry = supplyLineGeometry(line.size, line.sheetsInProduct);
      const areaIssue = quantity > 0 && department && areaPerItem === null
        ? !geometry.widthM || !geometry.heightM ? "Нет размера" : "Нет числа листов" : null;
      return { article, name, department, machine, store, quantity, areaPerItem, issue, rounding, areaIssue };
    }),
    input: { lines: plan.payload.lines, planning: plan.payload.planning, manualRoutes: plan.payload.manualRoutes,
      rounding: plan.rounding },
  };
}

const roundingValue = decisions => ({ roll: [...decisions.roll].sort(), xerox: [...decisions.xerox].sort() });
const launchBasis = lines => digest(lines.map(line => [
  line.article, line.quantity, line.department, line.machine, line.extension, line.store, line.size,
  line.sheetsInProduct, line.rollMultiplicity, line.xeroxMultiplicity, line.layoutMultiplicityPending,
]));
const planChanged = () => new CloudError("local_supply_plan_changed",
  "Состав плана или данные справочника изменились. Откройте «Изменить состав» и проверьте распределение.", 409);

export async function saveLocalSupplyPlan(input, bindings, store, fetcher, manager) {
  return store.withScope(async scope => {
    assertCreate(input);
    const { expectedPlanRevision, ...request } = input;
    const plan = new LocalSupplyPlan(scope, bindings, fetcher);
    const { payload, previewId, decisions } = plan.normalize(request);
    const rounding = roundingValue(decisions);
    const requestHash = digest([payload, rounding]);
    const id = payload.operationId;
    const prior = scope.operations.get(planKind + ":" + id)?.value;
    if (scope.operations.has(retirementKind + ":" + id) || scope.operations.has(kind + ":" + id) || prior?.status === "started")
      throw new CloudError("production_operation_conflict", "Поставка уже запущена или этот ID занят.", 409);
    if (prior?.requestHash === requestHash && expectedPlanRevision === prior.expectedRevision) return planSummary(prior);
    if (expectedPlanRevision !== prior?.revision) throw planChanged();
    const preview = idPattern.test(previewId || "") ? plan.previewById(previewId) : null;
    if (!preview || store.now() - preview.at > previewTtl || preview.hash !== digest(payload)) {
      throw new CloudError("production_preview_required", "Проверьте распределение текущего состава перед записью.", 409);
    }
    checkSupplyName(scope, payload.name, id);
    const lines = await plan.confirmRouting(payload, preview, decisions);
    requireMissingCatalogRoutes(lines);
    const updatedAt = new Date(store.now()).toISOString();
    return planSummary(scope.putOperation(planKind, {
      id, status: "planned", payload, lines, rounding, requestHash, expectedRevision: expectedPlanRevision,
      revision: (prior?.revision || 0) + 1, createdAt: prior?.createdAt || updatedAt, updatedAt,
      area: supplyPlanArea(lines), manager,
    }));
  }, { waitMs: 5000, reportAdmission: true });
}

function checkSupplyName(scope, name, id) {
  const matches = saved => saved.toLocaleLowerCase("ru") === name.toLocaleLowerCase("ru");
  if (supplyState(scope).active.some(operation => matches(operation.supply.name)) ||
      [...scope.operations.values()].some(row => row.kind === planKind && row.value.status === "planned" &&
        row.value.id !== id && matches(row.value.payload.name))) {
    throw new CloudError("local_production_name_conflict", "Поставка с таким названием уже есть.", 409);
  }
}

export async function resumeLocalSupply(input, store) {
  const { operationId } = input;
  if (input.explicitWriteApproval !== true || !idPattern.test(operationId || ""))
    throw new CloudError("production_operation_missing", "Поставка не найдена.", 404);
  const [scope, cancellations] = await Promise.all([
    store.localProductionScope(), store.operationReadScope(skippedCancellationKind, operationId),
  ]);
  const prior = (scope.operations.get(kind + ":" + operationId) || scope.operations.get(retirementKind + ":" + operationId))?.value;
  if (!prior) throw new CloudError("production_operation_missing", "Поставка не найдена.", 404);
  return publicOperation(prior, cancelledSkipped(cancellations, prior.id), !supplyState(scope).retiredIds.has(prior.supply?.id));
}

export async function startLocalSupply(input, bindings, store, fetcher, manager) {
  const { operationId: id, planRevision } = input;
  if (input.explicitWriteApproval !== true || !idPattern.test(id || "") ||
      !Number.isSafeInteger(planRevision) || planRevision < 1 ||
      Object.keys(input).sort().join(",") !== "action,explicitWriteApproval,operationId,planRevision")
    throw new CloudError("local_supply_plan_invalid", "Подтвердите запуск выбранной поставки.", 400);
  return store.withScope(async scope => {
    const draft = scope.operations.get(planKind + ":" + id)?.value;
    if (!draft || draft.revision !== planRevision) throw planChanged();
    const prior = scope.operations.get(kind + ":" + id)?.value;
    if (prior) return publicOperation(prior, cancelledSkipped(scope, id), !supplyState(scope).retiredIds.has(prior.supply.id));
    if (draft.status !== "planned") throw planChanged();
    const { payload } = draft;
    const plan = new LocalSupplyPlan(scope, bindings, fetcher);
    checkSupplyName(scope, payload.name, id);
    const routed = await plan.routedLines(payload);
    let lines;
    try {
      lines = plan.applyRounding(routed, { roll: new Map(draft.rounding.roll), xerox: new Map(draft.rounding.xerox) });
      requireMissingCatalogRoutes(lines);
    } catch (error) {
      if (error instanceof CloudError || error?.code) throw planChanged();
      throw error;
    }
    if (launchBasis(lines) !== launchBasis(draft.lines)) throw planChanged();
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
      planRevision, supply, lines, result, manager,
    });
    scope.putOperation(planKind, { id, revision: planRevision, status: "started", createdAt: draft.createdAt, updatedAt: at });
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

export async function localSupplyDelivered(service, receipt) {
  if (!service) return false;
  const expected = new Map(receipt.supply.parts.map(part => {
    const lines = receipt.lines.filter(line => line.department === part.department);
    return [part.documentId + ":" + part.sheetId, {
      rows: lines.length, quantity: lines.reduce((sum, line) => sum + line.quantity, 0),
    }];
  }));
  try {
    const response = await service.fetch("https://ritm-position.internal/supply-launch", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ shipmentId: receipt.supply.id, supplyIds: [...expected.keys()] }),
    });
    if (!response.ok) return false;
    const { printing, assembly } = await response.json();
    const observed = new Map(printing.map(part => [part.supplyId, part]));
    const totals = { rows: 0, quantity: 0 };
    for (const [id, part] of expected) {
      const actual = observed.get(id);
      if (actual?.rows !== part.rows || actual.quantity !== part.quantity) return false;
      totals.rows += part.rows;
      totals.quantity += part.quantity;
    }
    return assembly?.rows === totals.rows && assembly.quantity === totals.quantity;
  } catch {
    return false;
  }
}

export async function localSupplyLaunchStatus(store, bindings, id) {
  if (!idPattern.test(id || "")) throw new CloudError("local_supply_plan_invalid", "Неверный номер запуска.", 400);
  const scope = await store.operationReadScope(kind, id);
  const receipt = scope.operations.get(kind + ":" + id)?.value;
  if (!receipt?.planRevision) throw new CloudError("local_supply_plan_missing", "Запуск ещё не подтверждён.", 404);
  return { id, name: receipt.supply.name, delivered: await localSupplyDelivered(bindings.RITM_LOCAL_POSITION_TARGETS, receipt) };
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
  if (operation.supply.adopted && line.original) return line.original;
  const { widthM, heightM, areaPerItem } = supplyLineGeometry(line.size, line.sheetsInProduct);
  const areaKnown = areaPerItem !== null;
  const rawUid = line.addedAt && operation.supply.adopted
    ? `ritm-${operation.id}-added-${index + 1}` : `ritm-${operation.id}-${index + 1}`;
  const sourceId = part.department + "-printing";
  return {
    sourceId, sourceName: DEPARTMENTS[part.department].name, localD1: true, sheetId: part.sheetId,
    spreadsheetId: part.documentId, sheetName: operation.supply.name, assemblyShipmentId: operation.supply.id,
    printingSupplyId: `${part.documentId}:${part.sheetId}`,
    printingPositionId: `${part.sheetId}::${rawUid}:${index + 5}`,
    ...(line.addedAt && {addedAt:line.addedAt}),rawUid, uid: `${part.sheetId}::${rawUid}`, row: index + 5, article: line.article, quantity: line.quantity,
    machine: line.machine, machineSource: line.catalogMissing ? "manual" : "catalog", sourceMachine: line.machine, extension: line.extension,
    productName: line.name || "", photoUrl: line.photoUrl, workspaceLayout: "unknown", workspaceTaken: 0,
    widthM, heightM, sheetsInProduct: line.sheetsInProduct,
    multiplicity: line.rollMultiplicity ?? line.xeroxMultiplicity ?? null,
    ...(line.layoutCheckPending === true && { layoutCheckPending: true }),
    ...(line.catalogMissing === true && { catalogMissing: true }),
    ...(line.layoutMultiplicityPending === true && { layoutMultiplicityPending: true }),
    shop: line.store, shopCatalogStatus: line.store ? "matched" : "missing",
    plannedArea: areaKnown ? areaPerItem * line.quantity : 0, areaKnown,
    areaIssue: areaKnown ? null : "В справочнике не заполнен размер или листы на изделие.",
    printProgress: 0, cutProgress: 0, remainingPrint: line.quantity,
    planningPrinted: 0, planningCut: 0, planningPhysicalUnits: false, productionTabComplete: false,
  };
}

function localOrders(operations, options) {
  const projected=projectLocalCatalogRoutes(operations.flatMap(operation => operation.supply.parts.flatMap(part => operation.lines
    .filter(line => line.department === part.department).map((line, index) => localOrder(operation, part, line, index)))), options);
  const registry=new Map(operations.map(op=>[op.supply.id,op.supply]));
  return projected.map(o=>{const s=registry.get(o.assemblyShipmentId);
    return s?.editRevision?{...o,sheetName:s.name,shipmentEdit:s.editRevision,identityRevision:s.identityRevision}:o});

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
  const { active, operations, retirements, retiredIds } = supplyState(source);
  const selected = includeRetired ? operations : active;
  const removals = localPositionRetirements(source);
  const orders = localOrders(selected, source.operations);
  const registry = active.map(operation => operation.supply);
  const savedRevision = source.meta("localProductionRevision") || 0;
  const revision = savedRevision || store.now();
  const at = new Date(revision).toISOString();
  const localIds = new Set(registry.map(supply => supply.id));
  const localLocks = [...source.operations].filter(([, row]) => row.kind === "production-shipment-lock" && localIds.has(row.value.shipmentId));
  const importedDeadlineIds = new Set();
  for (const { kind, value } of source.operations.values()) {
    if (kind === amendmentKind && value.importedDeadlines && !localIds.has(value.shipmentId) && !retiredIds.has(value.shipmentId))
      importedDeadlineIds.add(value.shipmentId);
  }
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
  return { snapshot: { at: revision, value: snapshot }, scope: scopes, retirements, removals, savedRevision, importedDeadlineIds };
}

// Preserve row identities. Corrections replay in operation order alongside transfers and area repairs.
const amendmentKind = "local-shipment-amendment";
const invalidEdit = message => {throw new CloudError("shipment_amendment",message,409)};
const canonicalArticle = s=>s.trim().normalize("NFC").toUpperCase();
const validCount = n=>Number.isSafeInteger(n)&&n>0&&n<=1000000;
// Materialize the archive only when adopting it for a production amendment.
// Reading the editor and changing deadlines leave the original rows in place.
async function archiveOperation(scope, shipmentId, store, bindings) {
  const { active, retiredIds } = supplyState(scope);
  if (retiredIds.has(shipmentId)) invalidEdit("Поставка снята с плана.");
  const saved = await store.snapshot("printing");
  const archive = withImportedProduction(saved?.value || {}, bindings.RITM_LOCAL_STOCK_SEED);
  const group = importedRetirementTargets(archive, await store.readMeta("productionSupplies"))
    .find(g => g.id === shipmentId);
  if (!group || !group.parts.length || group.shipmentIds.some(id => retiredIds.has(id)) ||
      new Set(group.parts.map(p => p.department)).size !== group.parts.length ||
      group.parts.some(p => active.some(op => op.supply.parts.some(other =>
        other.department === p.department && other.sheetId === p.sheetId))))
    invalidEdit("Нет однозначной связи с исходными листами поставки.");
  const id = shipmentId.slice("RITM-SUPPLY-".length);
  const at = saved?.at ? new Date(saved.at).toISOString() : null;
  const supply = { id: shipmentId, name: group.name, parts: group.parts, adopted: true, createdAt: at };
  const lines = [], keys = new Set();
  for (const part of group.parts) {
    const orders = archive.supplies.filter(o => o.sourceId === part.department + "-printing" &&
      o.spreadsheetId === part.documentId && o.sheetId === part.sheetId);
    for (const row of orders) {
      const o = {...row, localD1:true, productionTabComplete:false, assemblyShipmentId:shipmentId,
        printingSupplyId:part.documentId + ":" + part.sheetId, printingPositionId:row.uid + ":" + row.row};
      const source = catalogRouteSource(o, supply);
      const key = positionKey(o);
      if (!source || keys.has(key) || row.assemblyShipmentId !== shipmentId ||
          (row.printingPositionId && row.printingPositionId !== o.printingPositionId))
        invalidEdit(row.article + " · проверьте исходную привязку позиции.");
      keys.add(key);
      lines.push({department:part.department,article:o.article,quantity:o.quantity,store:o.shop,
        machine:o.machine,extension:o.extension,original:o});
    }
  }
  if (!lines.length) invalidEdit("В поставке нет позиций.");
  return {id, action:"create", status:"verified", createdAt:at, updatedAt:at, supply, lines,
    result:{id,action:"create",status:"verified",shipmentId,skippedLines:[],message:null}};
}

async function editState(scope,shipmentId,store,bindings) {
  const operation=supplyState(scope).active.find(o=>o.supply.id===shipmentId)
    ?? await archiveOperation(scope,shipmentId,store,bindings);
  const rows=excludeLocalRetiredPositions(localOrders([operation],scope.operations),localPositionRetirements(scope));
  const {supply}=operation;
  const planning=readPlanning(scope,[supply]).deadlines["shipment:"+shipmentId]||{};
  const shops=[...new Set(rows.map(o=>String(o.shop||"")))];
  const stamp=digest([supply,planning,rows.map(o=>[o.uid,o.row,o.sourceId,o.article,o.quantity,o.machine,o.extension,o.urgent,o.shop])]);
  return {operation,rows,view:{stamp,imported:!!supply.adopted&&!supply.editRevision,name:supply.name,market:shipmentMarketplace(supply.name),shop:shops.length===1?shops[0]:"",planning,
    history:[...scope.operations.values()].filter(r=>r.kind===amendmentKind&&r.value.shipmentId===shipmentId).map(r=>({at:r.value.at,actor:r.value.actor,summary:r.value.summary})).reverse()}};
}
export async function amendShipment(input,bindings,store,fetcher,actor) {
  const {shipmentId,stamp,operationId,changes=[],add=[],meta}=input;
  if(typeof shipmentId!=="string"||!productionShipmentId.test(shipmentId)||!shipmentId.startsWith("RITM-SUPPLY-"))invalidEdit("Не выбрана поставка.");
  if(input.action==="shipmentInfo")return (await editState(await store.localProductionScope({includeRegistry:true}),shipmentId,store,bindings)).view;
  if(input.explicitWriteApproval!==true||!idPattern.test(operationId||"")||!Array.isArray(changes)||!Array.isArray(add)||changes.length+add.length>500||
   (!changes.length&&!add.length&&!meta&&input.adopt!==true)||meta&&(changes.length||add.length))invalidEdit("Проверьте состав изменений.");
  const receiptScope=await store.operationReadScope(amendmentKind,operationId);
  const priorReceipt=receiptScope.operations.get(amendmentKind+":"+operationId)?.value;
  if(priorReceipt){if(priorReceipt.request!==digest(input))invalidEdit("Повторный запрос отличается.");return {summary:priorReceipt.summary}}
  const quantityOnly=changes.length>0&&!add.length&&!meta&&input.adopt!==true;
  return store.withScope(async scope=>{
    const prior=scope.operations.get(amendmentKind+":"+operationId)?.value;
    if(prior){if(prior.request!==digest(input))invalidEdit("Повторный запрос отличается.");return {summary:prior.summary}}
    const {operation,rows,view}=await editState(scope,shipmentId,store,bindings);
    if(view.stamp!==stamp)invalidEdit("Поставка изменилась. Откройте её заново.");
    const supply=structuredClone(operation.supply), summary=[], edits=[],lines=structuredClone(operation.lines);
    const revision=Math.max(store.now(),(scope.meta("localProductionRevision")||0)+1);
    const at=new Date(revision).toISOString();
    const recordAmendment=(importedDeadlines=false)=>{
      scope.putOperation(amendmentKind,{id:operationId,shipmentId,request:digest(input),edits,actor,at,summary,
        ...(importedDeadlines&&{importedDeadlines})});
      return {summary};
    };
    let rebind=false, pendingPlanning;
    if(meta){
      if(typeof meta.name!=="string"||meta.name.length>150||/[\x00-\x1f]/.test(meta.name)||typeof meta.urgent!=="boolean")invalidEdit("Проверьте название поставки.");
      const title=meta.name.replace(/🔥/gu,"").trim();
      const currentTitle=supply.name.replace(/🔥/gu,"").trim();
      const keepName=title===currentTitle&&meta.urgent===supply.name.includes("🔥");
      const name=keepName?supply.name:title+(meta.urgent?" 🔥":"");
      rebind=meta.market!==view.market||meta.shop!==view.shop;
      if((!keepName||rebind)&&(!["WB","OZON"].includes(meta.market)||shipmentMarketplace(name)!==meta.market||!["1","2"].includes(meta.shop)||supplyCatalogShop(name)!==meta.shop))invalidEdit("Укажите в названии один маркетплейс и магазин, например WB Москва (2 магазин).");
      if(name!==supply.name){checkSupplyName(scope,name,operation.id);summary.push(supply.name+" → "+name);if(supply.name.replace(/🔥/gu,"").trim()!==name.replace(/🔥/gu,"").trim())supply.titleRevision=revision;supply.name=name}
      if(rebind&&!view.shop)invalidEdit("Для смены магазина нужна одна подтверждённая привязка.");
      let dates;
      try{dates=validateDeadlines(meta.planning)}catch(e){invalidEdit(e.message)}
      if(["readyAt","packingAt","shipAt"].some(key=>(dates[key]??null)!==(view.planning[key]??null))){
        const planning=readPlanning(scope,[supply]);
        planning.deadlines["shipment:"+shipmentId]=dates;
        pendingPlanning=[{...planning,revision:planning.revision+1,updatedAt:at,updatedBy:actor}];
        supply.planning=dates;summary.push("Изменены сроки")
      }
      if(keepName&&!rebind&&input.adopt!==true){
        if(!pendingPlanning)invalidEdit("Нет изменений.");
        // A date edit advances the feed without adopting a historical roster.
        scope.meta("productionPlanning",pendingPlanning);
        scope.meta("localProductionRevision",revision);
        return recordAmendment(view.imported);
      }
    }
    const updates=new Map();
    for(const c of changes){
      const o=rows.find(o=>o.sourceId===c.sourceId&&o.uid===c.uid);
      if(!o||updates.has(o)||o.article!==c.article||o.quantity!==c.before||!validCount(c.quantity)||typeof c.urgent!=="boolean"||
        Object.keys(c).some(k=>!["article","uid","sourceId","before","quantity","urgent"].includes(k)))invalidEdit("Проверьте артикул, тираж и срочность.");
      if(c.quantity!==o.quantity||c.urgent!==!!o.urgent)updates.set(o,c)
    }
    const rename=supply.titleRevision===revision;
    const adopting=supply.adopted&&!supply.editRevision;
    if(input.adopt===true){
      if(!adopting||changes.length||add.length||meta)invalidEdit("Проверьте выбранную поставку.");
      summary.push("Подключена к управлению без изменения состава");
    }
    const affected=adopting||rebind||rename?rows:[...updates.keys()].filter(o=>updates.get(o).quantity!==o.quantity);
    if(affected.length){
      const res=await bindings.RITM_CONTROL_FACTS.fetch("https://ritm-position.internal/control",{method:"POST",body:JSON.stringify({shipment:shipmentId,checkCartons:rebind||rename})});
      if(!res.ok)invalidEdit("Участки не подтвердили выполненную работу.");
      const facts=await res.json();
      if(adopting||rebind||rename){
        if(facts.assembly.filter(a=>a.shipment===shipmentId).length!==rows.length ||
            facts.printing.filter(p=>supply.parts.some(part=>part.documentId+":"+part.sheetId===p.supply)).length!==rows.length)
          invalidEdit("Состав активных позиций в Печати и Сборке отличается от поставки. Проверьте синхронизацию.");
        if(adopting)operation.createdAt=supply.createdAt=at;
      }
      for(const o of affected){
        const src=catalogRouteSource(o,supply);
        const ps=facts.printing.filter(p=>p.supply===src?.supplyId&&p.rowId===src?.rowId);
        const as=facts.assembly.filter(a=>a.position===src?.assemblyPositionId&&a.shipment===shipmentId);
        const p=ps[0],a=as[0];
        if(!src||ps.length!==1||as.length!==1||p.article!==o.article||a.sku!==o.article||p.plan!==o.quantity||a.plan!==o.quantity||a.market!==view.market||a.store!==o.shop)
          invalidEdit(o.article+" · дождитесь сверки Печати и Сборки.");
        if(rebind && p.machine!==undefined && (p.machine!==o.machine || p.extension!==o.extension))
          invalidEdit(o.article+" · станок или расширение в Печати отличаются. Сверьте маршрут.");
        const next=updates.get(o)?.quantity||o.quantity;
        if((rename||rebind)&&(a.sent||a.cartonConflict||((a.allocated||a.boxed||a.worked||a.packed)&&a.cartonConflict!==0)))
          invalidEdit(o.article+" · проверьте общие короба и отгрузки. Изменения не внесены.");
        if(next<o.quantity&&(p.taken||[p.printed,p.cut,a.packed,a.boxed,a.sent].some(n=>!Number.isFinite(n)||n>next)))
          invalidEdit(o.article+" · есть работа или резерв. Уменьшение требует сверки остатка.");
        if(next!==o.quantity){
          const multiple=o.multiplicity;
          if(multiple&&((src.department==="roll"&&next%multiple)||(src.department==="box"&&o.machine?.toUpperCase()==="XEROX"&&o.sheetsInProduct&&next*o.sheetsInProduct%multiple)))
            invalidEdit(o.article+" · проверьте кратность "+multiple+" в справочнике.");
        }
      }
    }
    for(const [o,c] of updates){
      edits.push({uid:o.uid,sourceId:o.sourceId,article:o.article,quantity:c.quantity,urgent:c.urgent});
      summary.push(o.article+" · "+o.quantity+" → "+c.quantity+" шт."+(c.urgent?" 🔥":o.urgent?" · обычная":""))
    }
    const incoming=rebind?rows.map(o=>({article:o.article,quantity:o.quantity})):add;
    if(incoming.length){
      if(lines.filter(l=>l.department).length+add.length>500||incoming.length>500)invalidEdit("В поставке допускается до 500 активных позиций.");
      const seen=new Set(rebind?[]:lines.filter(l=>l.department).map(l=>canonicalArticle(l.article)));
      const market=shipmentMarketplace(supply.name), shop=meta?.shop||view.shop;
      if(!shop||!market)invalidEdit("Уточните магазин и маркетплейс.");
      const request=incoming.map(row=>{
        if(typeof row.article!=="string"||!validCount(row.quantity))invalidEdit("Проверьте артикулы и количество.");
        const article=canonicalArticle(market==="OZON"?row.article.replace(/(?:\s*\(OZ\))+\s*$/iu,""):row.article);
        if(!article||article.length>120||seen.has(article)||/^[=+@-]|[\x00-\x1f]/.test(article))invalidEdit(article+" · повтор или неверный артикул. Используйте изменение количества.");
        seen.add(article);return {article,quantity:row.quantity}
      });
      const routed=await new LocalSupplyPlan(scope,bindings,fetcher).routedLines({name:supply.name,lines:request});
      for(const [i,l] of routed.entries()){
        if(!rebind&&l.rounding)invalidEdit(l.article+" · выберите допустимый тираж: "+l.rounding.choices.map(c=>c.quantity).join(", "));
        if(!l.department||l.store!==shop||l.issue||!l.extension||canonicalArticle(l.article)!==request[i].article)invalidEdit(l.article+" · "+(l.issue||"проверьте магазин и расширение в справочнике."));
        if(rebind){
          const o=rows[i];
          if(l.department+"-printing"!==o.sourceId||l.machine!==o.machine||l.extension!==o.extension)invalidEdit(l.article+" · новый маршрут отличается. Сначала сверьте справочник.");
          edits.push({uid:o.uid,sourceId:o.sourceId,article:o.article,quantity:o.quantity,urgent:!!o.urgent,shop,productName:l.name||l.article,photoUrl:l.photoUrl||""});
        }else{
          if(!supply.parts.some(p=>p.department===l.department))supply.parts.push(...productionParts([l.department],scope));
          lines.push({...l,addedAt:revision});
          summary.push("+ "+l.article+" · "+l.quantity+" шт.")
        }
        supply.catalogStores={...supply.catalogStores,[canonicalArticle(l.article)]:shop};
      }
      if(rebind){supply.identityRevision=revision;summary.push(meta.market+" · магазин "+shop)}
    }
    if(!summary.length)invalidEdit("Нет изменений.");
    supply.editRevision=revision;
    const finalRows=localOrders([{...operation,supply,lines}],scope.operations);
    const steps=supply.parts.map(part=>({department:part.department,name:DEPARTMENTS[part.department].name,spreadsheetUrl:"",
      rows:finalRows.filter(o=>o.sourceId===part.department+"-printing").length,status:"verified",message:null}));
    const result={...operation.result,name:supply.name,steps,rows:finalRows.length,updatedAt:at};
    if(pendingPlanning)scope.meta("productionPlanning",pendingPlanning);
    scope.putOperation(kind,{...operation,updatedAt:at,supply,lines,result});
    scope.meta("localProductionRevision",revision);
    return recordAmendment();
  },{waitMs:5000,reportAdmission:true,
    ...(quantityOnly&&{loadScope:lease=>store.localProductionScope({lease,includeRegistry:true})})});
}
