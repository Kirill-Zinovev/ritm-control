import { validSupplyId } from '../src/workspace-write.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';

export function fboPrintMaterial(value) {
  const text = String(value ?? '').normalize('NFC').trim().toLowerCase();
  if (/^(?:акрил|acrylic|пмма|pmma)(?:\s*\d+(?:[.,]\d+)?\s*мм)?$/u.test(text)) return 'acrylic';
  if (/^(?:пэт|pet)(?:\s*\d+(?:[.,]\d+)?\s*мм)?$/u.test(text)) return 'pet';
  return null;
}

export function boxPrintReporting(row, next) {
  const plan = row.plan;
  const knownPlan = Number.isFinite(plan) && plan > 0;
  return {
    rowId: row.id,
    material: fboPrintMaterial(row.material),
    completed: knownPlan && Number.isFinite(row.printed) && row.printed < plan - 1e-8 && next.printed >= plan - 1e-8,
    reopened: knownPlan && Number.isFinite(row.printed) && row.printed >= plan - 1e-8 && next.printed < plan - 1e-8,
  };
}

export async function confirmFboArticleMaterial(db, request, url) {
  if (request.method !== 'POST') return json({message:'Метод недоступен.'},405);
  if (!sameOriginJson(request)) return json({message:'Откройте отчёт FBO в РИТМ Печати.'},403);
  const supplyId = url.searchParams.get('supply');
  const {rowId, material, expectedRevision} = await readJson(request,4096) ?? {};
  if (!validSupplyId(supplyId) || typeof rowId !== 'string' || !rowId.trim() || rowId.length > 240 ||
      !['acrylic','pet'].includes(material) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    return json({message:'Выберите артикул и материал.'},400);
  }
  const position = `SELECT p.supply_id,p.row_id,json_extract(p.payload,'$.material') AS sourceMaterial
    FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
    WHERE p.supply_id=? AND p.row_id=? AND p.stock_archived=0 AND s.department='box' AND s.kind='supply' AND s.retired=0`;
  const row = await db.prepare(position).bind(supplyId,rowId).first();
  if (!row) return json({message:'Артикул в этой поставке недоступен.'},404);
  if (fboPrintMaterial(row.sourceMaterial)) return json({message:'Материал уже указан в данных поставки.'},409);
  const save = expectedRevision === 0
    ? db.prepare(`INSERT INTO printing_fbo_article_materials(supply_id,row_id,material,revision)
        SELECT supply_id,row_id,?,1 FROM (${position}) WHERE sourceMaterial IS ?
        ON CONFLICT(supply_id,row_id) DO NOTHING`).bind(material,supplyId,rowId,row.sourceMaterial)
    : db.prepare(`UPDATE printing_fbo_article_materials SET material=?,revision=revision+1
        WHERE supply_id=? AND row_id=? AND revision=? AND material<>?
          AND EXISTS (SELECT 1 FROM (${position}) WHERE sourceMaterial IS ?)`)
      .bind(material,supplyId,rowId,expectedRevision,material,supplyId,rowId,row.sourceMaterial);
  const [, stored] = await db.batch([save,db.prepare(`SELECT t.material,t.revision FROM printing_fbo_article_materials t
    JOIN (${position}) p ON p.supply_id=t.supply_id AND p.row_id=t.row_id
    WHERE p.sourceMaterial IS ?`).bind(supplyId,rowId,row.sourceMaterial)]);
  const confirmed = stored.results[0];
  if (confirmed?.material === material) return json(confirmed);
  return json({message:'Материал уже изменился. Обновите записи.', current:confirmed ?? null},409);
}

const dayStart = day => Date.parse(day + 'T00:00:00+03:00');
export const afterMoscowDay = day => new Date(dayStart(day) + 86_400_000).toISOString();

const printEvents = `
      SELECT r.rowid AS seq, r.supply_id AS supplyId, date(r.recorded_at, '+3 hours') AS day,
        json_extract(r.payload, '$[1].employeeId') AS employeeId,
        COALESCE(NULLIF(json_extract(f.value, '$.rowId'), ''),
          CASE WHEN json_extract(r.payload, '$[1]')='correct' THEN json_extract(r.payload, '$[2][0].rowId')
            ELSE json_extract(r.payload, '$[1].rowId') END) AS rowId,
        json_extract(f.value, '$.article') AS article,
        json_extract(f.value, '$.material') AS material,
        json_extract(f.value, '$.pieces') AS pieces,
        json_extract(f.value, '$.correction') IS 1 AS correction,
        json_extract(f.value, '$.completed') IS 1 AS completed,
        json_extract(f.value, '$.reopened') IS 1 AS reopened
      FROM printing_receipts r JOIN printing_supplies s ON s.id=r.supply_id
      JOIN json_each(r.facts) f
      WHERE s.department='box' AND s.kind='supply'
        AND r.commit_token<>'sqlite-import' AND json_extract(f.value, '$.operation')='print'`;

