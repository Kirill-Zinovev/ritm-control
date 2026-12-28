import { CloudError } from "./access.js";
import { layoutAvailabilityFields, layoutAvailabilityFrom, layoutAvailabilityJoin, layoutAvailabilitySchema } from "./layoutCatalogAvailability.js";

export const designExtensions = Object.freeze(["CB", "CBI", "CP", "CPB", "D", "G", "X", "XPA"]);

export const isDesignExtension = extension => designExtensions.includes(String(extension ?? "").trim().toUpperCase());
export const isDesignSource = (extension, source) => isDesignExtension(extension) || source.catalogMissing === true ||
  source.catalogRecoded === true || (!extension && source.kind === "standalone");
export const isDesignTask = task => task.sources.some(source => isDesignSource(task.extension, source));
export const keepsStandaloneLayoutCode = task => Boolean(task.extension && task.sources.length &&
  task.sources.every(source => source.kind === "standalone"));

const tables = [
  `CREATE TABLE IF NOT EXISTS ritm_layout_workflow (
    article TEXT NOT NULL, extension TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('designer','review','approved')),
    source TEXT NOT NULL CHECK(source IN ('manual','import')),
    revision INTEGER NOT NULL, roll_multiple INTEGER, xerox_multiple INTEGER,
    file_path TEXT, comment TEXT, comment_by TEXT,
    updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, created_command TEXT, last_command TEXT,
    PRIMARY KEY(article,extension))`,
  `CREATE TABLE IF NOT EXISTS ritm_layout_sources (
    article TEXT NOT NULL, extension TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
    name TEXT NOT NULL, department TEXT NOT NULL DEFAULT '', added_command TEXT NOT NULL,
    PRIMARY KEY(article,extension,kind,source_id,department),
    FOREIGN KEY(article,extension) REFERENCES ritm_layout_workflow(article,extension))`,
  `CREATE TABLE IF NOT EXISTS ritm_layout_designer_starts (
    article TEXT NOT NULL, extension TEXT NOT NULL, started_at TEXT NOT NULL,
    PRIMARY KEY(article,extension),
    FOREIGN KEY(article,extension) REFERENCES ritm_layout_workflow(article,extension) ON DELETE CASCADE)`,
  "CREATE INDEX IF NOT EXISTS ritm_layout_source_scope ON ritm_layout_sources(kind,source_id,article,extension)",
  "CREATE INDEX IF NOT EXISTS ritm_layout_created_command ON ritm_layout_workflow(created_command)",
  "CREATE INDEX IF NOT EXISTS ritm_layout_added_command ON ritm_layout_sources(added_command)",
  "CREATE TABLE IF NOT EXISTS ritm_layout_commands (id TEXT PRIMARY KEY NOT NULL, intent TEXT NOT NULL, result TEXT NOT NULL)",
  `CREATE TABLE IF NOT EXISTS ritm_layout_events (
    id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
    created_at TEXT NOT NULL, acknowledged_at TEXT)`,
  "CREATE INDEX IF NOT EXISTS ritm_layout_pending_events ON ritm_layout_events(acknowledged_at,created_at,id)",
  `CREATE INDEX IF NOT EXISTS ritm_layout_review_dates ON ritm_layout_events(
    json_extract(payload,'$.article'),json_extract(payload,'$.extension'),created_at DESC)
    WHERE kind='review'`,
  `CREATE INDEX IF NOT EXISTS ritm_layout_approval_dates ON ritm_layout_commands(
    json_extract(result,'$.task.article'),json_extract(result,'$.task.extension'),json_extract(result,'$.task.updatedAt') DESC)
    WHERE json_extract(intent,'$[0]')='approve'`,
  `CREATE TABLE IF NOT EXISTS ritm_layout_deletions (
    article TEXT NOT NULL, extension TEXT NOT NULL, revision INTEGER NOT NULL,
    command_id TEXT NOT NULL UNIQUE, deleted_at TEXT NOT NULL, deleted_by TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(article,extension,revision))`,
  `CREATE TABLE IF NOT EXISTS ritm_layout_deleted_event_rows (
    event_id TEXT NOT NULL, article TEXT NOT NULL, extension TEXT NOT NULL,
    PRIMARY KEY(event_id,article,extension))`,
];

