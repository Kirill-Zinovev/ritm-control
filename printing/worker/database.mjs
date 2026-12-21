import { createHash, randomUUID } from 'node:crypto';
import { boxQueueStage, boxQueueWorkMatches, boxStockScope, boxWorkRemaining, matchesArticle, normalize, rollCanDelete, rollGroupKey, stockRowIsUrgent } from '../src/printing-workflow.mjs';
import { BOX_GATEWAY_BATCH, prepareCloudWrite } from '../src/workspace-write.mjs';
import { boxTotals, correctionPlan, groupScope, progressFacts, recordBox, rollPlan, summarize, workError, workPatch } from './workflow.mjs';
import { decorateRows } from './catalog.mjs';
import { withRegisteredLayout } from './layout-registry.mjs';
import { stockPositionFinished } from '../src/shipment-progress.mjs';

const selectEmployees='SELECT id,name FROM printing_employees ORDER BY sort_order';
const idsSql='SELECT value FROM json_each(?)';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const one = value => value.results[0];
const response = (value,status=200) => ({value,status});
const reject = message => response({rejected:true,message},409);
const knownSupply = group => group && ['open','completed'].includes(group.status);
const storedUrgency = `CASE WHEN s.kind IN ('stock','supply') THEN
  CASE json_type(p.payload,'$.urgent') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END
  END AS stockUrgency`;
const unpackUrgency = value => value == null ? undefined : value === 1;

const recoveryBindings = boxRecovery => boxRecovery ? [boxRecovery] : [];
const recoveredBoxPosition = `s.department='box' AND s.kind='supply'
  AND s.status IN ('open','completed') AND p.stock_archived=0
  AND EXISTS (SELECT 1 FROM json_each(?) restored
    WHERE json_extract(restored.value,'$.supplyId')=s.id
      AND json_extract(restored.value,'$.rowId')=p.row_id
      AND json_extract(restored.value,'$.article')=trim(json_extract(p.payload,'$.article')) COLLATE BINARY)`;

const supplyVisibility = boxRecovery => boxRecovery
  ? `(s.retired=0 OR EXISTS (SELECT 1 FROM printing_positions p WHERE p.supply_id=s.id AND ${recoveredBoxPosition}))`
  : 's.retired=0';
const positionVisibility = boxRecovery => boxRecovery ? `(s.retired=0 OR (${recoveredBoxPosition}))` : 's.retired=0';

function selectSupply(db, id, boxRecovery) {
  return db.prepare(`SELECT s.id,s.name,s.department,s.status,s.market,s.kind,s.stock_destination,s.stock_created_at,s.retired
    FROM printing_supplies s WHERE s.id=? AND ${supplyVisibility(boxRecovery)}`).bind(id,...recoveryBindings(boxRecovery));
}

function positionSelection(boxRecovery) {
  const fields='SELECT p.row_id,p.payload,p.revision,p.stock_archived FROM printing_positions p';
  return boxRecovery
    ? `${fields} JOIN printing_supplies s ON s.id=p.supply_id WHERE p.supply_id=? AND ${positionVisibility(boxRecovery)}`
    : `${fields} WHERE p.supply_id=?`;
}

