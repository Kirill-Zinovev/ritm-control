import { layoutDb, readLayoutEvents } from "./layout-workflow-store.js";

const pageSize = 20;
const readLimit = 40;
const phases = new Set(["request", "review", "approved", "return"]);
const audiences = new Set(["box", "roll", "designer", "reviewer"]);
const readable = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";

export function layoutNoticeDetails(event, audience = []) {
  const articles = (event.articles || []).slice(0, 3).map(({ article, extension }) => {
    const sku = readable(article, 120);
    const code = readable(extension, 20);
    return sku && (code ? `${sku} (${code})` : sku);
  }).filter(Boolean);
  return {
    action: phases.has(event.kind) ? event.kind : null,
    articles,
    articleCount: (event.articles || []).length,
    source: readable(event.source?.name, 160),
    audience: audience.filter(value => audiences.has(value)),
  };
}

function deliveryEventId(id) {
  const result = id.slice("layout:".length);
  const group = result.lastIndexOf(":approved:");
  return group < 0 ? result : result.slice(0, group);
}

function defaultAudience(action) {
  if (action === "review") return ["reviewer"];
  return action === "approved" || action == null ? [] : ["designer"];
}

function deliveryStatus(row, now) {
  if (row.status === "sending")
    return now - Date.parse(row.sendingAt) < 60_000 ? "sending" : "uncertain";
  if (row.status === "not_configured") return "failed";
  return ["sent", "uncertain", "failed"].includes(row.status) ? row.status : "pending";
}

export async function readLayoutDeliveryJournal(bindings, store) {
  const [intake, deliveries, waiting] = await Promise.all([
    store.db.prepare(`SELECT payload,created_at FROM cloud_operations WHERE kind='layout-intake'
      ORDER BY (json_extract(payload,'$.status')='pending') DESC, ordinal DESC,created_at DESC,id
      LIMIT ?`).bind(pageSize).all(),
    store.db.prepare(`SELECT id,payload,created_at FROM cloud_operations
      WHERE kind='local-arkady-notification' AND id GLOB 'layout:*'
      ORDER BY ordinal DESC,created_at DESC,id LIMIT ?`).bind(readLimit).all(),
    readLayoutEvents(bindings, { limit: readLimit }),
  ]);
  const legacyIds = [...new Set(deliveries.results.flatMap(({ id, payload }) =>
    JSON.parse(payload).layout ? [] : [deliveryEventId(id)]))];
  const previous = legacyIds.length ? await layoutDb(bindings).prepare(
    "SELECT id,payload FROM ritm_layout_events WHERE id IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(legacyIds)).all() : { results: [] };
  const events = new Map(previous.results.map(({ id, payload }) => [id, JSON.parse(payload)]));
  const now = store.now();
  const receipts = deliveries.results.map(({ id, payload, created_at: at }) => {
    const row = JSON.parse(payload);
    const event = events.get(deliveryEventId(id));
    const action = row.layout?.action ?? event?.kind ?? null;
    const audience = row.layout?.audience ?? row.departments ?? defaultAudience(action);
    const details = layoutNoticeDetails({
      kind: action, source: event?.source, articles: event?.articles,
    }, audience);
    if (row.layout) {
      details.articles = row.layout.articles.slice(0, 3).map(article => readable(article, 145)).filter(Boolean);
      details.articleCount = row.layout.articleCount;
      details.source = readable(row.layout.source, 160);
    }
    return {
      ...details, status: deliveryStatus(row, now), at: row.updatedAt || row.sendingAt || at,
      messageId: Number.isSafeInteger(row.messageId) && row.messageId > 0 ? row.messageId : null,
    };
  });
  const inJournal = new Set(deliveries.results.map(({ id }) => deliveryEventId(id)));
  const notSent = waiting.filter(({ id }) => !inJournal.has(id)).map(event => ({
    ...layoutNoticeDetails(event, defaultAudience(event.kind)), status: "pending", at: event.createdAt, messageId: null,
  }));
  return {
    ok: true,
    intake: intake.results.map(({ payload, created_at: at }) => {
      const row = JSON.parse(payload);
      return {
        sourceKind: row.sourceKind === "stock" ? "stock" : "supply",
        source: readable(row.sourceName, 160),
        status: row.outcome === "source-removed" ? "removed"
          : row.status === "complete" ? "complete" : row.attempts ? "retry" : "pending",
        reason: row.reason === "registry" ? "registry" : row.reason === "temporary" ? "temporary" : null,
        at: row.updatedAt || at,
        nextAttemptAt: Number.isSafeInteger(row.nextAttemptAt) ? new Date(row.nextAttemptAt).toISOString() : null,
        attempts: Number.isSafeInteger(row.attempts) ? row.attempts : 0,
      };
    }),
    deliveries: [...notSent, ...receipts].slice(0, pageSize),
  };
}
