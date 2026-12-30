import { layoutChangeSchema } from "./layoutCatalogMoves.js";
import { CloudError } from "./access.js";
import { printExtensionPattern } from "../../shared/productionRouting.js";
import { deletedLayoutRevisionSql, field, invalid, isDesignTask, layoutDb, layoutPair, lookupSharedLayouts, multiple, sharedLayoutArticle, sourcesSql, taskFrom, workflowDatesSql } from "./layout-workflow-store.js";
export { installLayoutWorkflow, readLayoutWorkflow, lookupApprovedLayouts, lookupSharedLayouts, readLayoutEvents, ackLayoutEvent } from "./layout-workflow-store.js";

function requireActor(actor, role) {
  if (actor?.role !== role || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new CloudError("layout_role", "Это действие доступно сотруднику соответствующего участка.", 403);
  }
  return { id: field(actor.id, 240, "Сотрудник"), name: field(actor.name || actor.id, 240, "Имя"), role };
}

function conflict() {
  return new CloudError("layout_conflict", "Состояние задания изменилось. Обновите список макетов.", 409);
}

async function checkSharedPending(bindings, article, extension) {
  const [state] = await lookupSharedLayouts(bindings, [{ article, extension }]);
  if (state.approved || state.disabled || state.task && state.task.article !== article)
    throw new CloudError("layout_conflict", "У этого артикула есть общий макет WB и Ozon. Обновите список макетов.", 409);
}

async function receipt(db, id, intent) {
  const saved = await db.prepare("SELECT intent,result FROM ritm_layout_commands WHERE id=?").bind(id).first();
  if (!saved) return null;
  if (saved.intent !== intent) throw new CloudError("layout_request_conflict", "Этот запрос уже использован для другого действия.", 409);
  return JSON.parse(saved.result);
}

async function execute(db, id, intent, statements, expectedState) {
  try {
    await db.batch(statements);
  } catch (error) {
    const saved = await receipt(db, id, intent);
    if (saved) return saved;
    if (expectedState && !await expectedState()) throw conflict();
    throw error;
  }
  return receipt(db, id, intent);
}

function department(value) {
  if (value == null || value === "") return "";
  if (value !== "roll" && value !== "box") invalid("Проверьте участок производства.");
  return value;
}

function cleanSource(source) {
  if (!["supply", "stock", "standalone"].includes(source?.kind)) invalid("Укажите источник задания.");
  const section = department(source.department);
  return { id: field(source.id, 240, "Источник"), kind: source.kind, name: field(source.name, 300, "Название"),
    ...(section && { department: section }) };
}

function uniqueRows(entries, limit, normalize) {
  if (!Array.isArray(entries) || !entries.length || entries.length > limit) invalid("Проверьте количество строк.");
  const unique = new Map();
  for (const raw of entries) {
    const row = normalize(raw);
    const key = JSON.stringify([row.article, row.extension, row.department]);
    if (unique.has(key) && JSON.stringify(unique.get(key)) !== JSON.stringify(row)) {
      invalid("Для одного макета переданы разные кратности.");
    }
    unique.set(key, row);
  }
  return [...unique.entries()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([,row]) => row);
}