export async function installLayoutWorkflow(db) {
  await db.batch([...tables, layoutAvailabilitySchema].map(sql => db.prepare(sql)));
}

export function layoutDb(bindings) {
  if (bindings?.RITM_LOCAL_D1_PRODUCTION !== "true" || !bindings.DB) {
    throw new CloudError("layout_local_only", "Участок макетов доступен в локальном РИТМ.", 404);
  }
  return bindings.DB;
}

export function invalid(message) {
  throw new CloudError("layout_invalid", message, 400);
}

export function field(value, maxLength, label) {
  const text = typeof value === "string" ? value.trim().normalize("NFC") : "";
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
    invalid("Проверьте поле «" + label + "».");
  }
  return text;
}

export function layoutPair(row, allowLegacy = false) {
  const article = field(row?.article, 240, "Артикул").toUpperCase();
  const extension = allowLegacy && (row.extension == null || row.extension === "")
    ? "" : field(row.extension, 48, "Расширение").toUpperCase();
  if (/[\\/<>:"|?*#]/u.test(article + extension)) invalid("Проверьте артикул и расширение макета.");
  return { article, extension };
}

export const sharedLayoutArticle = article => article.replace(/\s*\(OZ\)$/iu, "") || article;

const layoutAliases = article => {
  const base = sharedLayoutArticle(article);
  return [...new Set([article, base, `${base}(OZ)`, `${base} (OZ)`])];
};

export function multiple(value, label) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value <= 0) invalid("Укажите положительную целую кратность для " + label + ".");
  return value;
}

export function taskFrom(row) {
  if (!row) return null;
  const article = row.article, extension = row.extension;
  return {
    id: JSON.stringify([article, extension]), article, extension, status: row.status,
    source: row.source, revision: row.revision, rollMultiple: row.roll_multiple,
    xeroxMultiple: row.xerox_multiple, filePath: row.file_path,
    fileName: row.file_path?.split("\\").at(-1) ?? null,
    createdAt: row.created_at_workflow ?? null,
    designerStartedAt: row.designer_started_at ?? row.handed_off_at ?? null,
    handedOffAt: row.handed_off_at ?? null,
    approvedAt: row.approved_at ?? null,
    comment: row.comment, commentBy: row.comment_by, updatedAt: row.updated_at,
    updatedBy: row.updated_by, sources: JSON.parse(row.sources || "[]"),
    ...(row.extension_corrected_by_reviewer === 1 && { extensionCorrectedByReviewer: true }),
    ...(row.registered_approved === 1 && { registeredApproved: true }),
    ...(row.availability_revision && layoutAvailabilityFrom(row)),
  };
}

const requestedExtension = "j.value->>'$.extension'";
const designExtensionValues = designExtensions.map(code => `'${code}'`).join(",");

// Original request receipts keep a catalog-rekeyed source in the design workflow
// even if its new code would not independently qualify for a new design task.
export const sourcesSql = `(SELECT json_group_array(json_patch(json_object(
  'id',source_id,'kind',kind,'name',name,'department',nullif(department,'')), (
    SELECT json_patch(
      CASE WHEN max((${requestedExtension}=s.extension AND j.value->>'$.catalogMissing'=1)
        OR (s.kind='standalone' AND ${requestedExtension}='')) THEN '{"catalogMissing":true}' ELSE '{}' END,
      CASE WHEN max(${requestedExtension}=s.extension)=0 AND max(${requestedExtension}<>''
        AND (${requestedExtension} IN (${designExtensionValues}) OR j.value->>'$.catalogMissing'=1))
        THEN '{"catalogRecoded":true}' ELSE '{}' END)
    FROM ritm_layout_commands c JOIN json_each(c.intent,'$[3]') j ON true
    WHERE c.id=added_command AND
      (CASE WHEN substr(j.value->>'$.article',-4)='(OZ)' THEN rtrim(substr(j.value->>'$.article',1,length(j.value->>'$.article')-4)) ELSE j.value->>'$.article' END)=
      (CASE WHEN substr(s.article,-4)='(OZ)' THEN rtrim(substr(s.article,1,length(s.article)-4)) ELSE s.article END)
      AND j.value->>'$.department'=s.department
  ))) FROM
  (SELECT s.* FROM ritm_layout_sources s WHERE s.article=w.article AND s.extension=w.extension
  ORDER BY kind,source_id,department) s)`;