export async function searchPrintingPositions(db, department, excludedId, input, {boxStage,boxOperation,layoutRegistry,boxRecovery:configuredRecovery}) {
  const query = normalize(input);
  if (query.length > 160) return response({message:'Введите артикул или часть названия.'},400);
  if (!query) return response({hits:[],total:0});
  const boxRecovery = department==='box' ? configuredRecovery : undefined;
  const layoutFields = layoutRegistry ? `
      json_extract(p.payload,'$.layout') AS layout, json_extract(p.payload,'$.layoutUrl') AS layoutUrl,` : '';
  const workFields = boxOperation ? `
      json_type(p.payload,'$.fingerprint')='text' AS fingerprint,
      json_extract(p.payload,'$.sheetsInProduct') AS sheetsInProduct,
      json_extract(p.payload,'$.multiplicity') AS multiplicity,` : '';
  const {results} = await db.prepare(`
    SELECT p.supply_id AS supplyId,s.name AS supplyName,s.market,p.row_id AS rowId,
      s.kind,s.stock_destination,s.stock_created_at,p.stock_archived,
      json_extract(p.payload,'$.article') AS article,json_extract(p.payload,'$.name') AS name,
      ${storedUrgency},
      json_type(p.payload,'$.catalogMissing')='true' AS catalogMissing,
      json_extract(p.payload,'$.extension') AS extension,json_extract(p.payload,'$.catalogStore') AS catalogStore,
      json_extract(p.payload,'$.catalogMarket') AS catalogMarket,${layoutFields}${workFields}
      p.plan,p.printed,p.cut,p.cut_available AS cutAvailable,
      CASE WHEN s.department='box' THEN json_extract(p.payload,'$.taken') END AS taken,
      CASE WHEN s.department='box' THEN json_extract(p.payload,'$.machine') END AS machine
    FROM printing_supplies s JOIN printing_positions p ON p.supply_id=s.id
    WHERE s.department=? AND ${positionVisibility(boxRecovery)} AND s.id<>coalesce(?,'')
      AND p.stock_archived=0
      AND s.kind=coalesce((SELECT kind FROM printing_supplies WHERE id=? AND department=s.department AND retired=0),'supply')
    ORDER BY s.sort_order,p.sort_order`).bind(department,...recoveryBindings(boxRecovery),excludedId,excludedId).all();
  const exact = [], similar = [];
  for (const row of results) {
    if (boxStage) {
      const scope = boxStockScope({kind:row.kind,id:row.supplyId});
      if (boxOperation ? !boxQueueWorkMatches(row,[],boxOperation,true,scope) : boxQueueStage(row,[],scope) !== boxStage) continue;
    }
    if (normalize(row.article) === query) exact.push(row);
    else if (matchesArticle(row,query)) similar.push(row);
  }
  const hits = [...exact,...similar.slice(0, Math.max(0,50-exact.length))];
  const missingByMarket = new Map();
  for (const hit of hits) {
    if (!hit.market || hit.extension) continue;
    const market=hit.kind==='stock' && hit.catalogMarket==='WB' ? 'WB' : hit.market;
    if (!missingByMarket.has(market)) missingByMarket.set(market,[]);
    missingByMarket.get(market).push(hit);
  }
  const extensions = new Map();
  await Promise.all([...missingByMarket].map(async ([market, items]) => {
    const decorated = await decorateRows(db,{market},items);
    items.forEach((hit,index) => extensions.set(hit,decorated[index].extension));
  }));
  return response({
    hits:hits.map(hit => {
      const {market,catalogStore,catalogMarket,extension,catalogMissing,kind,stock_destination,stock_created_at,stock_archived,
        stockUrgency,taken,machine,layout,layoutUrl,fingerprint,sheetsInProduct,multiplicity,...position} = hit;
      const result = {...position,...groupScope({kind,stock_destination,stock_created_at}),...(stock_archived ? {stockArchived:true} : {}),
        ...((kind==='stock'||stockUrgency===1) && {urgent:stockRowIsUrgent({urgent:unpackUrgency(stockUrgency)},stock_destination)}),
        ...(catalogMissing === 1 ? {catalogMissing:true} : {}),
        ...(department==='box' ? {taken,machine,cutAvailable:boxWorkRemaining(hit,[],'cut')} : {}),
        extension:extension || extensions.get(hit) || ''};
      return layoutRegistry
        ? withRegisteredLayout({...result,layout:layout ?? undefined,layoutUrl:layoutUrl || undefined},market,layoutRegistry) : result;
    }),
    total:exact.length+similar.length,
  });
}

