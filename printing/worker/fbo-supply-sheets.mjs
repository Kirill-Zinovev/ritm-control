import { validSupplyId } from '../src/workspace-write.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';
import { afterMoscowDay, automaticFboWeightsStatement, resolvedFboArticleMaterial } from './fbo-supply-articles.mjs';

export const validSheetQuantity = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
const regularBox = "s.department='box' AND s.kind='supply'";
const moscowDate = new Intl.DateTimeFormat('en-CA', {
  timeZone:'Europe/Moscow', year:'numeric', month:'2-digit', day:'2-digit',
});
export const moscowSheetDate = () => moscowDate.format(Date.now());
const compareSupplyIds = (first, second) => first < second ? -1 : Number(first !== second);
const entryKey = row => row.date + '\0' + row.employeeId;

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

function decimalWeight(pieces) {
  const [mantissa,exponent='0'] = pieces.toString().split('e');
  const [whole,fraction=''] = mantissa.split('.');
  return {value:BigInt(whole+fraction),scale:fraction.length-Number(exponent)};
}

function apportion(weights, sheets) {
  if (!sheets || !weights.length) return [];
  // Use exact arithmetic for ranking remainders, including fractional pieces
  // from a sheet multiplier. Ties are resolved by the stable supply id.
  const scale = weights.reduce((maximum,row) => Math.max(maximum,row.scale),0);
  const supplyWeights = new Map();
  for (const {supplyId,value,scale:weightScale} of weights) {
    const units = value * 10n ** BigInt(scale-weightScale);
    supplyWeights.set(supplyId,(supplyWeights.get(supplyId) ?? 0n) + units);
  }
  const total = [...supplyWeights.values()].reduce((sum,value) => sum + value,0n);
  let remainderSheets = sheets;
  const shares = [...supplyWeights].map(([supplyId,weight]) => {
    const scaled = weight * BigInt(sheets);
    const count = Number(scaled / total);
    remainderSheets -= count;
    return {supplyId,count,remainder:scaled % total};
  }).sort((first,second) => first.remainder === second.remainder
    ? compareSupplyIds(first.supplyId,second.supplyId)
    : first.remainder > second.remainder ? -1 : 1);
  for (const share of shares.slice(0,remainderSheets)) share.count++;
  return shares.filter(share => share.count > 0);
}

export function automaticFboAllocations(rows) {
  const weightedDays = new Map();
  for (const row of rows) {
    const material = resolvedFboArticleMaterial(row);
    if (!material || !Number.isFinite(row.pieces) || row.pieces <= 0) continue;
    const key = entryKey(row);
    if (!weightedDays.has(key)) weightedDays.set(key,{date:row.date,acrylicFbo:row.acrylicFbo,petFbo:row.petFbo,acrylic:[],pet:[]});
    weightedDays.get(key)[material].push({supplyId:row.supplyId,...decimalWeight(row.pieces)});
  }
  const allocated = new Map();
  for (const [key,day] of weightedDays) {
    const supplies = new Map();
    for (const material of ['acrylic','pet']) {
      for (const {supplyId,count} of apportion(day[material],day[material+'Fbo'])) {
        if (!supplies.has(supplyId)) supplies.set(supplyId,{supplyId,acrylic:0,pet:0});
        supplies.get(supplyId)[material] = count;
      }
    }
    allocated.set(key,{date:day.date,allocations:[...supplies.values()].sort((first,second) =>
      compareSupplyIds(first.supplyId,second.supplyId))});
  }
  return allocated;
}

export function effectiveSheetAllocations(row, automatic) {
  return row.allocationMode === 'auto' ? automatic?.get(entryKey(row))?.allocations ?? [] : readSheetAllocations(row.fboAllocations);
}

function automaticUsage(automatic, from='0001-01-01') {
  const usage = new Map();
  for (const day of automatic.values()) {
    for (const allocation of day.allocations) {
      const {supplyId,acrylic,pet} = allocation;
      if (!usage.has(supplyId)) usage.set(supplyId,{acrylic:0,pet:0,periodAcrylic:0,periodPet:0});
      const total = usage.get(supplyId);
      total.acrylic += acrylic;
      total.pet += pet;
      if (day.date >= from) {
        total.periodAcrylic += acrylic;
        total.periodPet += pet;
      }
    }
  }
  return usage;
}