export async function createLayoutRequests(bindings, input, { actor, queuedAt = null } = {}) {
  const db = layoutDb(bindings);
  const manager = requireActor(actor, "manager");
  const id = field(input?.requestId, 240, "Идентификатор запроса");
  const source = cleanSource(input.source);
  const rows = uniqueRows(input.rows, 5000, raw => ({
    ...layoutPair(raw, source.kind === "standalone"), department: department(raw.department ?? input.source.department),
    ...(raw.catalogMissing === true && { catalogMissing: true }),
  }));
  const intent = JSON.stringify(["request", manager.id, source, rows]);
  const existing = await receipt(db, id, intent);
  if (existing) return existing;
  const now = new Date().toISOString();
  const states = await lookupSharedLayouts(bindings, rows);
  const resolved = new Map();
  for (const [index, row] of rows.entries()) {
    const state = states[index];
    const existingLayout = state.approved || state.disabled || state.task;
    const article = existingLayout?.article || (state.deletedRevision ? row.article : sharedLayoutArticle(row.article));
    const next = { ...row, article };
    const identity = JSON.stringify([next.article, next.extension, next.department]);
    const prior = resolved.get(identity);
    resolved.set(identity, { ...next, ...(prior?.catalogMissing && { catalogMissing: true }) });
  }
  const data = JSON.stringify([...resolved.values()]);
  // Only new work creates a request notification. Other supplies that need the
  // same variant retain their own links, including when a request is retried.
  const create = db.prepare(`INSERT INTO ritm_layout_workflow
    (article,extension,status,source,revision,updated_at,updated_by,created_command,last_command)
    SELECT DISTINCT value->>'$.article',value->>'$.extension','designer','manual',
      ${deletedLayoutRevisionSql("j.value->>'$.article'", "j.value->>'$.extension'")}+1,?,?,?,?
    FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM ritm_layout_workflow w
      WHERE w.article=j.value->>'$.article' AND w.extension='' AND w.status='approved'
        AND ${deletedLayoutRevisionSql("j.value->>'$.article'", "j.value->>'$.extension'")}=0)
      AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM ritm_layout_deletions d WHERE d.article=j.value->>'$.article'
        AND d.extension=j.value->>'$.extension' AND d.deleted_at>=?))
    ON CONFLICT(article,extension) DO NOTHING`).bind(now, manager.name, id, id, data, queuedAt, queuedAt);
  const link = db.prepare(`INSERT INTO ritm_layout_sources(article,extension,kind,source_id,name,department,added_command)
    SELECT w.article,w.extension,?,?,?,value->>'$.department',? FROM json_each(?) j
    JOIN ritm_layout_workflow w ON w.article=j.value->>'$.article' AND w.extension=j.value->>'$.extension'
    WHERE w.source='manual' AND (? <> 'standalone' OR w.status <> 'approved')
      AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM ritm_layout_deletions d WHERE d.article=w.article
        AND d.extension=w.extension AND d.deleted_at>=?))
    ON CONFLICT DO NOTHING`).bind(source.kind, source.id, source.name, id, data, source.kind, queuedAt, queuedAt);
  const event = db.prepare(`INSERT INTO ritm_layout_events(id,kind,created_at,payload)
    SELECT ?,'request',?,json_object('id',?,'kind','request','createdAt',?,'source',json(?),
      'articles',json_group_array(json_object('article',article,'extension',extension)),
      'comment',null,'filePath',null)
    FROM (SELECT article,extension FROM ritm_layout_workflow WHERE created_command=? ORDER BY article,extension)
    HAVING count(*)>0`).bind(id, now, id, now, JSON.stringify(source), id);
  const record = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result)
    VALUES(?,?,json_object('created',(SELECT count(*) FROM ritm_layout_workflow WHERE created_command=?),
      'linked',(SELECT count(*) FROM ritm_layout_sources WHERE added_command=?),
      'eventId',(SELECT id FROM ritm_layout_events WHERE id=?)))`).bind(id, intent, id, id, id);
  return execute(db, id, intent, [create, link, event, record]);
}

function checkedPath(result) {
  const path = result?.filePath ?? result?.path;
  if (result?.found !== true || typeof path !== "string" || path.length > 2048 || !path.startsWith("\\\\")) {
    throw new CloudError("layout_file_unconfirmed", "Не найден единственный подходящий файл .cdr.", 409);
  }
  const parts = path.slice(2).split("\\");
  const name = parts.at(-1);
  if (parts.length < 3 || parts.some(p => !p || p !== p.trim() || /[\u0000-\u001f<>:"/|?*]/u.test(p) || p.endsWith(".")) ||
      !/\.cdr$/iu.test(name) || name.length < 5 || (result.name && result.name !== name)) {
    throw new CloudError("layout_file_unconfirmed", "Путь к файлу .cdr не подтверждён.", 409);
  }
  return path;
}

const transitions = {
  handoff: { role: "designer", from: "designer", to: "review", event: "review" },
  approve: { role: "reviewer", from: "review", to: "approved", event: "approved" },
  return: { role: "reviewer", from: "review", to: "designer", event: "return" },
};

function returnComment(value) {
  const text = typeof value === "string" ? value.replace(/\r\n?/gu, "\n").trim() : "";
  if (!text || text.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(text)) {
    invalid("Добавьте комментарий для дизайнера длиной до 2000 символов.");
  }
  return text;
}

function taskReader(db, article) {
  return extension => db.prepare(`SELECT w.*, ${sourcesSql} AS sources, ${workflowDatesSql}
    FROM ritm_layout_workflow w WHERE article=? AND extension=?`).bind(article, extension).first();
}

export async function takeLayoutTask(bindings, input, { actor } = {}) {
  const db = layoutDb(bindings);
  const designer = requireActor(actor, "designer");
  const id = field(input.requestId, 240, "Идентификатор запроса");
  const { article, extension } = layoutPair(input, true);
  const revision = input.expectedRevision;
  if (!Number.isSafeInteger(revision) || revision < 1) invalid("Проверьте версию задания.");
  const intent = JSON.stringify(["take", designer.id, article, extension, revision]);
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  await checkSharedPending(bindings, article, extension);
  const readTask = () => taskReader(db, article)(extension);
  const before = await readTask();
  if (!before || before.status !== "designer" || before.revision !== revision || before.source !== "manual") {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    if (!before) throw new CloudError("layout_not_found", "Задание макета не найдено.", 404);
    throw conflict();
  }
  const current = taskFrom(before);
  if (!isDesignTask(current)) invalid("Это задание не относится к отделу дизайна.");
  if (current.designerStartedAt) return { task: current, eventId: null, reused: true };

  const now = new Date().toISOString();
  const task = taskFrom({ ...before, designer_started_at: now, updated_at: now, updated_by: designer.name,
    revision: revision + 1 });
  const update = db.prepare(`UPDATE ritm_layout_workflow SET revision=revision+1,updated_at=?,updated_by=?,last_command=?
    WHERE article=? AND extension=? AND revision=? AND status='designer' AND source='manual'`)
    .bind(now, designer.name, id, article, extension, revision);
  const stamp = db.prepare(`INSERT INTO ritm_layout_designer_starts(article,extension,started_at)
    SELECT article,extension,? FROM ritm_layout_workflow WHERE article=? AND extension=? AND last_command=?`)
    .bind(now, article, extension, id);
  const record = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result) VALUES(?,?,(
    SELECT ? FROM ritm_layout_workflow WHERE article=? AND extension=? AND last_command=?))`)
    .bind(id, intent, JSON.stringify({ task, eventId: null }), article, extension, id);
  return execute(db, id, intent, [update, stamp, record], async () => {
    const latest = await readTask();
    return latest?.revision === revision && latest.status === "designer";
  });
}