export async function printingFeed(db, department, {id, journal=false, preview=false, layoutRegistry, boxRecovery:configuredRecovery}={}) {
  if (journal) {
    const {results}=await db.prepare(`
      SELECT r.id,r.recorded_at,r.facts,s.name AS supplyName FROM printing_receipts r
      JOIN printing_supplies s ON s.id=r.supply_id
      WHERE s.department=? ORDER BY r.recorded_at DESC,r.rowid DESC`).bind(department).all();
    return response({work:results.flatMap(row=>JSON.parse(row.facts).map((fact,i)=>({
      id:row.id+':'+i,at:row.recorded_at,supplyName:row.supplyName,...fact,
    })))});
  }
  const boxRecovery = department==='box' ? configuredRecovery : undefined;
  if (!id) {
    const [supplies, facts, meta, version] = await db.batch([
      db.prepare(`SELECT s.id,s.name,s.department,s.status,s.kind,s.stock_destination,s.stock_created_at FROM printing_supplies s
        WHERE s.department=? AND ${supplyVisibility(boxRecovery)} ORDER BY s.sort_order`).bind(department,...recoveryBindings(boxRecovery)),
      db.prepare(`SELECT p.supply_id,p.plan,p.printed,p.cut,p.cut_available AS cutAvailable,
        p.stock_archived AS stockArchived,
        ${storedUrgency},
        CASE WHEN s.kind='stock' AND s.department='box' THEN json_extract(p.payload,'$.taken') END AS taken,
        CASE WHEN s.kind='stock' AND s.department='box' THEN json_extract(p.payload,'$.machine') END AS machine,
        CASE WHEN s.kind='stock' AND s.department='box' THEN json_extract(p.payload,'$.fingerprint') END AS fingerprint
        FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id WHERE s.department=? AND ${positionVisibility(boxRecovery)}`)
        .bind(department,...recoveryBindings(boxRecovery)),
      db.prepare('SELECT captured_at,ready FROM printing_import WHERE singleton=1'),
      db.prepare('SELECT count(*) AS revision FROM printing_receipts'),
    ]);
    if (!one(meta)?.ready) return response({message:'Поставки ещё переносятся в облако.'},503);
    const bySupply=new Map(supplies.results.map(supply=>[supply.id,[]]));
    for (const item of facts.results) bySupply.get(item.supply_id).push(item);
    const visibleSupplies=supplies.results.flatMap(supply=>{
      const positions=bySupply.get(supply.id);
      if (supply.kind!=='stock') {
        const active=positions.filter(position=>!position.stockArchived);
        return positions.length && !active.length ? [] : [summarize(supply,active)];
      }
      const active=positions.filter(position=>!position.stockArchived)
        .map(position=>({...position,urgent:unpackUrgency(position.stockUrgency)}));
      if (department==='roll' && !active.length && supply.status==='completed') {
        const finished=positions.filter(stockPositionFinished);
        return finished.length ? [{...summarize(supply,finished),stockClosed:true}] : [];
      }
      if (!active.length && (supply.stock_destination==='urgent' || positions.length || supply.status==='completed')) return [];
      return [summarize(supply,active)];
    });
    return response({
      supplies:visibleSupplies,
      at:one(meta).captured_at,revision:one(version).revision,
      cloud:true,stale:false,working:true,readOnly:false,supportsSupplyPreview:false,
    });
  }
  const statements=[
    selectSupply(db,id,boxRecovery),
    db.prepare(positionSelection(boxRecovery)+' ORDER BY p.sort_order').bind(id,...recoveryBindings(boxRecovery)),
  ];
  if (department==='box') statements.push(db.prepare(selectEmployees));
  const [selection, positions, employees] = await db.batch(statements);
  const group=one(selection);
  if (group?.department!==department) return response({message:'Поставка отсутствует на этом участке.'},404);
  const rows=positions.results.map(value=>{
    const row=JSON.parse(value.payload);
    return {...row,workRevision:value.revision,...(value.stock_archived ? {stockArchived:true} : {}),
      ...(group.kind==='stock' && {urgent:stockRowIsUrgent(row,group.stock_destination)})};
  });
  const activeRows=rows.filter(row=>!row.stockArchived);
  const complete=summarize(group,activeRows.map(row=>progressFacts(row,department))).status!=='open';
  const closedRollStock=department==='roll' && group.kind==='stock' && group.status==='completed' && !activeRows.length;
  const visibleRows=group.kind!=='stock' ? activeRows : closedRollStock ? rows.filter(stockPositionFinished) : rows;
  const decorated=await decorateRows(db,group,visibleRows);
  return response({
    id,...groupScope(group),rows:layoutRegistry ? decorated.map(row=>withRegisteredLayout(row,group.market,layoutRegistry)) : decorated,
    employees:employees?.results??[],
    delivery:{market:group.market},detailsAvailable:true,cloud:true,partial:preview,
    correctionReady:!preview && knownSupply(group) && activeRows.length>0,
    writeReady:!preview && !complete && activeRows.some(row=>department==='roll' ? Array.isArray(row.rolls) : !!row.fingerprint),
  });
}

