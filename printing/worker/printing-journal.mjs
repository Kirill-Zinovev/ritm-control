import { normalize } from '../src/printing-workflow.mjs';
import { json } from './http.mjs';

const pageSize = 60;
const day = 86_400_000;
const russianUppercase = [...'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ'];

export async function boxIntakeEmployees(db, supply, rowId) {
  if (!supply || !rowId || rowId.length > 240) return json({message:'Проверьте артикул и поставку.'},400);
  const {results} = await db.prepare(`
    SELECT json_extract(f.value,'$.employee') AS employee,
      SUM(json_extract(f.value,'$.pieces')) AS pieces
    FROM printing_receipts r JOIN printing_supplies s ON s.id=r.supply_id
    JOIN json_each(r.facts) f
    WHERE s.department='box' AND r.supply_id=?
      AND json_extract(r.payload,'$[1].rowId')=?
      AND json_extract(r.payload,'$[1].action')='take'
      AND json_extract(f.value,'$.operation')='take'
      AND json_extract(f.value,'$.employee')<>''
      AND typeof(json_extract(f.value,'$.pieces')) IN ('integer','real')
      AND json_extract(f.value,'$.pieces')>0
    GROUP BY employee ORDER BY pieces DESC, employee
  `).bind(supply,rowId).all();
  return json({intake:results});
}

// SQLite's lower() only folds ASCII in both office SQLite and cloud D1.
function searchField(name) {
  const field = "lower(json_extract(f.value,'$." + name + "'))";
  return russianUppercase.reduce((sql, letter) => `replace(${sql},'${letter}','${letter.toLowerCase()}')`, field);
}

function moscowStart(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return NaN;
  const utc = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(date + 'T00:00:00+03:00');
}

function readCursor(raw) {
  if (!raw || raw.length > 200) return null;
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [date, receipt, ordinal] = value;
    return typeof date === 'string' && date.length > 0 && date.length <= 64 &&
      Number.isSafeInteger(receipt) && receipt >= 1 && Number.isSafeInteger(ordinal) && ordinal >= 0
      ? value : null;
  } catch { return null; }
}

export async function printingJournalPage(db, department, params) {
  const from = params.get('from') || '';
  const to = params.get('to') || '';
  const start = from && moscowStart(from);
  const end = to && moscowStart(to);
  if ((from && !Number.isFinite(start)) || (to && !Number.isFinite(end)) || (from && to && start > end))
    return json({ message:'Проверьте даты журнала. Начало периода должно быть раньше окончания или совпадать с ним.' },400);
  const article = normalize(params.get('article'));
  const employee = normalize(params.get('employee'));
  if (article.length > 160 || employee.length > 160)
    return json({ message:'Укажите артикул и имя сотрудника длиной до 160 символов.' },400);
  const rawCursor = params.get('before');
  const cursor = readCursor(rawCursor);
  if (rawCursor !== null && !cursor)
    return json({ message:'Позиция в журнале устарела. Начните поиск снова.' },400);

  const conditions = ['s.department=?'];
  const bindings = [department];
  if (from) {
    conditions.push('r.recorded_at>=?');
    bindings.push(new Date(start).toISOString());
  }
  if (to) {
    conditions.push('r.recorded_at<?');
    bindings.push(new Date(end + day).toISOString());
  }
  if (article) {
    conditions.push('instr(' + searchField('article') + ',?)>0');
    bindings.push(article);
  }
  if (employee) {
    conditions.push('instr(' + searchField('employee') + ',?)>0');
    bindings.push(employee);
  }
  if (cursor) {
    const [date, receipt, ordinal] = cursor;
    conditions.push('(r.recorded_at<? OR (r.recorded_at=? AND (r.rowid<? OR (r.rowid=? AND f.key>?))))');
    bindings.push(date,date,receipt,receipt,ordinal);
  }

  const {results} = await db.prepare(`
    SELECT r.id,r.rowid AS seq,r.recorded_at AS at,s.name AS supplyName,f.key AS ordinal,f.value AS fact
    FROM printing_receipts r JOIN printing_supplies s ON s.id=r.supply_id
    JOIN json_each(r.facts) f
    WHERE ${conditions.join(' AND ')}
    ORDER BY r.recorded_at DESC,r.rowid DESC,f.key LIMIT ?
  `).bind(...bindings,pageSize + 1).all();
  const page = results.slice(0,pageSize);
  const last = page.at(-1);
  return json({
    work:page.map(row => ({id:row.id+':'+row.ordinal,at:row.at,supplyName:row.supplyName,...JSON.parse(row.fact)})),
    next:results.length > pageSize ? JSON.stringify([last.at,last.seq,last.ordinal]) : null,
  });
}