export async function deleteLayoutEntry(bindings, input, { actor } = {}) {
  const db = layoutDb(bindings);
  const reviewer = requireActor(actor, "reviewer");
  const id = field(input?.requestId, 240, "Идентификатор запроса");
  const revision = input.expectedRevision;
  if (typeof input.extension !== "string" || !Number.isSafeInteger(revision) || revision < 1)
    invalid("Проверьте расширение и версию записи.");
  const { article, extension } = layoutPair(input, true);
  const intent = JSON.stringify(["delete-layout", reviewer.id, article, extension, revision]);
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  const readTask = () => taskReader(db, article)(extension);
  const before = await readTask();
  if (!before) {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    throw new CloudError("layout_not_found", "Запись макета не найдена. Обновите список.", 404);
  }
  if (before.revision !== revision) throw conflict();

  const availableHistory = `(SELECT json_group_array(json_object('revision',a.revision,'disabled',a.disabled,
    'reason',a.reason,'changedAt',a.changed_at,'changedBy',a.changed_by,'changedActorId',a.changed_actor_id))
    FROM (SELECT * FROM ritm_layout_availability WHERE article=w.article AND extension=w.extension ORDER BY revision) a)`;
  // Source links can grow without a workflow revision change. Snapshot the links
  // and availability history inside the transaction that removes the live pair.
  const snapshot = { ...taskFrom(before), createdCommand: before.created_command, lastCommand: before.last_command };
  const archive = db.prepare(`INSERT INTO ritm_layout_deletions(article,extension,revision,command_id,deleted_at,deleted_by,snapshot)
    SELECT w.article,w.extension,w.revision,?,?,?,json_set(?, '$.sources', json(${sourcesSql}),
      '$.availability', json(${availableHistory}))
    FROM ritm_layout_workflow w WHERE w.article=? AND w.extension=? AND w.revision=?`)
    .bind(id, new Date().toISOString(), reviewer.name, JSON.stringify(snapshot), article, extension, revision);
  const result = { deleted: true, article, extension };
  const record = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result) VALUES(?,?,(
    SELECT ? FROM ritm_layout_deletions WHERE command_id=?))`).bind(id, intent, JSON.stringify(result), id);
  const retire = db.prepare(`INSERT OR IGNORE INTO ritm_layout_deleted_event_rows(event_id,article,extension)
    SELECT e.id,a.value->>'$.article',a.value->>'$.extension' FROM ritm_layout_workflow w
    JOIN ritm_layout_events e ON true JOIN json_each(e.payload,'$.articles') a ON true
    WHERE w.article=? AND w.extension=? AND w.revision=? AND a.value->>'$.article'=w.article
      AND (a.value->>'$.extension'=w.extension OR (e.id=w.created_command AND a.value->>'$.extension'=''))`)
    .bind(article, extension, revision);
  const remove = ["ritm_layout_availability", "ritm_layout_sources", "ritm_layout_workflow"].map(table =>
    db.prepare(`DELETE FROM ${table} WHERE article=? AND extension=?`).bind(article, extension));
  return execute(db, id, intent, [archive, record, retire, ...remove], async () => (await readTask())?.revision === revision);
}

function transitionEvent(db, id, kind, now, article, extension) {
  const details = kind === "approved" ? "'rollMultiple',w.roll_multiple,'xeroxMultiple',w.xerox_multiple"
    : "'comment',w.comment,'filePath',w.file_path";
  return db.prepare(`INSERT INTO ritm_layout_events(id,kind,created_at,payload)
    SELECT ?,?,?,json_object('id',?,'kind',?,'createdAt',?,'article',w.article,'extension',w.extension,
      'articles',json_array(json_object('article',w.article,'extension',w.extension)),
      'sources',json(${sourcesSql}),${details})
    FROM ritm_layout_workflow w WHERE w.article=? AND w.extension=? AND w.last_command=?`).bind(
    id, kind, now, id, kind, now, article, extension, id);
}

async function moveLayoutToExtension(db, { id, intent, before, readTask, extension, path, roll, xerox, now, person,
  correction = null }) {
  const { article, extension: previousExtension } = before;
  const catalogCorrection = correction === "catalog";
  const reviewerCorrection = correction === "reviewer";
  const target = await readTask(extension);
  if ((previousExtension || correction) && target) {
    const saved = await receipt(db, id, intent);
    if (saved) return saved;
    throw new CloudError("layout_target_exists", "Для актуального кода уже есть отдельная запись макета. Откройте её в списке.", 409);
  }
  const base = target || before;
  const readPast = async () => (await db.prepare(`SELECT ${deletedLayoutRevisionSql("?", "?")} AS revision`)
    .bind(article, extension).first()).revision;
  const past = target ? 0 : await readPast();
  const transfers = !target || target.status === "designer";
  const sources = new Map([...taskFrom(before).sources, ...taskFrom(base).sources]
    .map(source => [JSON.stringify([source.kind, source.id, source.department || ""]), source]));
  const joined = [...sources.keys()].sort().map(key => sources.get(key));
  const row = { ...base, sources: JSON.stringify(joined) };
  if (transfers) Object.assign(row, {
    extension, status: correction ? "designer" : "review", revision: Math.max(base.revision, past) + 1,
    roll_multiple: roll ?? (correction || !previousExtension ? base.roll_multiple : null),
    xerox_multiple: xerox ?? (correction || !previousExtension ? base.xerox_multiple : null),
    file_path: path, handed_off_at: correction ? null : now, updated_at: now, updated_by: person.name,
    ...(reviewerCorrection && { extension_corrected_by_reviewer: 1 }),
  });
  const startedAt = before.designer_started_at ?? (reviewerCorrection ? before.handed_off_at : null);
  if (transfers && startedAt && (!base.designer_started_at || startedAt < base.designer_started_at))
    row.designer_started_at = startedAt;
  const eventId = transfers && !correction ? id : null;
  const result = { task: taskFrom(row), eventId, ...(transfers ? {} : { reused: true }) };
  const targetSql = target
    ? "EXISTS (SELECT 1 FROM ritm_layout_workflow WHERE article=? AND extension=? AND status=? AND revision=?)"
    : `NOT EXISTS (SELECT 1 FROM ritm_layout_workflow WHERE article=? AND extension=?) AND ${deletedLayoutRevisionSql("?", "?")}=?`;
  const targetArgs = target ? [article, extension, target.status, target.revision] : [article, extension, article, extension, past];
  const autoCondition = catalogCorrection ? "AND w.file_path IS NULL" : "";
  // The receipt reserves both row versions. A failed reserve aborts the entire rename.
  const reserve = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result)
    VALUES(?,?,(SELECT ? WHERE EXISTS (SELECT 1 FROM ritm_layout_workflow w
      WHERE article=? AND extension=? AND status=? AND source='manual' AND revision=? ${autoCondition}) AND ${targetSql}))`).bind(
    id, intent, JSON.stringify(result), article, previousExtension, before.status, before.revision, ...targetArgs);
  const statements = [reserve];
  if (!catalogCorrection && extension.length <= 32 && previousExtension.length <= 32 &&
      printExtensionPattern.test(extension) && !extension.includes("..") &&
      (!previousExtension || printExtensionPattern.test(previousExtension))) {
    await db.prepare(layoutChangeSchema).run();
    statements.push(db.prepare("INSERT INTO ritm_layout_catalog_moves(id,article,previous,next) VALUES(?,?,?,?)")
      .bind(id, sharedLayoutArticle(article), previousExtension, extension));
  }
  if (!target) {
    statements.push(db.prepare(`INSERT INTO ritm_layout_workflow
      (article,extension,status,source,revision,roll_multiple,xerox_multiple,file_path,comment,comment_by,
       updated_at,updated_by,created_command,last_command)
      VALUES(?,?,?,'manual',?,?,?,?,?,?,?,?,?,?)`).bind(
      article, extension, row.status, row.revision, row.roll_multiple, row.xerox_multiple, path, row.comment, row.comment_by,
      now, person.name, before.created_command, id));
  } else if (transfers) {
    statements.push(db.prepare(`UPDATE ritm_layout_workflow SET status='review',revision=revision+1,
      roll_multiple=?,xerox_multiple=?,file_path=?,updated_at=?,updated_by=?,last_command=?
      WHERE article=? AND extension=?`).bind(
      row.roll_multiple, row.xerox_multiple, path, now, person.name, id, article, extension));
  }
  if (transfers && row.designer_started_at && row.designer_started_at !== target?.designer_started_at) {
    statements.push(db.prepare(`INSERT INTO ritm_layout_designer_starts(article,extension,started_at)
      VALUES(?,?,?) ON CONFLICT(article,extension) DO UPDATE SET started_at=excluded.started_at`)
      .bind(article, extension, row.designer_started_at));
  }
  statements.push(
    db.prepare(`INSERT INTO ritm_layout_sources(article,extension,kind,source_id,name,department,added_command)
      SELECT article,?,kind,source_id,name,department,added_command FROM ritm_layout_sources
      WHERE article=? AND extension=? ON CONFLICT DO NOTHING`).bind(extension, article, previousExtension),
    db.prepare(`UPDATE ritm_layout_commands SET result=json_set(result,'$.task.sources',json((
      SELECT ${sourcesSql} FROM ritm_layout_workflow w WHERE w.article=? AND w.extension=?))) WHERE id=?`)
      .bind(article, extension, id),
  );
  if (previousExtension || reviewerCorrection) {
    // Keep the old pair's revision and audit record while retaining pending notifications for other pairs.
    const snapshot = { ...taskFrom(before), createdCommand: before.created_command, lastCommand: before.last_command,
      movedToExtension: extension };
    statements.push(
      db.prepare(`INSERT INTO ritm_layout_deletions(article,extension,revision,command_id,deleted_at,deleted_by,snapshot)
        SELECT w.article,w.extension,w.revision,?,?,?,json_set(?, '$.sources', json(${sourcesSql}))
        FROM ritm_layout_workflow w WHERE w.article=? AND w.extension=?`)
        .bind(id, now, person.name, JSON.stringify(snapshot), article, previousExtension),
    );
    if (!correction) statements.push(
      db.prepare(`INSERT OR IGNORE INTO ritm_layout_deleted_event_rows(event_id,article,extension)
        SELECT e.id,a.value->>'$.article',a.value->>'$.extension'
        FROM ritm_layout_events e JOIN json_each(e.payload,'$.articles') a ON true
        WHERE e.acknowledged_at IS NULL AND a.value->>'$.article'=? AND a.value->>'$.extension'=?`)
        .bind(article, previousExtension),
    );
  }
  // Keep the original request, but retire review notices for the superseded files.
  if (reviewerCorrection) statements.push(
    db.prepare(`INSERT OR IGNORE INTO ritm_layout_deleted_event_rows(event_id,article,extension)
      SELECT e.id,a.value->>'$.article',a.value->>'$.extension'
      FROM ritm_layout_events e JOIN json_each(e.payload,'$.articles') a ON true
      WHERE e.kind IN ('review','return') AND a.value->>'$.article'=? AND a.value->>'$.extension' IN (?,?)`)
      .bind(article, previousExtension, extension),
  );
  statements.push(
    db.prepare("DELETE FROM ritm_layout_sources WHERE article=? AND extension=?").bind(article, previousExtension),
    db.prepare("DELETE FROM ritm_layout_workflow WHERE article=? AND extension=?").bind(article, previousExtension),
  );
  if (eventId) statements.push(transitionEvent(db, id, "review", now, article, extension));
  return execute(db, id, intent, statements, async () => {
    const [current, exact] = await Promise.all([readTask(previousExtension), readTask(extension)]);
    return current?.status === before.status && current.revision === before.revision &&
      (!catalogCorrection || canFollowCatalog(current, before.created_at_workflow)) &&
      (target ? exact?.revision === target.revision && exact?.status === target.status : !exact && await readPast() === past);
  });
}