export const deletedLayoutRevisionSql = (article, extension) => `coalesce((SELECT max(d.revision)
  FROM ritm_layout_deletions d WHERE d.article=${article} AND d.extension=${extension}),0)`;

// Imported cards carry no recorded job milestones. For active workflow cards,
// use receipts so corrections never replace dates from the original actions.
export const workflowDatesSql = `CASE WHEN w.source='manual' THEN (
  SELECT e.created_at FROM ritm_layout_events e WHERE e.id=w.created_command AND e.kind='request'
) END AS created_at_workflow,
(SELECT s.started_at FROM ritm_layout_designer_starts s
  WHERE s.article=w.article AND s.extension=w.extension) AS designer_started_at,
CASE WHEN w.source='manual' THEN (
  SELECT e.created_at FROM ritm_layout_events e WHERE e.kind='review'
    AND json_extract(e.payload,'$.article')=w.article AND json_extract(e.payload,'$.extension')=w.extension
    AND NOT EXISTS (SELECT 1 FROM ritm_layout_deleted_event_rows d
      WHERE d.event_id=e.id AND d.article=w.article AND d.extension=w.extension)
  ORDER BY e.created_at DESC LIMIT 1
) END AS handed_off_at,
CASE WHEN w.source='manual' AND w.status='approved' THEN coalesce((
  SELECT json_extract(c.result,'$.task.updatedAt') FROM ritm_layout_commands c
  WHERE json_extract(c.intent,'$[0]')='approve'
    AND json_extract(c.result,'$.task.article')=w.article AND json_extract(c.result,'$.task.extension')=w.extension
    AND json_extract(c.result,'$.task.revision')>${deletedLayoutRevisionSql("w.article", "w.extension")}
  ORDER BY json_extract(c.result,'$.task.updatedAt') DESC LIMIT 1
),(SELECT json_extract(c.result,'$.task.approvedAt') FROM ritm_layout_commands c
   WHERE c.id=w.created_command AND json_extract(c.intent,'$[0]')='register-approved')) END AS approved_at,
EXISTS(SELECT 1 FROM ritm_layout_commands c WHERE c.id=w.created_command AND
  json_extract(c.intent,'$[0]')='register-approved') AS registered_approved,
CASE WHEN w.source='manual' THEN EXISTS (
  SELECT 1 FROM ritm_layout_deletions d JOIN ritm_layout_commands c ON c.id=d.command_id
  WHERE d.article=w.article AND json_extract(d.snapshot,'$.movedToExtension')=w.extension
    AND json_extract(c.intent,'$[0]')='edit-extension'
    AND json_extract(c.result,'$.task.revision')>${deletedLayoutRevisionSql("w.article", "w.extension")}
) END AS extension_corrected_by_reviewer`;