export function boxSheetSupplyOptions(db, date) {
  return db.prepare(`SELECT s.id,s.name,s.market,s.retired FROM printing_supplies s WHERE ${regularBox} AND (
    s.retired=0 OR EXISTS (
      SELECT 1 FROM printing_fbs_fbo_sheets d, json_each(d.fbo_allocations) a
      WHERE d.work_date=? AND d.deleted_at IS NULL AND d.fbo_allocation_mode='manual'
        AND json_extract(a.value,'$.supplyId')=s.id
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
  WHERE d.deleted_at IS NULL AND d.fbo_allocation_mode='manual' AND json_extract(a.value,'$.supplyId')=?`;

async function supplySheetDetails(db,supplyId,write) {
  const requested = db.prepare(`SELECT s.id,s.name,s.market,s.status,s.retired FROM printing_supplies s
    WHERE ${regularBox} AND s.id=?`).bind(supplyId);
  const plan = db.prepare(`SELECT acrylic,pet,revision,updated_at AS updatedAt FROM printing_fbo_supply_plans
    WHERE supply_id=? ORDER BY revision DESC LIMIT 1`).bind(supplyId);
  const actual = db.prepare(usageForSupply).bind(supplyId);
  const weights = automaticFboWeightsStatement(db,moscowSheetDate());
  const [selected, plans, usage, automaticWeights] = (await db.batch([...(write ? [write] : []),requested,plan,actual,weights])).slice(-4);
  const found = selected.results[0];
  if (!found) return null;
  const {status,retired,...supply} = found;
  const assigned = automaticUsage(automaticFboAllocations(automaticWeights.results)).get(supplyId);
  const manual = usage.results[0];
  return {editable:status==='open' && retired===0, supply, plan:plans.results[0] ?? null,
    actual:{acrylic:manual.acrylic+(assigned?.acrylic ?? 0),pet:manual.pet+(assigned?.pet ?? 0)}};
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

export function boxSheetSupplyReportStatement(db,from,to) {
  return db.prepare(`WITH allocations AS (
    SELECT d.work_date AS work_date, json_extract(a.value,'$.supplyId') AS supply_id,
      json_extract(a.value,'$.acrylic') AS acrylic, json_extract(a.value,'$.pet') AS pet
    FROM printing_fbs_fbo_sheets d, json_each(d.fbo_allocations) a
    WHERE d.deleted_at IS NULL AND d.fbo_allocation_mode='manual' AND d.work_date<=?
  ), usage AS (
    SELECT supply_id, sum(acrylic) AS acrylic, sum(pet) AS pet,
      sum(CASE WHEN work_date>=? THEN acrylic ELSE 0 END) AS period_acrylic,
      sum(CASE WHEN work_date>=? THEN pet ELSE 0 END) AS period_pet
    FROM allocations GROUP BY supply_id
  ), plans AS (
    SELECT supply_id, acrylic, pet, row_number() OVER (PARTITION BY supply_id ORDER BY revision DESC) AS position
    FROM printing_fbo_supply_plans WHERE updated_at<?
  )
  SELECT s.id,s.name,s.market,s.status,s.retired,p.acrylic AS planAcrylic,p.pet AS planPet,
    coalesce(u.acrylic,0) AS actualAcrylic,coalesce(u.pet,0) AS actualPet,
    coalesce(u.period_acrylic,0) AS periodAcrylic,coalesce(u.period_pet,0) AS periodPet
  FROM printing_supplies s
    LEFT JOIN usage u ON u.supply_id=s.id
    LEFT JOIN plans p ON p.supply_id=s.id AND p.position=1
  WHERE ${regularBox} ORDER BY s.retired,s.sort_order,s.id`).bind(to,from,from,afterMoscowDay(to));
}

export function formatBoxSheetSupplyReport(entries, rows, articlesBySupply, automatic, from) {
  const unallocated = entries.reduce((totals,entry)=>{
    const allocated = allocationTotals(effectiveSheetAllocations(entry,automatic));
    totals.acrylic += entry.acrylicFbo - allocated.acrylic;
    totals.pet += entry.petFbo - allocated.pet;
    return totals;
  },{acrylic:0,pet:0});
  const autoUsage = automaticUsage(automatic,from);
  const supplies = [];
  for (const row of rows) {
    const auto = autoUsage.get(row.id);
    const plan = row.planAcrylic===null ? null : {acrylic:row.planAcrylic,pet:row.planPet};
    const actual = {acrylic:row.actualAcrylic+(auto?.acrylic ?? 0),pet:row.actualPet+(auto?.pet ?? 0)};
    const periodActual = {acrylic:row.periodAcrylic+(auto?.periodAcrylic ?? 0),pet:row.periodPet+(auto?.periodPet ?? 0)};
    const articles = articlesBySupply.get(row.id) ?? [];
    if (periodActual.acrylic || periodActual.pet || articles.length || (plan && row.retired===0 && row.status==='open')) {
      supplies.push({id:row.id,name:row.name,market:row.market,plan,actual,periodActual,articles});
    }
  }
  return {unallocated,supplies};
}