function canFollowCatalog(row, changedAt) {
  if (row?.status !== "designer" || row.source !== "manual" || row.file_path != null ||
      row.designer_started_at || row.handed_off_at || row.comment || row.extension_corrected_by_reviewer ||
      !(Date.parse(row.created_at_workflow) <= Date.parse(changedAt))) return false;
  return isDesignTask(taskFrom(row));
}

export async function followLayoutCatalogCode(bindings, { requestId, article, from, to, changedAt }) {
  const db = layoutDb(bindings);
  const oldPair = layoutPair({ article, extension: from });
  const { extension } = layoutPair({ article, extension: to });
  if (oldPair.extension === extension) return null;
  const id = field(requestId, 240, "Идентификатор изменения справочника");
  const intent = JSON.stringify(["catalog-extension-change", oldPair.article, oldPair.extension, extension, changedAt]);
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  const readTask = taskReader(db, oldPair.article);
  const before = await readTask(oldPair.extension);
  if (!canFollowCatalog(before, changedAt) || await readTask(extension)) return null;
  try {
    return await moveLayoutToExtension(db, { id, intent, before, readTask, extension, path: null,
      now: new Date().toISOString(), person: { name: "Справочник РИТМ" }, correction: "catalog" });
  } catch (error) {
    if (error?.code === "layout_conflict" || error?.code === "layout_target_exists") return null;
    throw error;
  }
}

