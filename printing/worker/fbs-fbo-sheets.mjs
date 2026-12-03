import { json, readJson, sameOriginJson } from './http.mjs';
import { authorizedPrintingReport } from './work-report.mjs';
import { automaticFboWeightsStatement, confirmFboArticleMaterial, fboSupplyArticlesStatement,
  formatFboSupplyArticles } from './fbo-supply-articles.mjs';
import { allocationTotals, automaticFboAllocations, boxSheetSupplyOptions, boxSheetSupplyReportStatement,
  effectiveSheetAllocations, formatBoxSheetSupplyReport, invalidAllocationTargets, moscowSheetDate,
  normalizeFboAllocations, printingFboSupplySheets, readSheetAllocations,
  validSheetQuantity } from './fbo-supply-sheets.mjs';

const fields = ['acrylicFbs', 'acrylicFbo', 'petFbs', 'petFbo'];
const entryColumns = `work_date AS date, employee_id AS employeeId, employee_name AS employee,
  acrylic_fbs AS acrylicFbs, acrylic_fbo AS acrylicFbo, pet_fbs AS petFbs, pet_fbo AS petFbo,
  updated_at AS updatedAt, revision, fbo_allocations AS fboAllocations, fbo_allocation_mode AS allocationMode`;
const selectEntries = `SELECT ${entryColumns} FROM printing_fbs_fbo_sheets`;
const maxSpan = 30 * 24 * 60 * 60 * 1000;