async function currentState(db, request, receiptIds, boxRecovery) {
  const {supplyId,items,department}=request;
  const positions=positionSelection(boxRecovery);
  const queries=[
    selectSupply(db,supplyId,boxRecovery),
    request.command==='delete-roll' ? db.prepare(positions).bind(supplyId,...recoveryBindings(boxRecovery)) :
      db.prepare(positions+' AND p.row_id IN ('+idsSql+')')
        .bind(supplyId,...recoveryBindings(boxRecovery),JSON.stringify(items.map(item=>item.rowId))),
    db.prepare('SELECT id,fingerprint,outcome FROM printing_receipts WHERE id IN ('+idsSql+')')
      .bind(JSON.stringify(receiptIds)),
  ];
  if (department==='box' && request.command!=='correct') queries.push(db.prepare(selectEmployees));
  const [groups, rows, receipts, employees]=await db.batch(queries);
  return {
    group:one(groups),
    positions:new Map(rows.results.map(row=>[row.row_id,{
      row:JSON.parse(row.payload),revision:row.revision,archived:!!row.stock_archived,
    }])),
    receipts:new Map(receipts.results.map(receipt=>[receipt.id,receipt])),
    people:new Map((employees?.results??[]).map(employee=>[employee.id,employee.name])),
  };
}

// D1 batches are transactions. The receipt is inserted only if every row is
// still at its read revision. Its token enables exactly this batch's updates.
async function commit(db, group, plans, {at=new Date().toISOString(), boxRecovery}={}) {
  const token=randomUUID();
  const sql=[];
  for (const plan of plans) {
    const changes=JSON.stringify(plan.changes.map(({row,revision})=>({
      id:row.id,revision,payload:JSON.stringify(row),...progressFacts(row,group.department),
    })));
    // Nothing may change the physical roll's composition between matching the
    // whole supply and writing its deletion receipt, including a new row.
    const snapshot=plan.supplyPositions ? JSON.stringify(plan.supplyPositions) : null;
    const membershipGuard=snapshot ? `
      AND EXISTS (SELECT 1 FROM printing_supplies WHERE id=? AND kind=? AND stock_destination IS ?)
      AND (SELECT count(*) FROM printing_positions WHERE supply_id=?)=json_array_length(?)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) p WHERE NOT EXISTS (
          SELECT 1 FROM printing_positions
          WHERE supply_id=? AND row_id=json_extract(p.value,'$.id')
            AND revision=json_extract(p.value,'$.revision')
            AND stock_archived=json_extract(p.value,'$.archived')
        )
      )` : '';
    const membershipBindings=snapshot
      ? [group.id,group.kind,group.stock_destination,group.id,snapshot,snapshot,group.id] : [];
    sql.push(db.prepare(`
      INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
      SELECT ?,?,?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM printing_supplies s WHERE s.id=? AND s.status=? AND s.department=?
        AND ${supplyVisibility(boxRecovery)}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) c WHERE NOT EXISTS (
            SELECT 1 FROM printing_positions p WHERE p.supply_id=s.id AND p.row_id=json_extract(c.value,'$.id')
              AND p.revision=json_extract(c.value,'$.revision') AND p.stock_archived=0 AND ${positionVisibility(boxRecovery)}
          )
        ))
        ${membershipGuard}
      ON CONFLICT(id) DO NOTHING`).bind(plan.id,group.id,plan.signature,at,
      JSON.stringify(plan.payload),JSON.stringify(plan.result),JSON.stringify(plan.facts),token,
      group.id,group.status,group.department,...recoveryBindings(boxRecovery),changes,...recoveryBindings(boxRecovery),...membershipBindings));
    sql.push(db.prepare(`
      UPDATE printing_positions AS p SET
        payload=json_extract(c.value,'$.payload'), plan=json_extract(c.value,'$.plan'),
        printed=json_extract(c.value,'$.printed'), cut=json_extract(c.value,'$.cut'),
        cut_available=json_extract(c.value,'$.cutAvailable'), revision=p.revision+1
      FROM json_each(?) c
      WHERE p.supply_id=? AND p.row_id=json_extract(c.value,'$.id')
        AND EXISTS (SELECT 1 FROM printing_receipts WHERE id=? AND commit_token=?)`)
      .bind(changes,group.id,plan.id,token));
  }
  const applied=await db.batch(sql);
  return new Set(plans.filter((_,i)=>applied[i*2].meta.changes===1).map(plan=>plan.id));
}

function priorResult(prior, signature) {
  if (prior.fingerprint!==signature) throw workError('Этот ID уже относится к другой записи.');
  return JSON.parse(prior.outcome);
}

function workGroup(group,request) {
  return group?.department===request.department &&
    (group.status==='open' || group.kind==='stock' && group.status==='completed');
}