export async function readLayoutWorkflow(bindings, { source, search, tasksOnly = false } = {}) {
  const db = layoutDb(bindings);
  const needle = search ? field(search, 240, "Поиск").toUpperCase() : "";
  let filter = "";
  const args = [needle, needle];
  if (source) {
    if (!["supply", "stock", "standalone"].includes(source.kind)) invalid("Проверьте источник задания.");
    filter = ` AND EXISTS (SELECT 1 FROM ritm_layout_sources s WHERE s.article=w.article
      AND s.extension=w.extension AND s.kind=? AND s.source_id=?)`;
    args.push(source.kind, field(source.id, 240, "Источник"));
  }
  const base = `SELECT w.*, ${sourcesSql} AS sources, ${workflowDatesSql}, ${layoutAvailabilityFields}
    FROM ritm_layout_workflow w ${layoutAvailabilityJoin}
    WHERE (instr(w.article,?)>0 OR instr(w.extension,?)>0)`;
  const tasksQuery = db.prepare(base + " AND w.source='manual'" + filter + " ORDER BY w.updated_at DESC,w.article,w.extension").bind(...args);
  if (tasksOnly) return { tasks: (await tasksQuery.all()).results.map(taskFrom) };
  const [tasks, catalog] = await db.batch([
    tasksQuery,
    db.prepare(base + " AND w.status='approved' ORDER BY w.article,w.extension").bind(needle, needle),
  ]);
  return { tasks: tasks.results.map(taskFrom), catalog: catalog.results.map(taskFrom) };
}

export async function lookupApprovedLayouts(bindings, pairs) {
  const db = layoutDb(bindings);
  if (!Array.isArray(pairs) || pairs.length > 20000) invalid("Проверьте список артикулов.");
  if (!pairs.length) return [];
  const keys = pairs.map(row => layoutPair(row, true));
  const { results } = await db.prepare(`WITH keys AS (
    SELECT key idx,value->>'$.article' article,value->>'$.extension' extension FROM json_each(?))
    SELECT w.*,k.idx,${deletedLayoutRevisionSql("k.article", "k.extension")} AS deleted_revision,
      ${sourcesSql} AS sources,${workflowDatesSql},${layoutAvailabilityFields} FROM keys k LEFT JOIN ritm_layout_workflow w ON
    w.article=k.article AND w.extension=coalesce(
      (SELECT e.extension FROM ritm_layout_workflow e WHERE e.article=k.article AND e.extension=k.extension),
      (SELECT e.extension FROM ritm_layout_workflow e WHERE e.article=k.article AND e.extension='' AND e.status='approved'
        AND ${deletedLayoutRevisionSql("k.article", "k.extension")}=0))
    ${layoutAvailabilityJoin}
    ORDER BY k.idx`).bind(JSON.stringify(keys)).all();
  return results.map(row => {
    const item = row.article == null ? null : taskFrom(row);
    return { ...keys[row.idx], task: item?.source === "manual" ? item : null,
      approved: item?.status === "approved" && !item.disabled ? item : null,
      ...(row.deleted_revision > 0 && { deletedRevision: row.deleted_revision }),
      ...(item?.disabled && { disabled: item }) };
  });
}

