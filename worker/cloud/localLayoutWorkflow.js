import { deliverLayoutChanges } from "./layoutCatalogMoves.js";
import { createHash } from "node:crypto";
import { machineDepartment } from "../../agent/productionSupplies.js";
import { printExtensionPattern } from "../../shared/productionRouting.js";
import { CloudError } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { assemblyV2Configured } from "./assemblyV2Transport.js";
import { setLayoutAvailability, setLayoutAvailabilityBatch } from "./layoutCatalogAvailability.js";
import { readLocalSupplyReceipts } from "./localProduction.js";
import { readLocalStockLists } from "./localStocks.js";
import { handoffLayoutBatch } from "./layoutBatchReview.js";
import { drainLayoutIntake } from "./layoutIntakeQueue.js";
import { approvedDesignArticles, designExtensions, field, isDesignExtension, isDesignSource, isDesignTask, keepsStandaloneLayoutCode, layoutPair, sharedApprovedRegistry, sharedLayoutArticle, visibleSharedLayoutTasks } from "./layout-workflow-store.js";
import {
  applyLayoutAction, createLayoutRequests, deleteLayoutEntry, editApprovedLayoutMultiples, editPendingLayoutExtension, followLayoutCatalogCode,
  installLayoutWorkflow, importLayoutRegistry,
  lookupApprovedLayouts, lookupSharedLayouts, readLayoutWorkflow, registerApprovedLayout, takeLayoutTask,
} from "./layout-workflow.js";

