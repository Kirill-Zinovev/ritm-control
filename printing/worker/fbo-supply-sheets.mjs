import { validSupplyId } from '../src/workspace-write.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';

export const validSheetQuantity = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
const regularBox = "s.department='box' AND s.kind='supply'";

export function normalizeFboAllocations(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const found = new Set();
  const allocations = [];
  for (const row of value) {
    const { supplyId, acrylic, pet } = row ?? {};
    if (!validSupplyId(supplyId) || found.has(supplyId) || !validSheetQuantity(acrylic) || !validSheetQuantity(pet)) {
      return null;
    }
    found.add(supplyId);
    if (acrylic || pet) allocations.push({supplyId, acrylic, pet});
  }
  return allocations.sort((first, second) => first.supplyId.localeCompare(second.supplyId, 'en'));
}

export function readSheetAllocations(value) {
  return JSON.parse(value ?? '[]');
}

export function allocationTotals(allocations) {
  return allocations.reduce((totals, row) => {
    totals.acrylic += row.acrylic;
    totals.pet += row.pet;
    return totals;
  }, {acrylic:0, pet:0});
}

export function boxSheetSupplyOptions(db, date) {
  return db.prepare(`SELECT s.id,s.name,s.market,s.retired FROM printing_supplies s WHERE ${regularBox} AND (
    s.retired=0 OR EXISTS (
      SELECT 1 FROM printing_fbs_fbo_sheets d, json_each(d.fbo_allocations) a
      WHERE d.work_date=? AND d.deleted_at IS NULL AND json_extract(a.value,'$.supplyId')=s.id
    )) ORDER BY s.retired,s.sort_order,s.id`).bind(date);
}

// Used both in the write guard and in the result batch, so a concurrent retirement
// cannot attach a new allocation to a supply that is no longer available.
export const invalidAllocationTargets = `SELECT 1 FROM json_each(?) incoming WHERE NOT EXISTS (
  SELECT 1 FROM printing_supplies s WHERE ${regularBox} AND s.id=json_extract(incoming.value,'$.supplyId')
    AND (s.retired=0 OR s.id IN (SELECT value FROM json_each(?)))
)`;

const usageForSupply = `SELECT coalesce(sum(json_extract(a.value,'$.acrylic')),0) AS acrylic,
  coalesce(sum(json_extract(a.value,'$.pet')),0) AS pet
  FROM printing_fbs_fbo_sheets d, json_each(d.fbo_allocations) a
  WHERE d.deleted_at IS NULL AND json_extract(a.value,'$.supplyId')=?`;

async function supplySheetDetails(db,supplyId,write) {
  const requested = db.prepare(`SELECT s.id,s.name,s.market,s.status,s.retired FROM printing_supplies s
    WHERE ${regularBox} AND s.id=?`).bind(supplyId);
  const plan = db.prepare(`SELECT acrylic,pet,revision,updated_at AS updatedAt FROM printing_fbo_supply_plans
    WHERE supply_id=? ORDER BY revision DESC LIMIT 1`).bind(supplyId);
  const actual = db.prepare(usageForSupply).bind(supplyId);
  const [selected, plans, usage] = (await db.batch(write ? [write,requested,plan,actual] : [requested,plan,actual])).slice(-3);
  const found = selected.results[0];
  if (!found) return null;
  const {status,retired,...supply} = found;
  return {editable:status==='open' && retired===0, supply, plan:plans.results[0] ?? null, actual:usage.results[0]};
}