export async function editPendingLayoutExtension(bindings, input, { actor } = {}) {
  const db = layoutDb(bindings);
  const reviewer = requireActor(actor, "reviewer");
  const id = field(input.requestId, 240, "Идентификатор запроса");
  const { article, extension } = layoutPair(input, true);
  const { extension: next } = layoutPair({ article, extension: input.nextExtension });
  const revision = input.expectedRevision;
  if (!printExtensionPattern.test(next) || next.includes("..")) invalid("Проверьте новое расширение печати.");
  if (next === extension) invalid("Укажите другое расширение печати.");
  if (!Number.isSafeInteger(revision) || revision < 1) invalid("Проверьте версию задания.");
  const intent = JSON.stringify(["edit-extension", reviewer.id, article, extension, revision, next]);
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  const readTask = taskReader(db, article);
  const before = await readTask(extension);
  if (!before || before.revision !== revision || before.status === "approved" ||
      before.source !== "manual" || !isDesignTask(taskFrom(before))) {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    throw conflict();
  }
  return moveLayoutToExtension(db, { id, intent, before, readTask, extension: next, path: null,
    now: new Date().toISOString(), person: reviewer, correction: "reviewer" });
}

export async function applyLayoutAction(bindings, input, { actor, findFile, catalogExtension, clearMissingFilePath = false } = {}) {
  const db = layoutDb(bindings);
  if (!Object.hasOwn(transitions, input?.action)) invalid("Неизвестное действие с макетом.");
  const transition = transitions[input.action];
  const person = requireActor(actor, transition.role);
  const id = field(input.requestId, 240, "Идентификатор запроса");
  const { article, extension } = layoutPair(input, true);
  const revision = input.expectedRevision;
  if (!Number.isSafeInteger(revision) || revision < 1) invalid("Проверьте версию задания.");
  const comment = input.action === "return" ? returnComment(input.comment) : null;
  const roll = multiple(input.rollMultiple, "рулона");
  const xerox = multiple(input.xeroxMultiple, "Xerox");
  const choice = !extension && input.action === "handoff" && input.fileExtension
    ? layoutPair({ article, extension: input.fileExtension }).extension : "";
  const intent = JSON.stringify([input.action, person.id, article, extension, revision, comment, roll, xerox,
    ...(choice ? [choice] : [])]);
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  await checkSharedPending(bindings, article, extension);
  const readTask = taskReader(db, article);
  const before = await readTask(extension);
  if (!before) {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    throw new CloudError("layout_not_found", "Задание макета не найдено.", 404);
  }
  if (before.status !== transition.from || before.revision !== revision || before.source !== "manual") {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    throw conflict();
  }
  let path = input.action === "approve" && clearMissingFilePath ? null : before.file_path;
  let resolved = extension;
  if (input.action === "handoff") {
    if (typeof findFile !== "function") throw new CloudError("layout_files_unavailable", "Каталог файлов макетов недоступен.");
    const trusted = catalogExtension ? layoutPair({ article, extension: catalogExtension }).extension : "";
    if (trusted && !printExtensionPattern.test(trusted)) invalid("Проверьте код расширения печати в справочнике.");
    const expectedExtension = choice || trusted || extension;
    const found = await findFile({ article, extension: expectedExtension });
    if (found?.ambiguous === true)
      throw new CloudError("layout_file_ambiguous", "Найдено несколько файлов .cdr. Укажите расширение нужного макета.", 409);
    if (extension && expectedExtension !== extension && found?.found === false)
      throw new CloudError("layout_file_unconfirmed", `В папке макетов не найден файл ${article}(${expectedExtension}).cdr.`, 409);
    path = checkedPath(found);
    if (!extension || expectedExtension !== extension) {
      resolved = expectedExtension || layoutPair({ article, extension: found.extension ?? "" }, true).extension;
      const expectedName = article + (resolved ? `(${resolved})` : "") + ".cdr";
      if (path.split("\\").at(-1).normalize("NFC").toUpperCase() !== expectedName.toUpperCase())
        throw new CloudError("layout_file_unconfirmed", "Имя файла .cdr не соответствует артикулу и расширению.", 409);
    }
  }
  if (resolved !== extension) {
    const [target] = await lookupSharedLayouts(bindings, [{ article, extension: resolved }]);
    if (target.approved && target.approved.article !== article || target.task && target.task.article !== article) throw conflict();
  }
  await checkSharedPending(bindings, article, extension);
  const now = new Date().toISOString();
  if (resolved !== extension)
    return moveLayoutToExtension(db, { id, intent, before, readTask, extension: resolved, path, roll, xerox, now, person });
  const next = taskFrom({...before, status: transition.to, revision: revision + 1,
    roll_multiple: roll ?? before.roll_multiple, xerox_multiple: xerox ?? before.xerox_multiple,
    file_path: path, comment: comment ?? before.comment, comment_by: comment ? person.name : before.comment_by,
    updated_at: now, updated_by: person.name,
    ...(input.action === "handoff" && { handed_off_at: now }),
    ...(input.action === "approve" && { approved_at: now }) });
  const update = db.prepare(`UPDATE ritm_layout_workflow SET status=?,revision=revision+1,roll_multiple=?,
    xerox_multiple=?,file_path=?,comment=?,comment_by=?,updated_at=?,updated_by=?,last_command=?
    WHERE article=? AND extension=? AND revision=? AND status=? AND source='manual'`).bind(
    next.status, next.rollMultiple, next.xeroxMultiple, path, next.comment, next.commentBy, now, person.name, id,
    article, extension, revision, transition.from);
  const statements = [update, transitionEvent(db, id, transition.event, now, article, extension)];
  // A stale revision yields NULL and the NOT NULL receipt rolls back the batch.
  // Concurrent reuse of a command ID likewise rolls back all preceding writes.
  statements.push(db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result) VALUES(?,?,(
    SELECT ? FROM ritm_layout_workflow WHERE article=? AND extension=? AND last_command=?))`).bind(
    id, intent, JSON.stringify({ task: next, eventId: id }), article, extension, id));
  return execute(db, id, intent, statements, async () => {
    const current = await readTask(extension);
    return current?.revision === revision && current.status === transition.from;
  });
}

export async function editApprovedLayoutMultiples(bindings, input, { actor } = {}) {
  const db = layoutDb(bindings);
  const reviewer = requireActor(actor, "reviewer");
  const id = field(input?.requestId, 240, "Идентификатор запроса");
  if (typeof input.extension !== "string" ||
      !Object.hasOwn(input, "rollMultiple") || !Object.hasOwn(input, "xeroxMultiple"))
    invalid("Проверьте расширение и кратность макета.");
  const { article, extension } = layoutPair(input, true);
  const revision = input.expectedRevision;
  if (!Number.isSafeInteger(revision) || revision < 1) invalid("Проверьте версию записи.");
  const roll = multiple(input.rollMultiple, "рулона");
  const xerox = multiple(input.xeroxMultiple, "Xerox");
  const intent = JSON.stringify(["edit-approved", reviewer.id, article, extension, revision, roll, xerox]);
  if ([roll, xerox].some(value => value > 10_000_000))
    invalid("Кратность должна быть не больше 10 000 000.");
  const saved = await receipt(db, id, intent);
  if (saved) return saved;
  const readTask = () => taskReader(db, article)(extension);
  const before = await readTask();
  if (!before) throw new CloudError("layout_not_found", "Запись макета не найдена.", 404);
  if (before.status !== "approved" || before.revision !== revision) {
    const concurrent = await receipt(db, id, intent);
    if (concurrent) return concurrent;
    throw conflict();
  }
  if (before.roll_multiple === roll && before.xerox_multiple === xerox) return { task: taskFrom(before) };
  const now = new Date().toISOString();
  const task = taskFrom({ ...before, revision: revision + 1, roll_multiple: roll, xerox_multiple: xerox,
    updated_by: reviewer.name, updated_at: now });
  const update = db.prepare(`UPDATE ritm_layout_workflow SET roll_multiple=?,xerox_multiple=?,
    revision=revision+1,updated_by=?,updated_at=?,last_command=?
    WHERE article=? AND extension=? AND status='approved' AND revision=?`).bind(
    roll, xerox, reviewer.name, now, id, article, extension, revision);
  const record = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result) VALUES(?,?,(
    SELECT ? FROM ritm_layout_workflow WHERE article=? AND extension=? AND last_command=?))`).bind(
    id, intent, JSON.stringify({ task }), article, extension, id);
  return execute(db, id, intent, [update, record], async () => {
    const current = await readTask();
    return current?.status === "approved" && current.revision === revision;
  });
}