async function writeBox(db, request, boxRecovery) {
  const ids=request.items.map(item=>item.requestId);
  if (ids.length>BOX_GATEWAY_BATCH || new Set(ids).size!==ids.length) {
    return reject('Проверьте идентификаторы выбранных записей.');
  }
  for (let attempt=0; attempt<3; attempt++) {
    const {group,positions,receipts,people}=await currentState(db,request,ids,boxRecovery);
    if (!workGroup(group,request)) return reject('Проверьте участок и открытую поставку.');
    const plans=[];
    const results=request.items.map(item=>{
      const position=positions.get(item.rowId);
      const id=item.requestId;
      const payload=[group.id,item], signature=digest(payload);
      try {
        if (group.retired && !position) throw workError('Артикул отсутствует в этой поставке.');
        const prior=receipts.get(id);
        if (prior) {
          const result=priorResult(prior,signature);
          return {...result,repeated:true,totals:position ? boxTotals(position.row) : result.totals,
            workRevision:position?.revision ?? result.workRevision};
        }
        if (group.status!=='open' || position?.archived) throw workError('Задание запасов уже в архиве.');
        if (attempt===2) throw workError('Остаток изменился. Обновите поставку.');
        const plan=recordBox(position,item,people.get(item.employeeId),boxStockScope(group));
        plans.push({...plan,payload,signature,id});
        return plan.result;
      } catch (error) {
        if (!error.workRejected) throw error;
        return {ok:false,notSaved:true,rowId:item.rowId,article:position?.row.article,error:error.message};
      }
    });
    if (!plans.length) return response({results});
    const applied=await commit(db,group,plans,{boxRecovery});
    if (applied.size===plans.length) return response({results});
  }
  return reject('Остаток изменился. Обновите поставку.');
}

function confirmedRoll(patches) {
  return response({message:'Запись сохранена в журнале РИТМ.',confirmed:patches.length,patches});
}

async function writeRoll(db, request) {
  const {requestId,command,operation,items}=request;
  try {
    for (let attempt=0; attempt<3; attempt++) {
      const {group,positions,receipts}=await currentState(db,request,[requestId]);
      if (!workGroup(group,request)) return reject('Проверьте участок и открытую поставку.');
      const payload=[group.id,command,operation,items], signature=digest(payload);
      const prior=receipts.get(requestId);
      if (prior) {
        const result=priorResult(prior,signature);
        return confirmedRoll(result.rowIds.map(id=>{
          const {row,revision}=positions.get(id);
          return workPatch(row,revision);
        }));
      }
      if (group.status!=='open' || items.some(item=>positions.get(item.rowId)?.archived)) {
        return reject('Задание запасов уже в архиве.');
      }
      if (attempt===2) break;
      const at=new Date().toISOString();
      const plan=rollPlan(group,request,positions,at);
      const applied=await commit(db,group,[{...plan,id:requestId,payload,signature}],{at});
      if (applied.size) return confirmedRoll(plan.changes.map(({row,revision})=>workPatch(row,revision+1)));
    }
    return reject('Остаток изменился. Обновите поставку.');
  } catch (error) {
    if (!error.workRejected) throw error;
    return reject(error.message);
  }
}

async function writeCorrection(db, request, boxRecovery) {
  const {requestId,items,supplyId,department}=request;
  const [item]=items;
  const payload=[supplyId,'correct',items], signature=digest(payload);
  const confirmed=(row,revision)=>response({
    message:'Исправление сохранено в журнале РИТМ.',
    patches:[workPatch(row,revision)],
  });
  try {
    for (let attempt=0;attempt<3;attempt++) {
      const {group,positions,receipts}=await currentState(db,request,[requestId],boxRecovery);
      if (group?.department!==department || !knownSupply(group)) return reject('Проверьте участок и статус поставки.');
      const position=positions.get(item.rowId);
      if (!position) return reject('Артикул отсутствует в этой поставке.');
      const prior=receipts.get(requestId);
      if (prior) {
        priorResult(prior,signature);
        return confirmed(position.row,position.revision);
      }
      if (position.archived) return reject('Задание запасов уже в архиве.');
      const plan=correctionPlan(position,request);
      const applied=await commit(db,group,[{...plan,id:requestId,payload,signature}],{boxRecovery});
      if (applied.size) return confirmed(plan.changes[0].row,position.revision+1);
    }
    return reject('Артикул изменился. Обновите поставку и проверьте количество.');
  } catch (error) {
    if (!error.workRejected) throw error;
    return reject(error.message);
  }
}

const rollMemberKey = ({rowId,rollId}) => JSON.stringify([rowId,rollId]);
const changedRoll = 'Состав рулона изменился. Обновите поставку и проверьте его снова.';