export async function printingFboSupplySheets(db,request,url) {
  const id = url.searchParams.get('supply');
  if (!validSupplyId(id)) return json({message:'Выберите поставку Бокса.'},400);
  if (!['GET','POST'].includes(request.method)) return json({message:'Метод недоступен.'},405);
  const missing = () => json({message:'Поставка Бокса не найдена.'},404);
  if (request.method==='GET') {
    const details = await supplySheetDetails(db,id);
    if (!details) return missing();
    const {editable,...report} = details;
    return json(report);
  }
  if (!sameOriginJson(request)) return json({message:'Откройте поставку в РИТМ Печати.'},403);
  const input = await readJson(request,4096);
  const {acrylic,pet,expectedRevision} = input ?? {};
  if (!validSheetQuantity(acrylic) || !validSheetQuantity(pet)) {
    return json({message:'Укажите целое количество от 0 до 1 000 000 листов в каждом поле.'},400);
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision<0) {
    return json({message:'Обновите план поставки.'},400);
  }
  const at = new Date(Date.now()).toISOString();
  const save = db.prepare(`INSERT INTO printing_fbo_supply_plans(supply_id,revision,acrylic,pet,updated_at)
    SELECT s.id,?+1,?,?,? FROM printing_supplies s
    WHERE ${regularBox} AND s.id=? AND s.retired=0 AND s.status='open'
      AND coalesce((SELECT max(revision) FROM printing_fbo_supply_plans WHERE supply_id=s.id),0)=?
      AND NOT EXISTS (SELECT 1 FROM printing_fbo_supply_plans WHERE supply_id=s.id AND revision=? AND acrylic=? AND pet=?)`)
    .bind(expectedRevision,acrylic,pet,at,id,expectedRevision,expectedRevision,acrylic,pet);
  const details = await supplySheetDetails(db,id,save);
  if (!details) return missing();
  const {editable,...report} = details;
  if (report.plan?.acrylic===acrylic && report.plan?.pet===pet) return json(report);
  return json({message:editable ? 'План уже изменился. Обновите поставку.' : 'Изменить план можно в открытой поставке Бокса.',...report},409);
}

function reportTime(to) {
  // The day selected in Printing is a calendar day in Moscow.
  return new Date(Date.parse(to+'T00:00:00+03:00')+86_400_000).toISOString();
}

export function boxSheetSupplyReportStatement(db,from,to,articleSupplyIds) {
  return db.prepare(`WITH allocations AS (
    SELECT d.work_date AS work_date, json_extract(a.value,'$.supplyId') AS supply_id,
      json_extract(a.value,'$.acrylic') AS acrylic, json_extract(a.value,'$.pet') AS pet
    FROM printing_fbs_fbo_sheets d, json_each(d.fbo_allocations) a
    WHERE d.deleted_at IS NULL AND d.work_date<=?
  ), usage AS (
    SELECT supply_id, sum(acrylic) AS acrylic, sum(pet) AS pet,
      sum(CASE WHEN work_date>=? THEN acrylic ELSE 0 END) AS period_acrylic,
      sum(CASE WHEN work_date>=? THEN pet ELSE 0 END) AS period_pet
    FROM allocations GROUP BY supply_id
  ), plans AS (
    SELECT supply_id, acrylic, pet, row_number() OVER (PARTITION BY supply_id ORDER BY revision DESC) AS position
    FROM printing_fbo_supply_plans WHERE updated_at<?
  )
  SELECT s.id,s.name,s.market, p.acrylic AS planAcrylic,p.pet AS planPet,
    coalesce(u.acrylic,0) AS actualAcrylic,coalesce(u.pet,0) AS actualPet,
    coalesce(u.period_acrylic,0) AS periodAcrylic,coalesce(u.period_pet,0) AS periodPet
  FROM printing_supplies s
    LEFT JOIN usage u ON u.supply_id=s.id
    LEFT JOIN plans p ON p.supply_id=s.id AND p.position=1
  WHERE ${regularBox} AND (
    coalesce(u.period_acrylic,0)>0 OR coalesce(u.period_pet,0)>0
    OR s.id IN (SELECT value FROM json_each(?))
    OR (s.retired=0 AND s.status='open' AND p.supply_id IS NOT NULL)
  ) ORDER BY s.retired,s.sort_order,s.id`).bind(to,from,from,reportTime(to),JSON.stringify(articleSupplyIds));
}

export function formatBoxSheetSupplyReport(entries, rows, articlesBySupply) {
  const unallocated = entries.reduce((totals,entry)=>{
    const allocated = allocationTotals(readSheetAllocations(entry.fboAllocations));
    totals.acrylic += entry.acrylicFbo - allocated.acrylic;
    totals.pet += entry.petFbo - allocated.pet;
    return totals;
  },{acrylic:0,pet:0});
  const supplies = rows.map(row=>({
    id:row.id,name:row.name,market:row.market,
    plan:row.planAcrylic===null ? null : {acrylic:row.planAcrylic,pet:row.planPet},
    actual:{acrylic:row.actualAcrylic,pet:row.actualPet},
    periodActual:{acrylic:row.periodAcrylic,pet:row.periodPet},
    articles:articlesBySupply.get(row.id) ?? [],
  }));
  return {unallocated,supplies};
}