export async function registerApprovedLayout(bindings, input, { actor } = {}) {
  const db = layoutDb(bindings);
  const reviewer = requireActor(actor, "reviewer");
  const { article: requestedArticle, extension } = layoutPair(input);
  if (!printExtensionPattern.test(extension)) invalid("Проверьте код расширения печати.");
  const roll = multiple(input.rollMultiple, "рулона");
  const xerox = multiple(input.xeroxMultiple, "Xerox");
  if ((roll === null) === (xerox === null)) invalid("Укажите кратность для Рулонной печати или Xerox.");
  if ([roll, xerox].some(value => value > 10_000_000)) invalid("Кратность должна быть не больше 10 000 000.");
  if (extension === "X" && roll !== null)
    throw new CloudError("layout_multiple_type", "Расширение X относится к Xerox. Укажите кратность Xerox.", 400);

  const [shared] = await lookupSharedLayouts(bindings, [{ article: requestedArticle, extension }]);
  if (shared.approved || shared.disabled)
    throw new CloudError("layout_already_approved", "Макет для этого артикула и расширения уже есть в реестре.", 409);
  if (shared.task)
    throw new CloudError("layout_active_task", "По этому макету уже есть незавершённое задание. Завершите проверку в нём.", 409);
  const article = shared.deletedRevision ? requestedArticle : sharedLayoutArticle(requestedArticle);

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const task = taskFrom({ article, extension, status: "approved", source: "manual", revision: 1,
    roll_multiple: roll, xerox_multiple: xerox, file_path: null, comment: null, comment_by: null,
    approved_at: now, updated_at: now, updated_by: reviewer.name, registered_approved: 1 });
  const intent = JSON.stringify(["register-approved", reviewer.id, article, extension, roll, xerox]);
  const existing = `SELECT status FROM ritm_layout_workflow WHERE article=? AND
    (extension=? OR (extension='' AND ${deletedLayoutRevisionSql("?", "?")}=0))`;
  const existingArgs = [article, extension, article, extension];
  const create = db.prepare(`INSERT INTO ritm_layout_workflow
    (article,extension,status,source,revision,roll_multiple,xerox_multiple,updated_at,updated_by,created_command,last_command)
    SELECT ?,?,'approved','manual',${deletedLayoutRevisionSql("?", "?")}+1,?,?,?,?,?,? WHERE NOT EXISTS (${existing})`)
    .bind(article, extension, article, extension, roll, xerox, now, reviewer.name, id, id, ...existingArgs);
  const record = db.prepare(`INSERT INTO ritm_layout_commands(id,intent,result)
    SELECT ?,?,json_set(?, '$.task.revision', revision) FROM ritm_layout_workflow WHERE article=? AND extension=? AND last_command=?`)
    .bind(id, intent, JSON.stringify({ task }), article, extension, id);
  const [created] = await db.batch([create, record]);
  if (created.meta.changes === 1) return receipt(db, id, intent);

  const { results } = await db.prepare(existing).bind(...existingArgs).all();
  if (results.some(row => row.status !== "approved"))
    throw new CloudError("layout_active_task", "По этому макету уже есть незавершённое задание. Завершите проверку в нём.", 409);
  if (results.length)
    throw new CloudError("layout_already_approved", "Макет для этого артикула и расширения уже есть в реестре.", 409);
  throw conflict();
}