const sourceKinds = new Set(["supply", "stock"]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const canonical = value => String(value ?? "").trim().normalize("NFC").toLocaleUpperCase("ru-RU");
const personWords = value => canonical(value).replace(/Ё/g, "Е").split(/\s+/u);
const sourceMissing = () => new CloudError("layout_source_missing", "Действующая поставка или заявка не найдена.", 404);
const unavailable = () => new CloudError("layouts_unavailable", "Реестр макетов пока недоступен. Повторите проверку.", 503);
const pairKey = ({ article, extension }) => JSON.stringify([canonical(article), canonical(extension)]);
const printCatalogEditors = { box: "Бокс", roll: "Рулонная печать", cutter: "Резчик" };
const layoutCatalogEdits = new Set(["edit-approved", "edit-extension", "set-availability", "set-availability-batch"]);
const registerApprovedOptions = designExtensions.map(extension => ({ extension, unit: extension === "X" ? "xerox" : null }));

export const designPeople = Object.freeze({ designer: "Кирилл Хохлов", reviewer: "Константин Быков" });
export const isDesignPerson = (name, role) => {
  const words = personWords(name);
  return words.length >= 2 && words.length <= 3 && personWords(designPeople[role]).every(word => words.includes(word));
};
export const layoutWorkflowEnabled = bindings =>
  bindings.RITM_LOCAL_D1_PRODUCTION === "true" && bindings.RITM_LOCAL_LAYOUTS === "true";

function actorFor(principal) {
  if (!["owner", "manager"].includes(principal?.role) || principal.mustChangePin)
    throw new CloudError("layout_entry_required", "Войдите в главный РИТМ.", 401);
  const name = principal.displayName || principal.username || "РИТМ";
  const role = Object.keys(designPeople).find(key => isDesignPerson(name, key));
  return { id: principal.id, name: role ? designPeople[role] : name, role: role || "manager" };
}

function rowsFor(lines) {
  const rows = new Map();
  for (const line of lines || []) {
    const article = canonical(line.article);
    const extension = canonical(line.extension);
    const catalogMissing = line.catalogMissing === true;
    if (!article || !extension || (!catalogMissing && !isDesignExtension(extension)) ||
        !["box", "roll"].includes(line.department) || line.action === "skip") continue;
    const row = { article, extension, department: line.department,
      ...(catalogMissing && { catalogMissing }),
      ...(line.photoUrl && { photoUrl: line.photoUrl }) };
    rows.set(pairKey(row), row);
  }
  return [...rows.values()];
}

export async function checkLayoutRows(bindings, lines, source) {
  const rows = rowsFor(lines);
  const results = await lookupSharedLayouts(bindings, rows);
  const pairs = new Map(results.map(result => [pairKey(result), result]));
  const waiting = rows.filter(row => !pairs.get(pairKey(row))?.approved);
  const disabled = waiting.filter(row => pairs.get(pairKey(row))?.disabled)
    .map(row => ({ ...row, reason: pairs.get(pairKey(row)).disabled.disabledReason }));
  const sourceTask = row => {
    const task = pairs.get(pairKey(row))?.task;
    return !source || task?.sources?.some(link => link.id === source.id && link.kind === source.kind)
      ? task : null;
  };
  const missing = waiting.filter(row => !pairs.get(pairKey(row))?.disabled && (!source || !sourceTask(row)))
    .map(row => ({ ...row, missing: ["layout"] }));
  const tasks = rows.flatMap(row => {
    const task = sourceTask(row);
    return task ? [{ ...task, department: row.department }] : [];
  });
  return { status: "available", missing, readyCount: rows.length - waiting.length, tasks,
    ...(disabled.length && { disabled }) };
}

export async function checkLayoutPreview(bindings, preview) {
  if (!layoutWorkflowEnabled(bindings)) return preview;
  const rows = preview.lines || preview.changes || [];
  try { return { ...preview, layoutCheck: await checkLayoutRows(bindings, rows) }; }
  catch { return { ...preview, layoutCheck: { status: "unavailable", missing: [], readyCount: 0 } }; }
}

async function sourceRows(store, bindings, kind, id) {
  if (!sourceKinds.has(kind) || typeof id !== "string") throw sourceMissing();
  if (kind === "supply") {
    const key = id.replace(/^RITM-SUPPLY-/i, "");
    if (!uuid.test(key)) throw sourceMissing();
    const { active } = await readLocalSupplyReceipts(store);
    const value = active.find(receipt => canonical(receipt.id) === canonical(key));
    if (!value) throw sourceMissing();
    return {
      source: { id: value.supply.id, kind, name: value.supply.name },
      rows: value.lines,
      printingIds: value.supply.parts.map(part => `${part.documentId}:${part.sheetId}`),
    };
  }
  const key = id.toLowerCase();
  if (!uuid.test(key)) throw sourceMissing();
  const lists = await Promise.all(["box", "roll"].map(department =>
    readLocalStockLists(store, department, bindings.RITM_LOCAL_STOCK_SEED)));
  const matching = lists.flatMap(report => report.lists).filter(list => list.id.startsWith(`ritm-stock-${key}:`));
  if (!matching.length) throw sourceMissing();
  return {
    source: { id: key, kind, name: matching[0].name },
    rows: matching.flatMap(list => list.orders.map(order => ({ ...order, department: list.department }))),
    printingIds: matching.map(list => list.id),
  };
}

function idempotencyKey(...values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

const layoutActionId = (actor, input) =>
  idempotencyKey(actor.id, input.action, input.article, input.extension, input.expectedRevision);

const layoutRequestKeys = (pairs, states) => {
  const deleted = new Map(states.filter(row => row.deletedRevision > 0).map(row => [pairKey(row), row.deletedRevision]));
  return pairs.map(pair => {
    const revision = deleted.get(pairKey(pair));
    return revision ? JSON.stringify([pair.article, pair.extension, revision]) : pairKey(pair);
  }).sort();
};

export async function requestSourceLayouts(bindings, store, kind, id, actor, { queuedAt, movedArticle } = {}) {
  const { source, rows } = await sourceRows(store, bindings, kind, id);
  const candidates = rowsFor(movedArticle
    ? rows.filter(line => canonical(line.article) === canonical(movedArticle))
      .map(line => ({ ...line, extension: "X", department: "box" }))
    : rows);
  const states = await lookupSharedLayouts(bindings, candidates);
  const disabled = new Set(states.filter(row => row.disabled).map(pairKey));
  const approved = new Set(states.filter(row => row.approved).map(pairKey));
  const needs = candidates.filter(row => !disabled.has(pairKey(row)) && !(movedArticle && approved.has(pairKey(row))));
  if (!needs.length) return;
  await createLayoutRequests(bindings, {
    requestId: idempotencyKey(actor.id, source.kind, source.id, layoutRequestKeys(needs, states)),
    source, rows: needs,
  }, { actor: { ...actor, role: "manager" }, queuedAt });
}

export async function reconcileLayoutIntake(bindings, store) {
  if (!layoutWorkflowEnabled(bindings)) return;
  return drainLayoutIntake(store, bindings.DB, (row, queuedAt) =>
    requestSourceLayouts(bindings, store, row.sourceKind, row.sourceId, { id: "local-layout-intake", name: "РИТМ" }, { queuedAt, movedArticle: row.movedArticle }));
}

async function queryLayoutFiles(bindings, route, input) {
  const response = await bindings.RITM_LOCAL_LAYOUT_FILES?.fetch(`https://ritm-layout.internal/${route}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  if (!response?.ok || !response.headers.get("content-type")?.includes("application/json")) throw unavailable();
  return response.json();
}

const findLayoutFile = (bindings, { article, extension }) => queryLayoutFiles(bindings, "find", { article, extension });

async function findLayoutBatchFiles(bindings, targets) {
  const { rows } = await queryLayoutFiles(bindings, "find-batch", { rows: [...targets.values()] });
  if (!Array.isArray(rows) || rows.length !== targets.size || rows.some(row => typeof row?.found !== "boolean")) throw unavailable();
  return new Map([...targets.keys()].map((key, index) => [key, rows[index]]));
}

function standalonePair(input) {
  const extension = typeof input?.extension === "string" ? input.extension.trim() : input?.extension;
  const pair = layoutPair({ ...input, extension }, true);
  const filePart = /^[\p{L}\p{N}._() -]{1,140}$/u;
  if ([pair.article, pair.extension].filter(Boolean).some(value => !filePart.test(value) || value.includes("..")))
    throw new CloudError("layout_invalid", "Проверьте артикул и расширение для имени файла .cdr.", 400);
  return pair;
}

async function catalogExtensionsFor(bindings, articles, fetcher, { allowPartialBatches = false, ...options } = {}, readCatalog = readAssemblyProductionCatalog) {
  const keys = [...new Set(articles.map(article => sharedLayoutArticle(canonical(article))))];
  const catalog = new Map();
  for (let offset = 0; offset < keys.length; offset += 500) {
    const batch = keys.slice(offset, offset + 500);
    const markets = await Promise.all(["OZON", "WB"].map(async market => {
      try {
        return await readCatalog(bindings, market, batch, fetcher, options);
      } catch (error) {
        if (!allowPartialBatches) throw error;
        return null;
      }
    }));
    // Both marketplaces must reply for this batch before its results can
    // establish a unique code. Other batches can still be displayed.
    if (markets.some(entries => entries === null)) continue;
    for (const entry of markets.flat()) {
      const article = sharedLayoutArticle(canonical(entry.article));
      const extensions = catalog.get(article) || new Set();
      const extension = canonical(entry.printExtension);
      extensions.add(extension.startsWith("#") ? "" : extension);
      catalog.set(article, extensions);
    }
  }
  for (const article of articles) {
    const extensions = catalog.get(sharedLayoutArticle(canonical(article)));
    if (extensions) catalog.set(article, extensions);
  }
  return catalog;
}

const confirmedCatalogExtension = extensions => extensions?.size === 1 ? [...extensions][0] : "";

function displayCatalogExtension(extensions) {
  const known = [...(extensions ?? [])].filter(Boolean);
  return known.length === 1 ? known[0] : "";
}

export async function followLayoutCatalogChanges(bindings, changes, fetcher, readCatalog) {
  if (!layoutWorkflowEnabled(bindings)) return;
  const candidates = changes.flatMap(({ id, createdAt, before, after }) => {
    const article = canonical(after.article).replace(/\s*\(OZ\)$/u, "");
    const from = canonical(before.printExtension), to = canonical(after.printExtension);
    if (!article || article.length > 120 || /[\\/<>:"|?*#]/u.test(article) ||
        canonical(before.article) !== canonical(after.article) || from === to ||
        !printExtensionPattern.test(from) || !printExtensionPattern.test(to)) return [];
    return [{ requestId: idempotencyKey("catalog-layout-extension", id, article, from, to), article, from, to, changedAt: createdAt }];
  });
  if (!candidates.length) return;
  const extensions = await catalogExtensionsFor(bindings, candidates.map(pair => pair.article), fetcher, { timeout: 2500 }, readCatalog);
  for (const candidate of candidates) {
    if (confirmedCatalogExtension(extensions.get(candidate.article)) === candidate.to)
      await followLayoutCatalogCode(bindings, candidate);
  }
}

async function handoffCatalogCodes(bindings, pairs, fetcher) {
  if (!assemblyV2Configured(bindings)) return new Map();
  const states = await lookupApprovedLayouts(bindings, pairs);
  const candidates = states.filter(({ article, task }) => article.length <= 120 && task &&
    !task.extensionCorrectedByReviewer && !keepsStandaloneLayoutCode(task));
  const extensions = await catalogExtensionsFor(bindings, candidates.map(pair => pair.article), fetcher, { timeout: 2500 }).catch(() => {
    throw new CloudError("layout_catalog_unavailable", "Не удалось сверить код печати со справочником. Повторите передачу на проверку.", 503);
  });
  const codes = new Map();
  for (const pair of candidates) {
    const extension = confirmedCatalogExtension(extensions.get(pair.article));
    if (printExtensionPattern.test(extension)) codes.set(pairKey(pair), extension);
  }
  return codes;
}

async function registrationOptionsFor(bindings, article, fetcher) {
  if (article.length > 120) return [];
  article = sharedLayoutArticle(article);
  const markets = await Promise.all(["OZON", "WB"].map(market =>
    readAssemblyProductionCatalog(bindings, market, [article], fetcher, { timeout: 2500 }))).catch(() => []);
  const byExtension = new Map();
  for (const entry of markets.flat()) {
    if (sharedLayoutArticle(canonical(entry.article)) !== article) continue;
    const extension = canonical(entry.printExtension);
    if (!printExtensionPattern.test(extension)) continue;
    const units = byExtension.get(extension) || new Set();
    const machine = canonical(entry.machine);
    units.add(machineDepartment(machine) === "roll" ? "roll" : machine === "XEROX" ? "xerox" : null);
    byExtension.set(extension, units);
  }
  return [...byExtension].map(([extension, units]) => ({ extension,
    unit: extension === "X" ? "xerox" : units.size === 1 ? [...units][0] : null }));
}

async function standaloneRouting(bindings, pairs, fetcher) {
  const catalog = await catalogExtensionsFor(bindings, pairs.filter(pair => !isDesignExtension(pair.extension))
    .map(pair => pair.article), fetcher);
  const eligible = [], skipped = [];
  for (const pair of pairs) {
    const extensions = catalog.get(pair.article);
    if (!extensions && !pair.extension) {
      skipped.push({ ...pair, reason: "extension_required" });
      continue;
    }
    if (isDesignExtension(pair.extension)) {
      eligible.push(pair);
      continue;
    }
    if (!extensions) {
      eligible.push({ ...pair, catalogMissing: true });
      continue;
    }
    const extension = pair.extension || confirmedCatalogExtension(extensions);
    if (isDesignExtension(extension)) eligible.push({ ...pair, extension });
    else skipped.push({ ...pair, extension, reason: extension ? "disallowed" : "extension_unresolved" });
  }
  return { pairs: eligible, skipped };
}

async function createStandaloneLayout(bindings, input, actor, fetcher) {
  const { pairs: [pair], skipped } = await standaloneRouting(bindings, [standalonePair(input)], fetcher);
  if (!pair) return { ok: true, created: false, task: null, skipped };
  const alreadyApproved = () => new CloudError("layout_already_approved", "Макет для этого артикула и расширения уже подтверждён.", 409);
  const [before] = await lookupSharedLayouts(bindings, [pair]);
  if (before.disabled) throw new CloudError("layout_disabled", "Макет отключён. Включите его во вкладке «Все макеты».", 409);
  if (before.approved) throw alreadyApproved();
  if (before.task) return { ok: true, created: false, task: before.task };
  const id = idempotencyKey("standalone", pair.article, pair.extension);
  const result = await createLayoutRequests(bindings, {
    requestId: idempotencyKey("standalone-create", actor.id, id, ...(before.deletedRevision ? [before.deletedRevision] : [])),
    source: { id, kind: "standalone", name: "Без поставки" },
    rows: [pair],
  }, { actor: { ...actor, role: "manager" } });
  const [current] = await lookupSharedLayouts(bindings, [pair]);
  if (current.approved) throw alreadyApproved();
  if (!current.task) throw unavailable();
  return { ok: true, created: result.created === 1, task: current.task };
}

async function createStandaloneLayoutBatch(bindings, input, actor, fetcher) {
  if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > 5000)
    throw new CloudError("layout_invalid", "Добавьте от 1 до 5000 артикулов.", 400);
  const requested = input.rows.map((row, index) => {
    try {
      return standalonePair(row);
    } catch (error) {
      if (error?.code === "layout_invalid")
        throw new CloudError(error.code, `Строка ${index + 1}. ${error.message}`, 400);
      throw error;
    }
  });
  const explicit = new Set(requested.filter(pair => pair.extension).map(pair => pair.article));
  const originals = new Map(requested.filter(pair => pair.extension || !explicit.has(pair.article))
    .map(pair => [pairKey(pair), pair]));
  const { pairs: eligible, skipped } = await standaloneRouting(bindings, [...originals.values()], fetcher);
  if (!eligible.length) return { ok: true, created: 0, tasks: [], approved: [], skipped, source: null };
  const approvedPairs = states => states.filter(row => row.approved).map(({ article, extension }) => ({ article, extension }));
  const id = idempotencyKey("standalone-batch", actor.id, [...originals.keys()].sort());
  const source = { id, kind: "standalone", name: "Без поставки" };
  const articlesOnly = new Set([...originals.values()].filter(pair => !pair.extension).map(pair => pair.article));
  let candidates = eligible;
  if (articlesOnly.size) {
    const { tasks } = await readLayoutWorkflow(bindings, { source, tasksOnly: true });
    candidates = eligible.map(pair => {
      if (!articlesOnly.has(pair.article)) return pair;
      const existing = tasks.filter(task => task.article === pair.article);
      return existing.length === 1 ? { article: pair.article, extension: existing[0].extension } : pair;
    });
  }
  const states = await lookupSharedLayouts(bindings, [...new Map(candidates.map(pair => [pairKey(pair), pair])).values()]);
  const prior = states.filter(row => !row.disabled);
  const pairs = prior.map(({ article, extension }) => ({ article, extension }));
  for (const { article, extension } of states.filter(row => row.disabled))
    skipped.push({ article, extension, reason: "disabled" });
  const existing = prior.filter(row => row.task?.sources?.some(link => link.id === source.id && link.kind === source.kind));
  const attachedBefore = new Set(existing.map(pairKey));
  if (prior.every(row => row.approved || attachedBefore.has(pairKey(row))))
    return { ok: true, created: 0, tasks: existing.map(row => row.task),
      approved: approvedPairs(prior).filter(pair => !attachedBefore.has(pairKey(pair))), skipped,
      source: existing.length ? source : null };
  const { created } = await createLayoutRequests(bindings, {
    requestId: idempotencyKey("standalone-batch-create", id, layoutRequestKeys(pairs, prior)), source, rows: pairs,
  }, { actor: { ...actor, role: "manager" } });
  const state = await lookupSharedLayouts(bindings, pairs);
  const tasks = state.filter(row => row.task?.sources
    .some(link => link.id === source.id && link.kind === source.kind)).map(row => row.task);
  const attached = new Set(tasks.map(pairKey));
  const approved = approvedPairs(state).filter(row => !attached.has(pairKey(row)));
  const newWork = prior.some(row => !row.task && !row.approved);
  return { ok: true, created: newWork ? created : 0, tasks, approved, skipped, source: tasks.length ? source : null };
}

async function editLayoutCatalog(bindings, input, actor, fetcher) {
  if (actor.role !== "reviewer")
    throw new CloudError("layout_role", "Редактировать параметры макета может только проверяющий.", 403);
  if (input.action === "edit-extension") {
    const pair = layoutPair(input, true);
    const nextExtension = canonical(input.nextExtension);
    const requestId = idempotencyKey(layoutActionId(actor, { ...input, ...pair }), nextExtension);
    const result = await editPendingLayoutExtension(bindings, { ...input, ...pair, nextExtension, requestId },
      { actor: { ...actor, name: designPeople.reviewer } });
    await deliverLayoutChanges(bindings, fetcher);
    return { ok: true, ...result };
  }
  if (input.action === "set-availability-batch") return setLayoutAvailabilityBatch(bindings, input, actor);
  if (input.action === "set-availability") {
    return { ok: true, task: await setLayoutAvailability(bindings, input, actor) };
  }
  return { ok: true, ...await editApprovedLayoutMultiples(bindings,
    { ...input, requestId: layoutActionId(actor, input) }, { actor }) };
}

async function applyLocalLayoutAction(bindings, store, input, actor, fetcher) {
  if (input.action === "take") {
    const pair = layoutPair(input, true);
    const requestId = layoutActionId(actor, { ...input, ...pair });
    return { ok: true, ...await takeLayoutTask(bindings, { ...input, requestId }, { actor }) };
  }
  if (input.action === "delete-layout") {
    const pair = layoutPair(input, true);
    const requestId = layoutActionId(actor, { ...input, ...pair });
    return { ok: true, ...await deleteLayoutEntry(bindings, { ...input, requestId }, { actor }) };
  }
  let catalogExtension;
  if (input.action === "handoff" && actor.role === "designer") {
    const pair = layoutPair(input, true);
    catalogExtension = (await handoffCatalogCodes(bindings, [pair], fetcher)).get(pairKey(pair));
  }
  let clearMissingFilePath = false;
  if (input.action === "approve" && actor.role === "reviewer") {
    const [{ task }] = await lookupApprovedLayouts(bindings, [input]);
    if (task?.status === "review" && task.revision === input.expectedRevision) {
      if (!task.handedOffAt || !task.filePath)
        throw new CloudError("layout_file_unconfirmed", "Передача файла .cdr не подтверждена. Верните макет Кириллу на доработку.", 409);
      const file = await findLayoutFile(bindings, input);
      if (typeof file?.found !== "boolean") throw unavailable();
      if (file.ambiguous === true || (file.found && canonical(file.path) !== canonical(task.filePath)))
        throw new CloudError("layout_file_changed", "В папке найден другой файл или несколько файлов. Верните макет Кириллу на доработку.", 409);
      // The reviewer can take the handed-off file out of the intake folder to check it.
      clearMissingFilePath = !file.found;
      for (const source of task.sources) {
        if (source.kind === "standalone") continue;
        let entry;
        try { entry = await sourceRows(store, bindings, source.kind, source.id); }
        catch (error) {
          if (error?.code === "layout_source_missing") continue;
          throw error;
        }
        const waiting = entry.rows.filter(row => row.layoutMultiplicityPending === true && pairKey(row) === pairKey(input));
        for (const row of waiting) {
          const value = row.department === "roll" ? input.rollMultiple ?? task.rollMultiple
            : input.xeroxMultiple ?? task.xeroxMultiple;
          if (!Number.isSafeInteger(value) || value <= 0)
            throw new CloudError("layout_multiple_required", "Укажите кратность для участка, где ожидают этот макет.", 400);
        }
      }
    }
  }
  const result = await applyLayoutAction(bindings, { ...input, requestId: layoutActionId(actor, input) }, {
    actor, findFile: pair => findLayoutFile(bindings, pair), clearMissingFilePath, catalogExtension,
  });
  if (input.action === "handoff" && result.task?.extension !== input.extension) await deliverLayoutChanges(bindings, fetcher);
  return { ok: true, ...result };
}

export async function printingLayoutCatalog({ bindings, store, url, input, fetcher }) {
  const department = url.searchParams.get("department");
  if (!Object.hasOwn(printCatalogEditors, department))
    throw new CloudError("layout_employee_required", "Войдите на участок Печати.", 403);
  const canReview = department === "box";
  const canEditApproved = canReview && url.searchParams.get("reviewer") === "1";
  const actor = { id: "printing:" + department, name: printCatalogEditors[department], role: canReview ? "reviewer" : "observer" };
  const capabilities = { canEditApproved, canRegisterApproved: canReview, canDeleteLayout: canReview,
    ...(canReview && { registerApprovedOptions }) };
  if (input) {
    if (canReview && ["approve", "return", "delete-layout"].includes(input.action)) return applyLocalLayoutAction(bindings, store, input, actor);
    if (canReview && input.action === "register-approved")
      return { ok: true, ...await registerApprovedLayout(bindings, input, { actor }) };
    if (layoutCatalogEdits.has(input.action)) {
      return editLayoutCatalog(bindings, input, { ...actor, role: canEditApproved ? "reviewer" : "observer" }, fetcher);
    }
    throw new CloudError("layout_employee_required", "Для этого действия войдите под своей учётной записью.", 403);
  }
  const view = url.searchParams.get("view");
  if (view === "capabilities") return { ok: true, ...capabilities };
  if (view === "register-options") {
    if (!canReview) throw new CloudError("layout_employee_required", "Добавление готовых макетов доступно на участке Бокс.", 403);
    const article = field(url.searchParams.get("article"), 240, "Артикул").toUpperCase();
    return { ok: true, options: await registrationOptionsFor(bindings, article, fetcher) };
  }
  return { ...await readLayoutWorkspace(bindings, url, actor.role, fetcher), access: "printing",
    canReview, ...capabilities };
}

export async function localLayoutApi({ bindings, store, url, input, principal, printingUrl, fetcher }) {
  if (!layoutWorkflowEnabled(bindings)) throw unavailable();
  const actor = actorFor(principal);
  const sourceKind = url.searchParams.get("sourceKind");
  const sourceId = url.searchParams.get("sourceId");
  if (input?.action === "create-standalone") return Object.hasOwn(input, "rows")
    ? createStandaloneLayoutBatch(bindings, input, actor, fetcher) : createStandaloneLayout(bindings, input, actor, fetcher);
  if (input?.action === "handoff-batch") return handoffLayoutBatch(input, actor, {
    catalogCodes: pairs => handoffCatalogCodes(bindings, pairs, fetcher),
    findFiles: targets => findLayoutBatchFiles(bindings, targets),
    commit: (action, findFile, catalogExtension) => applyLayoutAction(bindings,
      { ...action, requestId: layoutActionId(actor, action) }, { actor, findFile, catalogExtension }),
  });
  if (input?.action === "request") {
    await requestSourceLayouts(bindings, store, input.sourceKind, input.sourceId, actor);
    const current = await sourceRows(store, bindings, input.sourceKind, input.sourceId);
    return layoutSourceView(bindings, current, printingUrl);
  }
  if (input) {
    if (layoutCatalogEdits.has(input.action))
      return editLayoutCatalog(bindings, input, actor, fetcher);
    return applyLocalLayoutAction(bindings, store, input, actor, fetcher);
  }
  if (sourceKind || sourceId) {
    const current = await sourceRows(store, bindings, sourceKind, sourceId);
    return layoutSourceView(bindings, current, printingUrl);
  }
  return {
    ...await readLayoutWorkspace(bindings, url, actor.role === "manager" ? "observer" : actor.role, fetcher),
    canCreate: true,
    canEditApproved: actor.role === "reviewer",
    canDeleteLayout: actor.role === "reviewer",
  };
}

export async function readLayoutWorkspace(bindings, url, role, fetcher) {
  const view = url.searchParams.get("view");
  const search = sharedLayoutArticle(canonical(url.searchParams.get("q") || ""));
  const [{ tasks, catalog }, all] = await Promise.all([
    readLayoutWorkflow(bindings, { search, tasksOnly: view !== "catalog" }),
    search ? readLayoutWorkflow(bindings, { tasksOnly: true }) : null,
  ]);
  const [designTasks, allDesignTasks, approvedArticles] = await Promise.all([
    visibleSharedLayoutTasks(bindings, tasks.filter(isDesignTask)),
    all ? visibleSharedLayoutTasks(bindings, all.tasks.filter(isDesignTask)) : null,
    approvedDesignArticles(bindings, all?.tasks ?? tasks),
  ]);
  const inQueue = task => task.status !== "designer" || !approvedArticles.has(sharedLayoutArticle(task.article));
  const rows = view === "catalog" ? sharedApprovedRegistry(catalog) : designTasks.filter(inQueue);
  const taskCounts = { new: 0, designer: 0, review: 0 };
  for (const task of allDesignTasks || designTasks) {
    if (!inQueue(task)) continue;
    if (task.status === "designer") taskCounts[task.designerStartedAt ? "designer" : "new"]++;
    if (task.status === "review") taskCounts.review++;
  }
  const articles = rows.map(row => row.article).filter(article => article.length <= 120);
  const extensions = await catalogExtensionsFor(bindings, articles, fetcher, {
    timeout: 2500, allowPartialBatches: true,
  }).catch(() => new Map());
  // The approved registry can display a known code when another card has no
  // code. Designer tasks still need the same strict consensus as handoff.
  const extensionForDisplay = view === "catalog" ? displayCatalogExtension : confirmedCatalogExtension;
  return {
    ok: true, role, taskCounts,
    rows: rows.map(row => {
      const catalogExtension = extensionForDisplay(extensions.get(row.article));
      return {
        ...row, status: row.status || "approved",
        ...(row.status !== "approved" && keepsStandaloneLayoutCode(row) && { keepStandaloneCode: true }),
        ...(catalogExtension && catalogExtension !== row.extension && { catalogExtension }),
        photoUrl: "/api/printing-layouts?view=photo&article=" + encodeURIComponent(row.article),
      };
    }),
  };
}

async function layoutSourceView(bindings, current, printingUrl) {
  const { tasks, ...layoutCheck } = await checkLayoutRows(bindings, current.rows, current.source);
  const url = new URL("/layouts", printingUrl);
  if (tasks.length === 1) {
    url.searchParams.set("article", tasks[0].article);
    url.searchParams.set("task", tasks[0].id);
  } else if (tasks.length > 1) {
    url.searchParams.set("sourceKind", current.source.kind);
    url.searchParams.set("sourceId", current.source.id);
  }
  return { ok: true, layoutCheck, tasks, url: url.href };
}

export async function layoutPrintingStatuses(bindings, store) {
  const { tasks: allTasks, catalog } = await readLayoutWorkflow(bindings);
  const tasks = await visibleSharedLayoutTasks(bindings, allTasks.filter(isDesignTask));
  const kinds = new Set(tasks.flatMap(task => task.sources.map(source => source.kind)));
  const [supplies, ...stock] = await Promise.all([
    kinds.has("supply") ? readLocalSupplyReceipts(store) : { active: [] },
    ...["box", "roll"].map(department => kinds.has("stock")
      ? readLocalStockLists(store, department, bindings.RITM_LOCAL_STOCK_SEED) : { lists: [] }),
  ]);
  const printingIds = new Map(supplies.active.map(({ supply }) => [
    "supply:" + supply.id, supply.parts.map(part => `${part.documentId}:${part.sheetId}`),
  ]));
  for (const set of stock) for (const list of set.lists) {
    const batch = /^ritm-stock-([a-f0-9-]{36}):[12]$/i.exec(list.id)?.[1];
    if (!batch || !uuid.test(batch)) continue;
    const key = "stock:" + batch;
    printingIds.set(key, [...(printingIds.get(key) || []), list.id]);
  }
  const taskIds = new Set(tasks.map(row => row.id));
  return {
    ok: true,
    requiredExtensions: designExtensions,
    rows: [
      ...tasks.map(task => ({
        id: task.id, article: task.article, extension: task.extension, status: task.disabled ? "disabled" : task.status,
        ...(task.disabled && { disabledReason: task.disabledReason }),
        department: task.sources?.find(source => source.department)?.department,
        ...(task.status === "approved" && { rollMultiple: task.rollMultiple, xeroxMultiple: task.xeroxMultiple }),
        sources: task.sources.filter(source => isDesignSource(task.extension, source)).map(source => ({
          id: source.id, kind: source.kind, name: source.name,
          printingIds: printingIds.get(`${source.kind}:${source.id}`) || [],
        })),
      })),
      ...catalog.filter(row => !taskIds.has(row.id) &&
        (!row.extension || row.source === "import" || row.disabled || row.registeredApproved)).map(row => ({
        article: row.article, extension: row.extension,
        ...(row.disabled ? { status: "disabled", disabledReason: row.disabledReason } : { status: "approved" }),
        ...(row.registeredApproved && !row.disabled &&
          { rollMultiple: row.rollMultiple, xeroxMultiple: row.xeroxMultiple }),
      })),
    ],
  };
}

export async function layoutCatalogMultiplicities(bindings, rows) {
  if (!Array.isArray(rows) || rows.length > 1000) throw unavailable();
  const pairs = rows.map(row => ({ article: canonical(row.article), extension: canonical(row.extension) }));
  const values = await lookupSharedLayouts(bindings, pairs);
  return {
    ok: true,
    rows: values.flatMap(({ article, extension, approved }) => approved
      ? [{ article, extension, rollMultiple: approved.rollMultiple, xeroxMultiple: approved.xeroxMultiple }]
      : []),
  };
}

export async function initializeLocalLayouts(bindings, seed) {
  await installLayoutWorkflow(bindings.DB);
  if (await bindings.DB.prepare("SELECT value FROM cloud_state WHERE key='layoutWorkflowSeedV1'").first()) return;
  const result = await importLayoutRegistry(bindings, { rows: seed.rows }, {
    actor: { id: "layout-seed", name: "Перенос проверенных макетов", role: "manager" },
  });
  await bindings.DB.prepare("INSERT OR IGNORE INTO cloud_state (key,value,updated_at) VALUES ('layoutWorkflowSeedV1',?,?)")
    .bind(JSON.stringify({ date: seed.capturedAt, result }), Date.now()).run();
}