const groupedEvents = byDay => `
      SELECT ${byDay ? 'day,' : ''} supplyId,rowId,
        MAX(CASE WHEN NOT correction AND pieces>0 THEN article END) AS article,
        COUNT(DISTINCT CASE WHEN NOT correction AND pieces>0 THEN material END) AS materialCount,
        MAX(CASE WHEN NOT correction AND pieces>0 THEN material END) AS material,
        SUM(CASE WHEN NOT correction AND pieces>0 THEN pieces ELSE 0 END) AS quantity,
        MAX(CASE WHEN NOT correction AND completed THEN seq ELSE 0 END) AS lastCompletion,
        MAX(CASE WHEN correction AND reopened THEN seq ELSE 0 END) AS lastReopen
      FROM events WHERE rowId IS NOT NULL AND rowId<>''
      GROUP BY ${byDay ? 'day,' : ''} supplyId,rowId HAVING quantity>0 AND article IS NOT NULL`;

const positionMaterials = `
    LEFT JOIN printing_positions p ON p.supply_id=g.supplyId AND p.row_id=g.rowId
    LEFT JOIN printing_fbo_article_materials t ON t.supply_id=g.supplyId AND t.row_id=g.rowId`;

function sourceMaterial(row) {
  return fboPrintMaterial(row.material ?? row.currentMaterial);
}

export function resolvedFboArticleMaterial(row) {
  return row.materialCount > 1 ? null : sourceMaterial(row) ?? fboPrintMaterial(row.taggedMaterial);
}

export function fboSupplyArticlesStatement(db, from, to) {
  return db.prepare(`
    WITH events AS (${printEvents} AND r.recorded_at>=? AND r.recorded_at<?),
    grouped AS (${groupedEvents(false)})
    SELECT g.*,json_extract(p.payload,'$.material') AS currentMaterial,
      t.material AS taggedMaterial, t.revision AS taggedRevision, p.row_id AS activeRow, p.stock_archived, s.retired
    FROM grouped g JOIN printing_supplies s ON s.id=g.supplyId
    ${positionMaterials}
    ORDER BY g.supplyId,g.article,g.rowId`).bind(new Date(dayStart(from)).toISOString(),afterMoscowDay(to));
}

export function formatFboSupplyArticles(results) {
  const supplies = new Map();
  for (const row of results) {
    if (!supplies.has(row.supplyId)) supplies.set(row.supplyId, []);
    const canTag = row.materialCount === 0 && !sourceMaterial(row) && row.activeRow && row.stock_archived === 0 && row.retired === 0;
    supplies.get(row.supplyId).push({
      rowId: row.rowId, article: row.article, quantity: row.quantity,
      material: resolvedFboArticleMaterial(row),
      ...(canTag && {materialRevision:row.taggedRevision ?? 0}),
      completed: row.lastCompletion > row.lastReopen,
    });
  }
  return supplies;
}

export async function readFboSupplyArticles(db, from, to) {
  const {results} = await fboSupplyArticlesStatement(db,from,to).all();
  return formatFboSupplyArticles(results);
}

export function automaticFboWeightsStatement(db, to, {from='0001-01-01',employeeId=null}={}) {
  return db.prepare(`
    WITH automatic_entries AS (
      SELECT work_date,employee_id,acrylic_fbo,pet_fbo FROM printing_fbs_fbo_sheets
      WHERE deleted_at IS NULL AND fbo_allocation_mode='auto' AND work_date BETWEEN ? AND ?
        AND (? IS NULL OR employee_id=?) AND (acrylic_fbo>0 OR pet_fbo>0)
    ), entry_days AS (SELECT DISTINCT work_date FROM automatic_entries),
    events AS (${printEvents}
      AND r.recorded_at >= (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',min(work_date),'-3 hours') FROM entry_days)
      AND r.recorded_at < ?
      AND date(r.recorded_at,'+3 hours') IN (SELECT work_date FROM entry_days)
    ), grouped AS (${groupedEvents(true)}), employee_print AS (
      SELECT day,supplyId,rowId,employeeId,SUM(pieces) AS pieces FROM events
      WHERE NOT correction AND typeof(pieces) IN ('integer','real') AND pieces>0 AND typeof(employeeId)='text'
      GROUP BY day,supplyId,rowId,employeeId
    )
    SELECT d.work_date AS date,d.employee_id AS employeeId,d.acrylic_fbo AS acrylicFbo,d.pet_fbo AS petFbo,
      e.supplyId,e.pieces,g.materialCount,g.material,json_extract(p.payload,'$.material') AS currentMaterial,
      t.material AS taggedMaterial
    FROM employee_print e JOIN grouped g USING(day,supplyId,rowId)
    JOIN automatic_entries d ON d.work_date=e.day AND d.employee_id=e.employeeId
    ${positionMaterials}
    WHERE g.lastCompletion>g.lastReopen
    ORDER BY e.day,e.employeeId,e.supplyId,e.rowId`).bind(from,to,employeeId,employeeId,afterMoscowDay(to));
}
