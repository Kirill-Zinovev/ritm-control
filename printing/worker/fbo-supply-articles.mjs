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

export async function readFboSupplyArticles(db, from, to) {
  const start = new Date(from + 'T00:00:00+03:00').toISOString();
  const end = new Date(Date.parse(to + 'T00:00:00+03:00') + 86_400_000).toISOString();
  const {results} = await db.prepare(`
    WITH events AS (
      SELECT r.rowid AS seq, r.supply_id AS supplyId,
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
        AND r.recorded_at>=? AND r.recorded_at<? AND r.commit_token<>'sqlite-import'
        AND json_extract(f.value, '$.operation')='print'
    ), grouped AS (
      SELECT supplyId,rowId,
        MAX(CASE WHEN NOT correction AND pieces>0 THEN article END) AS article,
        COUNT(DISTINCT CASE WHEN NOT correction AND pieces>0 THEN material END) AS materialCount,
        MAX(CASE WHEN NOT correction AND pieces>0 THEN material END) AS material,
        SUM(CASE WHEN NOT correction AND pieces>0 THEN pieces ELSE 0 END) AS quantity,
        MAX(CASE WHEN NOT correction AND completed THEN seq ELSE 0 END) AS lastCompletion,
        MAX(CASE WHEN correction AND reopened THEN seq ELSE 0 END) AS lastReopen
      FROM events WHERE rowId IS NOT NULL AND rowId<>''
      GROUP BY supplyId,rowId HAVING quantity>0 AND article IS NOT NULL
    )
    SELECT g.*,json_extract(p.payload,'$.material') AS currentMaterial,
      t.material AS taggedMaterial, t.revision AS taggedRevision, p.row_id AS activeRow, p.stock_archived, s.retired
    FROM grouped g JOIN printing_supplies s ON s.id=g.supplyId
    LEFT JOIN printing_positions p ON p.supply_id=g.supplyId AND p.row_id=g.rowId
    LEFT JOIN printing_fbo_article_materials t ON t.supply_id=g.supplyId AND t.row_id=g.rowId
    ORDER BY g.supplyId,g.article,g.rowId`).bind(start,end).all();
  const supplies = new Map();
  for (const row of results) {
    if (!supplies.has(row.supplyId)) supplies.set(row.supplyId, []);
    const knownMaterial = fboPrintMaterial(row.material ?? row.currentMaterial);
    const canTag = row.materialCount === 0 && !knownMaterial && row.activeRow && row.stock_archived === 0 && row.retired === 0;
    supplies.get(row.supplyId).push({
      rowId: row.rowId, article: row.article, quantity: row.quantity,
      material: row.materialCount > 1 ? null : knownMaterial ?? fboPrintMaterial(row.taggedMaterial),
      ...(canTag && {materialRevision:row.taggedRevision ?? 0}),
      completed: row.lastCompletion > row.lastReopen,
    });
  }
  return supplies;
}
