import { json, readJson, sameOriginJson } from './http.mjs';
import { authorizedPrintingReport } from './work-report.mjs';

const moscowDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});
const fields = ['acrylicFbs', 'acrylicFbo', 'petFbs', 'petFbo'];
const entryColumns = `work_date AS date, employee_id AS employeeId, employee_name AS employee,
  acrylic_fbs AS acrylicFbs, acrylic_fbo AS acrylicFbo, pet_fbs AS petFbs, pet_fbo AS petFbo,
  updated_at AS updatedAt, revision`;
const selectEntries = `SELECT ${entryColumns} FROM printing_fbs_fbo_sheets`;
const maxSpan = 30 * 24 * 60 * 60 * 1000;

function validDate(date) {
  if (typeof date !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

function validWorkDate(date) {
  return validDate(date) && date <= moscowDate.format(Date.now());
}

function currentEntry(db, date, employeeId) {
  return db.prepare(`SELECT ${entryColumns}, deleted_at AS deletedAt FROM printing_fbs_fbo_sheets
    WHERE work_date=? AND employee_id=?`).bind(date, employeeId);
}

const deletion = ({date, employeeId, revision}) => ({date, employeeId, revision});

function conflict(row) {
  const message = 'Запись уже изменилась. Обновите записи за выбранный день.';
  if (!row) return json({message}, 409);
  const {deletedAt, ...entry} = row;
  return json(deletedAt ? {message, deleted:deletion(row)} : {message, entry}, 409);
}

async function deleteEntry(db, date, employeeId, expectedRevision) {
  const [, saved] = await db.batch([
    db.prepare(`UPDATE printing_fbs_fbo_sheets SET deleted_at=?, revision=revision+1
      WHERE work_date=? AND employee_id=? AND revision=? AND deleted_at IS NULL`)
      .bind(new Date().toISOString(), date, employeeId, expectedRevision),
    currentEntry(db, date, employeeId),
  ]);
  const row = saved.results[0];
  if (row?.deletedAt && row.revision === expectedRevision + 1) return json({deleted:deletion(row)});
  return conflict(row);
}

export async function printingFbsFboSheets(db, request, url) {
  if (request.method === 'GET') {
    const date = url.searchParams.get('date');
    if (!validWorkDate(date)) return json({message:'Выберите рабочую дату не позднее сегодняшней.'}, 400);
    const [employees, entries, deleted] = await db.batch([
      db.prepare('SELECT id, name FROM printing_employees ORDER BY sort_order, id'),
      db.prepare(selectEntries + ' WHERE work_date=? AND deleted_at IS NULL ORDER BY employee_name, employee_id').bind(date),
      db.prepare(`SELECT employee_id AS employeeId, revision FROM printing_fbs_fbo_sheets
        WHERE work_date=? AND deleted_at IS NOT NULL ORDER BY employee_id`).bind(date),
    ]);
    return json({date, employees:employees.results, entries:entries.results, deletedEntries:deleted.results});
  }
  if (!['POST','DELETE'].includes(request.method)) return json({message:'Метод недоступен.'}, 405);
  if (!sameOriginJson(request)) return json({message:'Откройте вкладку FBS/FBO в РИТМ Печать.'}, 403);
  const input = await readJson(request, 4096);
  if (!input) return json({message:'Проверьте параметры записи.'}, 400);
  const { date, employeeId, expectedRevision } = input;
  if (!validWorkDate(date)) return json({message:'Выберите рабочую дату не позднее сегодняшней.'}, 400);
  if (typeof employeeId !== 'string' || !employeeId.length || employeeId.length > 100)
    return json({message:'Выберите сотрудника.'}, 400);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < (request.method === 'DELETE' ? 1 : 0))
    return json({message:'Обновите запись за выбранный день.'}, 400);
  if (request.method === 'DELETE') return deleteEntry(db, date, employeeId, expectedRevision);
  const quantities = fields.map(field => input[field]);
  if (!quantities.every(value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000))
    return json({message:'Укажите целое количество от 0 до 1 000 000 листов в каждом поле.'}, 400);
  const hasSheets = quantities.some(Boolean);
  if (!expectedRevision && !hasSheets) return json({message:'Укажите количество листов.'}, 400);

  const at = new Date().toISOString();
  const employee = db.prepare('SELECT id FROM printing_employees WHERE id=?').bind(employeeId);
  const save = expectedRevision === 0
    ? db.prepare(`INSERT INTO printing_fbs_fbo_sheets
        (work_date, employee_id, employee_name, acrylic_fbs, acrylic_fbo, pet_fbs, pet_fbo, updated_at, revision)
        SELECT ?, id, name, ?, ?, ?, ?, ?, 1 FROM printing_employees WHERE id=?
        ON CONFLICT(work_date, employee_id) DO NOTHING`).bind(date, ...quantities, at, employeeId)
    : db.prepare(`UPDATE printing_fbs_fbo_sheets
        SET acrylic_fbs=?, acrylic_fbo=?, pet_fbs=?, pet_fbo=?, updated_at=?, revision=revision+1, deleted_at=NULL
        WHERE work_date=? AND employee_id=? AND revision=?
          AND ((deleted_at IS NULL AND (acrylic_fbs<>? OR acrylic_fbo<>? OR pet_fbs<>? OR pet_fbo<>?))
            OR (deleted_at IS NOT NULL AND ?=1))
          AND EXISTS (SELECT 1 FROM printing_employees WHERE id=?)`)
      .bind(...quantities, at, date, employeeId, expectedRevision, ...quantities, Number(hasSheets), employeeId);
  const [, selected, saved] = await db.batch([
    save, employee, currentEntry(db, date, employeeId),
  ]);
  if (!selected.results.length) return json({message:'Сотрудник отсутствует в списке Бокса.'}, 400);
  const row = saved.results[0];
  const {deletedAt, ...entry} = row ?? {};
  if (deletedAt && row.revision === expectedRevision && !hasSheets)
    return json({message:'Укажите количество листов.'}, 400);
  // An exact retry is acknowledged without incrementing the revision again.
  if (deletedAt === null && fields.every(field => entry[field] === input[field])) return json({entry});
  return conflict(row);
}

export async function printingFbsFboReport(db, request, url, key) {
  if (request.method !== 'GET' || !authorizedPrintingReport(request, key))
    return json({message:'Маршрут недоступен.'}, 404);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!validDate(from) || !validDate(to) || from > to || Date.parse(to) - Date.parse(from) > maxSpan)
    return json({message:'Выберите период не более 31 дня.'}, 400);
  const { results } = await db.prepare(selectEntries +
    ' WHERE work_date BETWEEN ? AND ? AND deleted_at IS NULL ORDER BY work_date DESC, employee_name, employee_id').bind(from, to).all();
  return json({entries:results});
}