// Lookup for production and task intake. Exact registry keys remain available
// to editing commands, while WB and Ozon share a physical layout of the same
// print extension. An explicit disabled/deleted exact record remains authoritative.
export async function lookupSharedLayouts(bindings, pairs) {
  const exact = await lookupApprovedLayouts(bindings, pairs);
  const key = row => JSON.stringify([row.article, row.extension]);
  const index = new Map(exact.map(row => [key(row), row]));
  const aliases = new Map();
  for (const row of exact) {
    if (row.approved || row.disabled || (row.deletedRevision && !row.task)) continue;
    for (const article of layoutAliases(row.article)) {
      const pair = { article, extension: row.extension };
      if (!index.has(key(pair))) aliases.set(key(pair), pair);
    }
  }
  const missing = [...aliases.values()];
  for (let offset = 0; offset < missing.length; offset += 5000) {
    for (const row of await lookupApprovedLayouts(bindings, missing.slice(offset, offset + 5000))) index.set(key(row), row);
  }
  const mergeSources = (task, variants) => {
    if (!task) return null;
    const sources = new Map();
    for (const variant of [task, ...variants.flatMap(row => [row.task, row.approved]).filter(Boolean)]) {
      for (const source of variant.sources || []) {
        const id = JSON.stringify([source.kind, source.id, source.department || ""]);
        if (!sources.has(id)) sources.set(id, source);
      }
    }
    return { ...task, sources: [...sources.values()] };
  };
  return exact.map(row => {
    if (row.approved || row.disabled || (row.deletedRevision && !row.task)) return row;
    const variants = layoutAliases(row.article).map(article => index.get(key({ article, extension: row.extension }))).filter(Boolean);
    const approved = variants.filter(value => value.approved);
    // Prefer a code-specific approval over a historical extension-less entry.
    const precise = approved.filter(value => value.approved.extension === row.extension);
    const ready = precise.length ? precise : approved;
    const distinctReady = [...new Map(ready.map(value => [value.approved.id, value])).values()];
    const signatures = new Set(distinctReady.map(value => JSON.stringify([value.approved.rollMultiple, value.approved.xeroxMultiple])));
    if (distinctReady.length && signatures.size === 1) {
      const chosen = distinctReady[0];
      return { ...row, approved: mergeSources(chosen.approved, variants), task: mergeSources(chosen.task, variants) };
    }
    if (distinctReady.length) return row;
    const disabled = variants.filter(value => value.disabled);
    if (disabled.length) return { ...row, task: mergeSources(disabled[0].task, variants), disabled: disabled[0].disabled };
    const pending = variants.filter(value => value.task && value.task.status !== "approved").sort((a,b) =>
      Number(b.task.status === "review") - Number(a.task.status === "review") ||
      Number(a.task.article !== sharedLayoutArticle(a.task.article)) - Number(b.task.article !== sharedLayoutArticle(b.task.article)) ||
      a.task.article.localeCompare(b.task.article));
    return pending.length ? { ...row, task: mergeSources(pending[0].task, variants) } : row;
  });
}

// The designer queue is per product. A different print format in the
// approved catalog covers the design, but never authorizes production.
export async function approvedDesignArticles(bindings, tasks) {
  const aliases = new Set(tasks.filter(row => row.status === "designer")
    .flatMap(row => layoutAliases(row.article)));
  if (!aliases.size) return new Set();
  const { results } = await layoutDb(bindings).prepare(`SELECT DISTINCT w.article
    FROM json_each(?) keys JOIN ritm_layout_workflow w ON w.article=keys.value
    ${layoutAvailabilityJoin}
    WHERE w.status='approved' AND coalesce(a.disabled,0)=0`)
    .bind(JSON.stringify([...aliases])).all();
  return new Set(results.map(row => sharedLayoutArticle(row.article)));
}

export async function visibleSharedLayoutTasks(bindings, tasks) {
  const pending = tasks.filter(task => task.status !== "approved");
  const states = await lookupSharedLayouts(bindings, pending);
  const visible = new Map();
  for (const [index, task] of pending.entries()) {
    const state = states[index];
    if (state.approved || state.disabled) continue;
    const selected = state.task || task;
    visible.set(selected.id, selected);
  }
  const approved = sharedApprovedRegistry(tasks.filter(task => task.status === "approved"));
  return [...approved, ...visible.values()].sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.article.localeCompare(b.article) || a.extension.localeCompare(b.extension));
}

export function sharedApprovedRegistry(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([sharedLayoutArticle(row.article), row.extension]);
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap(group => {
    if (group.length === 1) return group;
    const signatures = new Set(group.map(row => JSON.stringify([row.rollMultiple, row.xeroxMultiple, Boolean(row.disabled)])));
    const files = new Set(group.map(row => row.filePath?.toUpperCase()).filter(Boolean));
    if (signatures.size !== 1 || files.size > 1) return group;
    const sorted = [...group].sort((a,b) => Number(Boolean(b.filePath)) - Number(Boolean(a.filePath)) ||
      Number(a.article !== sharedLayoutArticle(a.article)) - Number(b.article !== sharedLayoutArticle(b.article)));
    const selected = sorted[0];
    const sources = new Map();
    for (const row of sorted) for (const source of row.sources || []) {
      const key = JSON.stringify([source.kind, source.id, source.department || ""]);
      if (!sources.has(key)) sources.set(key, source);
    }
    return [{ ...selected, sources: [...sources.values()] }];
  });
}