export async function importLayoutRegistry(bindings, { rows }, { actor } = {}) {
  const db = layoutDb(bindings);
  const manager = requireActor(actor, "manager");
  const entries = uniqueRows(rows, 50000, raw => ({ ...layoutPair(raw, true),
    rollMultiple: multiple(raw.rollMultiple, "рулона"), xeroxMultiple: multiple(raw.xeroxMultiple, "Xerox") }));
  const time = new Date().toISOString();
  const statements = [];
  for (let start = 0; start < entries.length; start += 250) {
    statements.push(db.prepare(`INSERT INTO ritm_layout_workflow
      (article,extension,status,source,revision,roll_multiple,xerox_multiple,updated_at,updated_by)
      SELECT value->>'$.article',value->>'$.extension','approved','import',1,
        value->>'$.rollMultiple',value->>'$.xeroxMultiple',?,? FROM json_each(?) j
      WHERE ${deletedLayoutRevisionSql("j.value->>'$.article'", "j.value->>'$.extension'")}=0
      ON CONFLICT(article,extension) DO UPDATE SET
        roll_multiple=coalesce(ritm_layout_workflow.roll_multiple,excluded.roll_multiple),
        xerox_multiple=coalesce(ritm_layout_workflow.xerox_multiple,excluded.xerox_multiple),
        revision=revision+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by
      WHERE ritm_layout_workflow.source='import' AND ritm_layout_workflow.last_command IS NULL AND (
        (ritm_layout_workflow.roll_multiple IS NULL AND excluded.roll_multiple IS NOT NULL) OR
        (ritm_layout_workflow.xerox_multiple IS NULL AND excluded.xerox_multiple IS NOT NULL))`)
      .bind(time, manager.name, JSON.stringify(entries.slice(start, start + 250))));
  }
  const results = await db.batch(statements);
  return { received: entries.length, changed: results.reduce((sum, r) => sum + r.meta.changes, 0) };
}