function validDate(date) {
  if (typeof date !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

function validWorkDate(date) {
  return validDate(date) && date <= moscowSheetDate();
}

function currentEntry(db, date, employeeId) {
  return db.prepare(`SELECT ${entryColumns}, deleted_at AS deletedAt FROM printing_fbs_fbo_sheets
    WHERE work_date=? AND employee_id=?`).bind(date, employeeId);
}

const deletion = ({date, employeeId, revision}) => ({date, employeeId, revision});

function displayEntry(row, {includeAllocations=true,automatic}={}) {
  const {deletedAt,fboAllocations,allocationMode,...entry} = row;
  if (!includeAllocations) return entry;
  const allocations = effectiveSheetAllocations(row,automatic);
  return {...entry, ...(allocationMode==='auto' && {allocationMode}), ...(allocations.length && {allocations})};
}

function conflict(row, automatic) {
  const message = 'Запись уже изменилась. Обновите записи за выбранный день.';
  if (!row) return json({message}, 409);
  return json(row.deletedAt ? {message, deleted:deletion(row)} : {message, entry:displayEntry(row,{automatic})}, 409);
}

async function deleteEntry(db, date, employeeId, expectedRevision) {
  const [, saved, weights] = await db.batch([
    db.prepare(`UPDATE printing_fbs_fbo_sheets SET deleted_at=?, revision=revision+1
      WHERE work_date=? AND employee_id=? AND revision=? AND deleted_at IS NULL`)
      .bind(new Date().toISOString(), date, employeeId, expectedRevision),
    currentEntry(db, date, employeeId),
    automaticFboWeightsStatement(db,date,{from:date,employeeId}),
  ]);
  const row = saved.results[0];
  if (row?.deletedAt && row.revision === expectedRevision + 1) return json({deleted:deletion(row)});
  return conflict(row,automaticFboAllocations(weights.results));
}

export async function printingFbsFboSheets(db, request, url) {
  if (url.searchParams.get('view')==='supply') return printingFboSupplySheets(db,request,url);
  if (url.searchParams.get('view')==='article-material') return confirmFboArticleMaterial(db,request,url);
  if (request.method === 'GET') {
    const date = url.searchParams.get('date');
    if (!validWorkDate(date)) return json({message:'Выберите рабочую дату не позднее сегодняшней.'}, 400);
    const [employees, entries, deleted, supplies, sheetReport, articleRows, weights] = await db.batch([
      db.prepare('SELECT id, name FROM printing_employees ORDER BY sort_order, id'),
      db.prepare(selectEntries + ' WHERE work_date=? AND deleted_at IS NULL ORDER BY employee_name, employee_id').bind(date),
      db.prepare(`SELECT employee_id AS employeeId, revision FROM printing_fbs_fbo_sheets
        WHERE work_date=? AND deleted_at IS NOT NULL ORDER BY employee_id`).bind(date),
      boxSheetSupplyOptions(db,date),
      boxSheetSupplyReportStatement(db,date,date),
      fboSupplyArticlesStatement(db,date,date),
      automaticFboWeightsStatement(db,date),
    ]);
    const articles = formatFboSupplyArticles(articleRows.results);
    const automatic = automaticFboAllocations(weights.results);
    return json({date, employees:employees.results, entries:entries.results.map(row=>displayEntry(row,{automatic})),
      deletedEntries:deleted.results, supplies:supplies.results.map(({retired,...supply})=>retired ? {...supply,writable:false} : supply),
      supplyReport:formatBoxSheetSupplyReport(entries.results,sheetReport.results,articles,automatic,date)});
  }
  if (!['POST','DELETE'].includes(request.method)) return json({message:'Метод недоступен.'}, 405);
  if (!sameOriginJson(request)) return json({message:'Откройте вкладку FBS/FBO в РИТМ Печать.'}, 403);
  const input = await readJson(request, 28*1024);
  if (!input) return json({message:'Проверьте параметры записи.'}, 400);
  const { date, employeeId, expectedRevision } = input;
  if (!validWorkDate(date)) return json({message:'Выберите рабочую дату не позднее сегодняшней.'}, 400);
  if (typeof employeeId !== 'string' || !employeeId.length || employeeId.length > 100)
    return json({message:'Выберите сотрудника.'}, 400);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < (request.method === 'DELETE' ? 1 : 0))
    return json({message:'Обновите запись за выбранный день.'}, 400);
  if (request.method === 'DELETE') return deleteEntry(db, date, employeeId, expectedRevision);
  const quantities = fields.map(field => input[field]);
  if (!quantities.every(validSheetQuantity))
    return json({message:'Укажите целое количество от 0 до 1 000 000 листов в каждом поле.'}, 400);
  const hasSheets = quantities.some(Boolean);
  if (!expectedRevision && !hasSheets) return json({message:'Укажите количество листов.'}, 400);

  const supplied = Object.hasOwn(input,'allocations');
  const requested = supplied ? normalizeFboAllocations(input.allocations) : undefined;
  if (requested === null) return json({message:'Укажите один расход акрила и ПЭТ для каждой поставки Бокса.'},400);
  const requestedJson = supplied ? JSON.stringify(requested) : undefined;
  const matchesRequest = row => row?.deletedAt===null && fields.every(field=>row[field]===input[field]) &&
    (supplied ? row.allocationMode==='manual' && row.fboAllocations===requestedJson
      : row.allocationMode==='auto' || readSheetAllocations(row.fboAllocations).length>0);
  const savedResponse = (row, automatic) =>
    matchesRequest(row) ? json({entry:displayEntry(row,{automatic})}) : conflict(row,automatic);
  const weightRead = automaticFboWeightsStatement(db,date,{from:date,employeeId});
  const existing = await currentEntry(db,date,employeeId).first();
  if (existing && existing.revision!==expectedRevision) {
    if (existing.allocationMode!=='auto' || existing.deletedAt) return savedResponse(existing);
    const [saved,weights] = await db.batch([currentEntry(db,date,employeeId),weightRead]);
    return savedResponse(saved.results[0],automaticFboAllocations(weights.results));
  }
  if (existing?.deletedAt && !hasSheets) return json({message:'Укажите количество листов.'},400);
  const previous = existing && !existing.deletedAt ? readSheetAllocations(existing.fboAllocations) : [];
  const mode = supplied || previous.length ? 'manual' : 'auto';
  const allocations = requested ?? previous;
  const totals = allocationTotals(allocations);
  if (totals.acrylic>input.acrylicFbo || totals.pet>input.petFbo) {
    return json({message:'Распределённые листы не могут превышать итог FBO по каждому материалу.'},400);
  }
  const allocationJson = requestedJson ?? JSON.stringify(previous);
  const previousIds = JSON.stringify(previous.map(row=>row.supplyId));
  const at = new Date().toISOString();
  const employee = db.prepare('SELECT id FROM printing_employees WHERE id=?').bind(employeeId);
  const eligibility = db.prepare(invalidAllocationTargets+' LIMIT 1').bind(allocationJson,previousIds);
  const save = expectedRevision === 0
    ? db.prepare(`INSERT INTO printing_fbs_fbo_sheets
        (work_date, employee_id, employee_name, acrylic_fbs, acrylic_fbo, pet_fbs, pet_fbo, updated_at, revision,
          fbo_allocations,fbo_allocation_mode)
        SELECT ?, id, name, ?, ?, ?, ?, ?, 1, ?, ? FROM printing_employees WHERE id=?
        AND NOT EXISTS (${invalidAllocationTargets})
        ON CONFLICT(work_date, employee_id) DO NOTHING`)
      .bind(date, ...quantities, at, allocationJson, mode, employeeId, allocationJson, previousIds)
    : db.prepare(`UPDATE printing_fbs_fbo_sheets
        SET acrylic_fbs=?, acrylic_fbo=?, pet_fbs=?, pet_fbo=?, updated_at=?, revision=revision+1,
          deleted_at=NULL, fbo_allocations=?, fbo_allocation_mode=?
        WHERE work_date=? AND employee_id=? AND revision=? AND ?=1
          AND (deleted_at IS NOT NULL OR acrylic_fbs<>? OR acrylic_fbo<>? OR pet_fbs<>? OR pet_fbo<>?
            OR fbo_allocations<>? OR fbo_allocation_mode<>?)
          AND EXISTS (SELECT 1 FROM printing_employees WHERE id=?)
          AND NOT EXISTS (${invalidAllocationTargets})`)
      .bind(...quantities, at, allocationJson, mode, date, employeeId, expectedRevision, Number(Boolean(existing)),
        ...quantities, allocationJson, mode, employeeId, allocationJson, previousIds);
  const [, selected, invalid, saved, weights] = await db.batch([
    save, employee, eligibility, currentEntry(db, date, employeeId), weightRead,
  ]);
  if (!selected.results.length) return json({message:'Сотрудник отсутствует в списке Бокса.'}, 400);
  const row = saved.results[0];
  if (invalid.results.length) return json({message:'Одна из поставок недоступна для распределения листов. Обновите список.'},400);
  // An exact retry is acknowledged without incrementing the revision again.
  return savedResponse(row,automaticFboAllocations(weights.results));
}

export async function printingFbsFboReport(db, request, url, key) {
  if (request.method !== 'GET' || !authorizedPrintingReport(request, key))
    return json({message:'Маршрут недоступен.'}, 404);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!validDate(from) || !validDate(to) || from > to || Date.parse(to) - Date.parse(from) > maxSpan)
    return json({message:'Выберите период не более 31 дня.'}, 400);
  const [entries, supplies, articleRows, weights] = await db.batch([
    db.prepare(selectEntries + ' WHERE work_date BETWEEN ? AND ? AND deleted_at IS NULL ORDER BY work_date DESC, employee_name, employee_id')
      .bind(from,to),
    boxSheetSupplyReportStatement(db,from,to),
    fboSupplyArticlesStatement(db,from,to),
    automaticFboWeightsStatement(db,to),
  ]);
  const articles = formatFboSupplyArticles(articleRows.results);
  const automatic = automaticFboAllocations(weights.results);
  return json({entries:entries.results.map(row=>displayEntry(row,{includeAllocations:false})),
    supplyReport:formatBoxSheetSupplyReport(entries.results,supplies.results,articles,automatic,from)});
}