export async function lookupStandaloneCandidates(bindings, articles) {
  const db = layoutDb(bindings);
  if (!Array.isArray(articles) || articles.length > 20000) invalid("Проверьте список артикулов.");
  if (!articles.length) return [];
  const keys = [...new Set(articles.map(article => layoutPair({ article }, true).article))];
  const { results } = await db.prepare(`SELECT w.article,w.extension,w.status FROM json_each(?) k
    JOIN ritm_layout_workflow w ON w.article=k.value ORDER BY w.article,w.extension`)
    .bind(JSON.stringify(keys)).all();
  return results;
}

export async function layoutRoutingLookup(bindings, lines) {
  if (bindings.RITM_LOCAL_LAYOUTS !== "true" || bindings.RITM_LOCAL_D1_PRODUCTION !== "true") return undefined;
  const pairs = lines.filter(row => row.article && isDesignExtension(row.extension) && row.department);
  const key = row => JSON.stringify(layoutPair(row, true));
  try {
    const states = await lookupSharedLayouts(bindings, pairs);
    const awaiting = new Set(states.filter(row => !row.approved).map(key));
    const approved = new Map(states.filter(row => row.approved).map(row => [key(row), row.approved]));
    return {
      awaiting: (article, extension) => awaiting.has(key({ article, extension })),
      approved: (article, extension) => approved.get(key({ article, extension })),
    };
  } catch {
    throw new CloudError("layouts_unavailable", "Не удалось сверить макеты. Повторите проверку списка.", 503);
  }
}

export async function awaitingLayoutLookup(bindings, lines) {
  return (await layoutRoutingLookup(bindings, lines))?.awaiting;
}

export async function readLayoutEvents(bindings, { limit = 100, kind, excludeKind } = {}) {
  const db = layoutDb(bindings);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) invalid("Проверьте размер очереди уведомлений.");
  const { results } = await db.prepare(`WITH queue AS (
    SELECT e.payload, e.created_at, e.rowid AS queue_order,
      CASE WHEN EXISTS (SELECT 1 FROM ritm_layout_deleted_event_rows d WHERE d.event_id=e.id) THEN (
        SELECT json_group_array(json(a.value)) FROM json_each(e.payload,'$.articles') a WHERE NOT EXISTS (
          SELECT 1 FROM ritm_layout_deleted_event_rows d WHERE d.event_id=e.id
            AND d.article=a.value->>'$.article' AND d.extension=a.value->>'$.extension'
        )
      ) END AS active_articles
    FROM ritm_layout_events e WHERE e.acknowledged_at IS NULL
      AND (? IS NULL OR e.kind=?) AND (? IS NULL OR e.kind<>?))
    SELECT payload,active_articles FROM queue WHERE active_articles IS NULL OR json_array_length(active_articles)>0
    ORDER BY created_at,queue_order LIMIT ?`).bind(kind ?? null, kind ?? null, excludeKind ?? null, excludeKind ?? null, limit).all();
  return results.map(({ payload, active_articles }) => {
    const event = JSON.parse(payload);
    return active_articles === null ? event : { ...event, articles: JSON.parse(active_articles) };
  });
}

export async function ackLayoutEvent(bindings, eventId) {
  const db = layoutDb(bindings);
  const id = field(eventId, 240, "Уведомление");
  const ack = await db.prepare(`UPDATE ritm_layout_events SET acknowledged_at=coalesce(acknowledged_at,?)
    WHERE id=? RETURNING acknowledged_at`).bind(new Date().toISOString(), id).first();
  if (!ack) throw new CloudError("layout_event_unknown", "Уведомление не найдено.", 404);
  return { id, acknowledgedAt: ack.acknowledged_at };
}
