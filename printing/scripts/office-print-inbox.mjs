import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const supplyIdPattern = /^[\w-]{20,100}:\d{1,16}$/;
const departments = new Set(['box', 'roll']);
const layouts = new Set(['available', 'missing', 'unknown']);
const area = value => Number.isFinite(value) && value > 0 ? value : null;
const progress = value => Number.isFinite(value) && value >= 0 ? value : null;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const boundedText = (value, length) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const secureUrl = value => typeof value === 'string' && /^https:\/\/[^\s]+$/i.test(value) ? value : '';

export function printDatabase(dbFile, readOnly) {
  if (!statSync(dbFile).isFile()) throw new Error('Файл действующей базы Печати не найден.');
  const db = new DatabaseSync(dbFile, { readOnly, timeout: 5000 });
  try {
    if (db.prepare('SELECT ready FROM printing_import WHERE singleton = 1').get()?.ready !== 1) {
      throw new Error('Начальный импорт базы Печати не подтверждён.');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function isOpenSupply(supply, department) {
  return supply?.department === department && (supply.status === 'open' || (Number.isSafeInteger(supply.shipmentEdit) && supply.shipmentEdit > 0)) &&
    typeof supply.id === 'string' && supplyIdPattern.test(supply.id) &&
    boundedText(supply.name, 300).length > 0 && positiveInteger(supply.count);
}

export function missingPrintingSupplies({ dbFile, supplies, department }) {
  if (!departments.has(department) || !Array.isArray(supplies)) {
    throw new Error('Получен неверный список поставок Печати.');
  }
  const db = printDatabase(dbFile, true);
  try {
    const find = db.prepare('SELECT department FROM printing_supplies WHERE id = ?');
    const seen = new Set();
    return supplies.filter(supply => {
      if (!isOpenSupply(supply, department)) return false;
      if (seen.has(supply.id)) throw new Error(`Дублируется идентификатор поставки Печати ${supply.id}.`);
      seen.add(supply.id);
      const existing = find.get(supply.id);
      if (existing && existing.department !== department) {
        throw new Error(`Участок поставки ${supply.id} расходится с локальной базой Печати.`);
      }
      if(!existing)return supply.status === 'open';
      if(!Number.isSafeInteger(supply.shipmentEdit))return false;
      const current=db.prepare("select min(json_extract(payload,'$.shipmentEdit')) v, count(*) n, count(json_extract(payload,'$.shipmentEdit')) k from printing_positions where supply_id=? and stock_archived=0").get(supply.id);
      return current.k!==current.n||current.v!==supply.shipmentEdit;
    });
  } finally {
    db.close();
  }
}

export function retirePrintingSupplies({ dbFile, supplies, retiredSupplyIds, department }) {
  if (!departments.has(department) || !Array.isArray(supplies) || !Array.isArray(retiredSupplyIds)) {
    throw new Error('Получены неверные идентификаторы удалённых поставок Печати.');
  }
  if (!retiredSupplyIds.length) return 0;
  const localDocument = `RITM_LOCAL_D1_${department.toUpperCase()}_PRINTING`;
  const active = new Set(supplies.map(supply => supply?.id));
  if (retiredSupplyIds.some(id => typeof id !== 'string' || !supplyIdPattern.test(id) ||
      (id.startsWith('RITM_LOCAL_D1_') && id.split(':')[0] !== localDocument) || active.has(id))) {
    throw new Error('Получены неверные идентификаторы удалённых поставок Печати.');
  }
  const ids = JSON.stringify(retiredSupplyIds);
  const db = printDatabase(dbFile, false);
  try {
    // Imported keys carry their document ID, so validate the department against the local record.
    const invalid = db.prepare(`SELECT 1 FROM printing_supplies
      WHERE id IN (SELECT value FROM json_each(?)) AND (department<>? OR kind<>'supply')
      LIMIT 1`).get(ids, department);
    if (invalid) throw new Error('Участок или тип удалённой поставки расходится с локальной базой Печати.');
    return db.prepare(`UPDATE printing_supplies SET retired=1
      WHERE department=? AND kind='supply' AND retired=0
      AND id IN (SELECT value FROM json_each(?))`)
      .run(department, ids).changes;
  } finally {
    db.close();
  }
}

export function retirePrintingPositions({ dbFile, retiredPositions, department }) {
  const document = `RITM_LOCAL_D1_${department.toUpperCase()}_PRINTING`;
  if (!departments.has(department) || !Array.isArray(retiredPositions) || retiredPositions.length > 25_000 ||
      retiredPositions.some(item => item?.department !== department || !supplyIdPattern.test(item.supplyId) ||
        item.supplyId.startsWith('RITM_LOCAL_D1_') && item.supplyId.split(':')[0] !== document ||
        !boundedText(item.rowId, 240) || item.rowId.length > 240 ||
        typeof item.rawUid !== 'string' || item.rawUid.length > 240 ||
        !boundedText(item.article, 160) || item.article.length > 160)) {
    throw new Error('Главный РИТМ не подтвердил снятые с плана позиции Печати.');
  }
  if (!retiredPositions.length) return 0;
  const db = printDatabase(dbFile, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    const find = db.prepare(`SELECT p.row_id AS id,p.stock_archived AS archived,
        json_extract(p.payload,'$.rawUid') AS rawUid,json_extract(p.payload,'$.article') AS article
      FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      WHERE s.department=? AND s.kind='supply' AND s.id=?
        AND (p.row_id=? OR (?<>'' AND json_extract(p.payload,'$.rawUid')=?))`);
    const retire = db.prepare(`UPDATE printing_positions SET stock_archived=1,revision=revision+1
      WHERE supply_id=? AND row_id=? AND stock_archived=0`);
    let changed = 0;
    for (const { supplyId, rowId, rawUid, article } of retiredPositions) {
      const candidates = find.all(department, supplyId, rowId, rawUid, rawUid);
      const exact = candidates.find(row => row.id === rowId);
      const row = exact || (candidates.length === 1 ? candidates[0] : null);
      if (!row || row.article !== article || (rawUid && row.rawUid !== rawUid)) continue;
      if (!row.archived) changed += retire.run(supplyId, row.id).changes;
    }
    db.exec('COMMIT');
    return changed;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally { db.close(); }
}

function localRolls(source) {
  if (!Array.isArray(source)) return null;
  const identifiers = new Set();
  return source.map(roll => {
    const id = boundedText(roll?.id, 240);
    const name = boundedText(roll?.name, 100);
    const printed = progress(roll?.printed);
    const cut = progress(roll?.cut);
    if (!id || !name || identifiers.has(id) || !positiveInteger(roll.quantity) || printed == null || cut == null) {
      throw new Error('Источник вернул некорректные данные о рулонах.');
    }
    identifiers.add(id);
    return { id, name, number: positiveInteger(roll.number) ? roll.number : 1, quantity: roll.quantity,
      printed, cut, printEmployee: boundedText(roll.printEmployee, 100), legacyOnly: roll.legacyOnly === true };
  });
}

export function normalizedRow(source, supply, department) {
  if (typeof source?.id !== 'string' || !source.id.trim() || source.id.length > 240 ||
      !boundedText(source.article, 160) || !positiveInteger(source.plan)) {
    throw new Error(`Поставка ${supply.id} содержит строку без подтверждённого артикула, ID или количества.`);
  }
  const machine = boundedText(source.machine, 100);
  if (supply.kind === 'stock' && source.urgent !== undefined && typeof source.urgent !== 'boolean') {
    throw new Error('Приоритет задания запасов не подтверждён.');
  }
  const sheetsInProduct = positiveInteger(source.sheetsInProduct) ? source.sheetsInProduct : null;
  const multiplicity = positiveInteger(source.multiplicity) ? source.multiplicity : null;
  const row = {
    id: source.id,
    rawUid: boundedText(source.rawUid, 240),
    catalogStore: /^[12]$/.test(source.catalogStore ?? source.store) ? String(source.catalogStore ?? source.store) : '',
    article: boundedText(source.article, 160),
    name: boundedText(source.name, 500),
    photo: secureUrl(source.photo),
    machine,
    material: boundedText(source.material, 160),
    extension: boundedText(source.extension, 100),
    ...(source.catalogMissing === true && { catalogMissing: true }),
    ...(supply.kind === 'stock' && source.urgent !== undefined && { urgent: source.urgent }),
    ...(Number.isSafeInteger(supply.shipmentEdit)&&{shipmentEdit:supply.shipmentEdit,urgent:source.urgent===true}),
    ...(supply.kind === 'stock' && source.catalogMarket === 'WB' && { catalogMarket: 'WB' }),
    size: boundedText(source.size, 160),
    layout: layouts.has(source.layout) ? source.layout : 'unknown',
    layoutUrl: secureUrl(source.layoutUrl),
    plan: source.plan,
    printed: progress(source.printed),
    cut: progress(source.cut),
    sheetsInProduct,
    multiplicity,
    ...(source.layoutMultiplicityPending === true && { layoutMultiplicityPending: true }),
    ...(source.layoutCheckPending === true && { layoutCheckPending: true }),
    ...(source.layoutMultiplicityReason && { layoutMultiplicityReason: boundedText(source.layoutMultiplicityReason, 300) }),
    url: secureUrl(source.url),
    areaPerPiece: area(source.areaPerPiece) ?? (area(source.plannedArea) ? source.plannedArea / source.plan : null),
  };
  if (department === 'roll') {
    return { ...row, rolls: localRolls(source.rolls),
      cutEmployeeCode: typeof source.cutEmployeeCode === 'string' ? boundedText(source.cutEmployeeCode, 100) : null };
  }
  const fingerprint = typeof source.fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(source.fingerprint)
    ? source.fingerprint
    : createHash('sha256').update(JSON.stringify([supply.id, row.id, row.article, row.plan, machine, sheetsInProduct, multiplicity])).digest('hex');
  return { ...row, taken: progress(source.taken), fingerprint };
}

export function availableToCut(row, department) {
  const counted = row.printed != null && row.cut != null;
  if (department === 'box') return counted ? Math.max(0, row.printed - row.cut) : null;
  if (!row.rolls) return null;
  const available = row.rolls.reduce((sum, roll) => roll.legacyOnly
    ? sum : sum + Math.max(0, Math.min(roll.quantity, roll.printed) - roll.cut), 0);
  return available > 1e-8 || counted && row.printed <= row.cut ? available : null;
}

export function insertPrintingSupply({ dbFile, supply, rows, department }) {
  if (!departments.has(department) || !isOpenSupply(supply, department) ||
      !Array.isArray(rows) || rows.length !== supply.count) {
    throw new Error('Состав активной поставки Печати подтверждён не полностью.');
  }
  const db = printDatabase(dbFile, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT department FROM printing_supplies WHERE id = ?').get(supply.id);
      if (existing) {
        if (existing.department !== department) throw new Error(`Участок поставки ${supply.id} расходится с локальной базой Печати.`);
        if(Number.isSafeInteger(supply.shipmentEdit)&&supply.shipmentEdit>0){
          const changed=applyShipmentEdit(db,supply,rows,department);
          db.exec('COMMIT');
          return {inserted:false,positions:changed,withoutArea:[]};
        }
        db.exec('COMMIT');
        return { inserted: false, positions: 0, withoutArea: [] };
      }

      const positions = rows.map(row => normalizedRow(row, supply, department));
      if (new Set(positions.map(row => row.id)).size !== positions.length) {
        throw new Error(`Получены повторяющиеся ID строк поставки Печати ${supply.id}.`);
      }
      const name = boundedText(supply.name, 300);
      const market = boundedText(supply.market, 20).toUpperCase() || /^(ozon|wb)(?=$|\s)/i.exec(name)?.[1]?.toUpperCase() || '';
      if(supply.status !== 'open')throw Error('Для исправления нужна существующая поставка Печати.');
      db.prepare(`INSERT INTO printing_supplies(id, name, department, status, sort_order, market)
        VALUES (?, ?, ?, 'open', (SELECT COALESCE(MIN(sort_order), 0) - 1 FROM printing_supplies WHERE department = ?), ?)`)
        .run(supply.id, name, department, department, market);
      const insert = db.prepare(`INSERT INTO printing_positions(supply_id, row_id, sort_order, payload, plan, printed, cut, cut_available)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      positions.forEach((row, sortOrder) => insert.run(supply.id, row.id, sortOrder, JSON.stringify(row),
        row.plan, row.printed, row.cut, availableToCut(row, department)));
      db.exec('COMMIT');
      return { inserted: true, positions: positions.length, withoutArea: positions.filter(row => row.areaPerPiece == null).map(row => row.article) };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

// Only the signed office feed carries an explicit version for an amended shipment.
function applyShipmentEdit(db,supply,rows,department){
  const current=db.prepare("select * from printing_supplies where id=? and kind='supply' and retired=0").get(supply.id);
  if(!current||!['WB','OZON'].includes(supply.market)||!boundedText(supply.name,300))throw Error('Не подтверждена поставка.');
  const saved=db.prepare('select * from printing_positions where supply_id=?').all(supply.id);
  const byId=new Map(saved.map(r=>[r.row_id,r]));
  const incoming=new Set(rows.map(r=>r.id));
  if(incoming.size!==rows.length||saved.some(r=>!r.stock_archived&&!incoming.has(r.row_id)))throw Error('Изменился состав поставки.');
  let sort=saved.reduce((n,r)=>Math.max(n,r.sort_order),0),changed=0;
  for(const item of rows){
    const row=normalizedRow(item,supply,department), prior=byId.get(row.id);
    if(!prior){
      if(!Number.isSafeInteger(item.addedAt)||item.addedAt>supply.shipmentEdit||item.addedAt<1||row.printed||row.cut||row.taken||row.rolls?.length)
        throw Error('Не подтверждена новая позиция.');
      db.prepare('insert into printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available) values(?,?,?,?,?,?,?,?)')
        .run(supply.id,row.id,++sort,JSON.stringify(row),row.plan,row.printed,row.cut,availableToCut(row,department));
      changed++;continue;
    }
    const before=JSON.parse(prior.payload);
    if(prior.stock_archived||before.article!==row.article||(before.rawUid||"")!==row.rawUid||before.plan!==prior.plan||before.shipmentEdit>supply.shipmentEdit)
      throw Error('Не совпадает версия строки Печати.');
    if(before.shipmentEdit===supply.shipmentEdit)continue;
    if(row.plan<prior.plan&&(before.taken||before.rolls?.length||Math.max(prior.printed,prior.cut,before.printed,before.cut)>row.plan))
      throw Error('В Печати уже есть работа.');
    const next={...before,plan:row.plan,urgent:row.urgent,shipmentEdit:supply.shipmentEdit};
    if(supply.identityRevision&&(!before.shipmentEdit||before.shipmentEdit<supply.identityRevision)){
      if(!row.catalogStore||before.machine!==row.machine||before.extension!==row.extension)throw Error('Маршрут поставки изменился.');
      Object.assign(next,{catalogStore:row.catalogStore,name:row.name,photo:row.photo});
    }
    if(department==='box'&&prior.plan!==row.plan)next.fingerprint=createHash('sha256').update(JSON.stringify([before.fingerprint,row.plan,supply.shipmentEdit])).digest('hex');
    db.prepare('update printing_positions set payload=?,plan=?,revision=revision+1 where supply_id=? and row_id=?').run(JSON.stringify(next),next.plan,supply.id,row.id);
    changed++;
  }
  db.prepare("update printing_supplies set name=?,market=?,status=case when exists(select 1 from printing_positions p where p.supply_id=printing_supplies.id and p.stock_archived=0 and (p.printed<p.plan or p.cut<p.plan)) then 'open' else status end where id=?").run(supply.name,supply.market,supply.id);
  return changed;
}