function rollDeletionPlan(group, positions, items, selectedArticles) {
  const [first]=items;
  const warehouse=group.kind==='stock' && group.stock_destination==='warehouse';
  const anchor=positions.get(first.rowId);
  const key=anchor && !anchor.archived
    ? rollGroupKey(anchor.row.rolls?.find(roll=>roll.id===first.rollId),warehouse) : null;
  if (!key) throw workError(changedRoll);

  const selected=new Map(items.map(item=>[rollMemberKey(item),item]));
  const changes=[], facts=[];
  for (const [rowId,{row,revision,archived}] of positions) {
    if (archived || !Array.isArray(row.rolls)) continue;
    const groupRolls=row.rolls.filter(roll=>rollGroupKey(roll,warehouse)===key);
    if (!groupRolls.length) continue;
    if (row.id!==rowId) throw workError(changedRoll);
    if (selectedArticles && groupRolls.some(roll=>roll.cutterStart)) {
      throw workError('Рулон уже взят в порезку. Состав изменить нельзя.');
    }
    const ids=new Set();
    for (const roll of groupRolls) {
      const item=selected.get(rollMemberKey({rowId,rollId:roll.id}));
      if (!item && selectedArticles) continue;
      if (!item || item.revision!==revision || ids.has(roll.id)) throw workError(changedRoll);
      if (!rollCanDelete(roll)) throw workError(selectedArticles
        ? 'Убрать можно позиции без отметок печати и порезки.'
        : 'Удаление доступно для рулонов без отметок печати и порезки.');
      ids.add(roll.id);
      facts.push({
        operation:selectedArticles ? 'roll-remove-article' : 'roll-delete',correction:true,article:row.article,employee:'',
        rollId:roll.id,rollName:roll.name,unit:'pieces',quantity:roll.quantity,
        before:roll.quantity,after:0,area:null,
      });
    }
    if (!ids.size) continue;
    if (row.rolls.some(roll=>ids.has(roll.id) && rollGroupKey(roll,warehouse)!==key)) throw workError(changedRoll);
    changes.push({row:{...row,rolls:row.rolls.filter(roll=>!ids.has(roll.id))},revision});
  }
  if (facts.length!==items.length) throw workError(changedRoll);
  return {
    changes,facts,result:{rowIds:changes.map(({row})=>row.id)},
    supplyPositions:[...positions].map(([id,{revision,archived}])=>({id,revision,archived:Number(archived)})),
  };
}

async function writeRollDeletion(db, request) {
  const {requestId,items,supplyId,selection}=request;
  const selectedArticles=selection==='articles';
  const payload=[supplyId,'delete-roll',items];
  if (selectedArticles) payload.push(selection);
  const signature=digest(payload);
  const confirmed=patches=>response({
    message:selectedArticles
      ? 'Выбранные позиции убраны из рулона. Количество снова доступно для распределения.'
      : 'Рулон удалён. Количество снова доступно для распределения.',
    patches,
  });
  try {
    for (let attempt=0;attempt<3;attempt++) {
      const {group,positions,receipts}=await currentState(db,request,[requestId]);
      const prior=receipts.get(requestId);
      if (prior) {
        const {rowIds}=priorResult(prior,signature);
        return confirmed(rowIds.flatMap(id=>{
          const current=positions.get(id);
          return current ? [workPatch(current.row,current.revision)] : [];
        }));
      }
      if (group?.department!=='roll' || group.status!=='open') return reject('Откройте активную поставку Рулонной печати.');
      const plan=rollDeletionPlan(group,positions,items,selectedArticles);
      const applied=await commit(db,group,[{...plan,id:requestId,payload,signature}]);
      if (applied.size) return confirmed(plan.changes.map(({row,revision})=>workPatch(row,revision+1)));
    }
    return reject(changedRoll);
  } catch (error) {
    if (!error.workRejected) throw error;
    return reject(error.message);
  }
}

export async function printingWrite(db, input, configuredRecovery) {
  const request=prepareCloudWrite(input);
  if (!request) return reject('Проверьте параметры записи.');
  if (request.department==='roll' && (request.operation==='cut' ||
      request.items.some(item=>item.reset==='cut' || item.cut!==undefined))) {
    return response({rejected:true,message:'Записать порезку рулонов можно в рабочем месте резчика.'},403);
  }
  const boxRecovery = request.department==='box' ? configuredRecovery : undefined;
  if (request.command==='correct') return writeCorrection(db,request,boxRecovery);
  if (request.command==='delete-roll') return writeRollDeletion(db,request);
  return request.department==='box' ? writeBox(db,request,boxRecovery) : writeRoll(db,request);
}
