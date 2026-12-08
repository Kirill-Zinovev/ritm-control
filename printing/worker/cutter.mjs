import { createHash, randomUUID } from 'node:crypto';
import { MAX_ROLLS, rollGroupKey } from '../src/printing-workflow.mjs';
import { validSupplyId } from '../src/workspace-write.mjs';
import { decorateRows } from './catalog.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';
import { finishRollCut, groupScope, progressFacts } from './workflow.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const count = value => Number.isSafeInteger(value) && value >= 0;
const compareText = (left, right) => left.localeCompare(right, 'ru', {numeric:true});
const reject = (message, status=409) => json({rejected:true,message},status);

function supplyOf(id) {
  if (typeof id!=='string') return null;
  const [supply,key,...extra]=id.split('/');
  return !extra.length && validSupplyId(supply) && hex.test(key??'') ? supply : null;
}

async function loadSupplies(db, ids) {
  const projection=ids ? 'p.payload' : `json_object('id',p.row_id,'article',json_extract(p.payload,'$.article'),
    'name',json_extract(p.payload,'$.name'),'catalogStore',json_extract(p.payload,'$.catalogStore'),
    'rolls',json_extract(p.payload,'$.rolls')) AS payload`;
  const positionFilter=ids ? '' : `AND json_array_length(p.payload,'$.rolls')>0
    AND (s.kind<>'stock' OR p.stock_archived=0)`;
  const supplyFilter=ids ? 'AND s.id IN (SELECT value FROM json_each(?))' : 'AND s.retired=0';
  const selection=db.prepare(`
    SELECT s.id,s.name,s.status,s.market,s.kind,s.stock_destination,s.stock_created_at,s.retired,
      p.row_id AS rowId,p.revision,p.stock_archived,${projection}
    FROM printing_supplies s LEFT JOIN printing_positions p ON p.supply_id=s.id ${positionFilter}
    WHERE s.department='roll' ${supplyFilter}
    ORDER BY s.sort_order,p.sort_order`);
  const {results}=await (ids ? selection.bind(JSON.stringify(ids)) : selection).all();
  const supplies=new Map();
  for (const value of results) {
    if (!supplies.has(value.id)) supplies.set(value.id,{
      id:value.id,name:value.name,status:value.status,market:value.market,kind:value.kind,retired:!!value.retired,
      stock_destination:value.stock_destination,stock_created_at:value.stock_created_at,rows:[],revision:0,
    });
    const supply=supplies.get(value.id);
    if (value.rowId!=null) {
      supply.rows.push({row:JSON.parse(value.payload),revision:value.revision,archived:!!value.stock_archived});
      supply.revision+=value.revision;
    }
  }
  return supplies;
}

function supplyRolls(supply) {
  const rolls=new Map();
  const warehouseStock=supply.kind==='stock' && supply.stock_destination==='warehouse';
  for (const position of supply.rows) {
    const {row,archived}=position;
    for (const roll of row.rolls??[]) {
      if (archived && (!count(roll.cut) || roll.cut<roll.quantity)) continue;
      const key=rollGroupKey(roll,warehouseStock,archived);
      if (!key) continue;
      if (!rolls.has(key)) rolls.set(key,{name:String(roll.name).trim(),number:Math.max(1,Number(roll.number)||1),positions:[]});
      const group=rolls.get(key);
      // The same imported legacy entry can be mapped into more than one order row.
      if (roll.legacyOnly && group.positions.some(item=>item.roll.id===roll.id)) continue;
      group.positions.push({position,roll});
    }
  }
  return [...rolls].flatMap(([key,group])=>{
    if (group.positions.some(({roll})=>!count(roll.quantity) || roll.quantity===0)) return [];
    const completed=group.positions.every(({roll})=>count(roll.cut) && roll.cut>=roll.quantity);
    const ready=!supply.retired && supply.status==='open' && group.positions.every(({position,roll})=>
      !position.archived &&
      count(roll.printed) && roll.printed>=roll.quantity && count(roll.cut) &&
      (!roll.legacyOnly || roll.cut>=roll.quantity));
    if (!completed && !ready) return [];
    const items=group.positions.map(({position:{row},roll})=>{
      const cut=Math.min(roll.quantity,roll.cut);
      return {article:row.article,name:row.name,quantity:roll.quantity,cut,remaining:roll.quantity-cut};
    });
    const quantity=items.reduce((sum,item)=>sum+item.quantity,0);
    const cut=items.reduce((sum,item)=>sum+item.cut,0);
    const parts=group.positions.map(({position:{row},roll})=>
      [row.id,roll.id,roll.quantity,roll.printed,roll.cut]).sort((left,right)=>
      compareText(left[0],right[0]) || compareText(left[1],right[1]));
    const revision=digest([supply.id,key,parts]);
    const outstanding=group.positions.filter(({roll})=>roll.cut<roll.quantity);
    // A start applies to the exact printed composition the cutter took.
    const start=outstanding[0]?.roll.cutterStart;
    const inProgress=!completed && !!start?.at && outstanding.every(({roll})=>
      roll.cutterStart?.revision===revision && roll.cutterStart.at===start.at && roll.cutterStart.id===start.id);
    const stage=completed ? 'completed' : inProgress ? 'inProgress' : 'ready';
    const summary={
      id:supply.id+'/'+digest(key),revision:inProgress ? digest([revision,start.id??start.at]) : revision,
      name:group.name,number:group.number,supplyId:supply.id,supplyName:supply.name,...groupScope(supply),
      quantity,cut,remaining:quantity-cut,items,startedAt:inProgress ? start.at : null,completedAt:null,
    };
    return [{summary,stage,revision,positions:group.positions}];
  });
}

async function historicCutTimes(db, completed) {
  const missing=completed.flatMap(group=>group.positions.filter(({roll})=>!roll.cutAt)
    .map(({roll})=>[group.summary.supplyId,roll.id]));
  if (!missing.length) return new Map();
  const supplyIds=[...new Set(missing.map(([id])=>id))];
  const rollIds=[...new Set(missing.map(([,id])=>id))];
  const {results}=await db.prepare(`
    SELECT r.supply_id AS supplyId,json_extract(f.value,'$.rollId') AS rollId,max(r.recorded_at) AS at
    FROM printing_receipts r JOIN printing_supplies s ON s.id=r.supply_id, json_each(r.facts) f
    WHERE s.department='roll' AND json_extract(f.value,'$.operation')='cut'
      AND coalesce(json_extract(f.value,'$.correction'),0)=0 AND json_extract(f.value,'$.pieces')>0
      AND r.supply_id IN (SELECT value FROM json_each(?))
      AND json_extract(f.value,'$.rollId') IN (SELECT value FROM json_each(?))
    GROUP BY r.supply_id,rollId`).bind(JSON.stringify(supplyIds),JSON.stringify(rollIds)).all();
  return new Map(results.map(value=>[JSON.stringify([value.supplyId,value.rollId]),value.at]));
}

function isoTime(value) {
  const ms=typeof value==='string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const finishedPrinting = roll => !roll.legacyOnly && count(roll.printed) && roll.printed>=roll.quantity;
const printTimeKey = (supplyId,rowId,rollId) => JSON.stringify([supplyId,rowId,rollId]);

async function historicPrintTimes(db, groups) {
  const pending=new Map();
  for (const {summary,positions} of groups) for (const {position:{row},roll} of positions) {
    if (!finishedPrinting(roll) || isoTime(roll.printedAt)) continue;
    if (!pending.has(summary.supplyId)) pending.set(summary.supplyId,new Map());
    const rows=pending.get(summary.supplyId);
    if (!rows.has(row.id)) rows.set(row.id,new Map());
    rows.get(row.id).set(roll.id,roll);
  }
  const confirmed=new Map(), corrections=new Map();
  if (!pending.size) return {confirmed,corrections};
  const {results}=await db.prepare(`
    SELECT supply_id AS supplyId, recorded_at AS at, payload, facts, commit_token AS token
    FROM printing_receipts
    WHERE supply_id IN (SELECT value FROM json_each(?)) AND json_extract(payload,'$[0]')=supply_id
      AND (json_extract(payload,'$[1]')='correct' OR (
        json_extract(payload,'$[1]') IN ('work','work-many') AND json_extract(payload,'$[2]')='print'))
    ORDER BY rowid DESC`).bind(JSON.stringify([...pending.keys()])).all();
  for (const receipt of results) {
    const [,command,third,workItems]=JSON.parse(receipt.payload);
    const rows=pending.get(receipt.supplyId);
    const savedFacts=JSON.parse(receipt.facts);
    const facts=Array.isArray(savedFacts) ? savedFacts : [];
    const at=isoTime(receipt.at);
    if (command==='correct') {
      const [item]=Array.isArray(third) ? third : [];
      const rolls=rows.get(item?.rowId);
      if (item?.reset==='print') rows.delete(item.rowId);
      else if (rolls?.has(item?.rollId) && facts.some(fact=>fact?.rollId===item.rollId &&
        (fact.operation==='print' || fact.operation==='roll-edit' && fact.before!==fact.after))) {
        const roll=rolls.get(item.rollId);
        const matchesCurrent=facts.some(fact=>fact?.rollId===roll.id && fact.correction===true && (
          fact.operation==='print' && fact.after===roll.printed ||
          fact.operation==='roll-edit' && fact.before!==fact.after && fact.after===roll.quantity));
        if (receipt.token!=='sqlite-import' && at && matchesCurrent) {
          corrections.set(printTimeKey(receipt.supplyId,item.rowId,roll.id),at);
        }
        rolls.delete(item.rollId);
      }
      continue;
    }
    if (!Array.isArray(workItems)) continue;
    for (const item of workItems) {
      const rolls=rows.get(item?.rowId);
      const roll=rolls?.get(item?.rollId);
      if (!roll) continue;
      // The newest print record must match the current part and complete its exact quantity.
      rolls.delete(roll.id);
      // Only a legacy part without the field can recover an exact print time.
      if (!Object.hasOwn(roll,'printedAt') && receipt.token!=='sqlite-import' && at && item.expectedQuantity===roll.quantity &&
        count(item.expectedActual) && item.expectedActual<roll.quantity && count(item.quantity) && item.quantity>0 &&
        item.expectedActual+item.quantity===roll.printed && facts.some(fact=>fact?.operation==='print' &&
          !fact.correction && fact.rollId===roll.id && fact.pieces===item.quantity)) {
        confirmed.set(printTimeKey(receipt.supplyId,item.rowId,roll.id),at);
      }
    }
  }
  return {confirmed,corrections};
}

function rollWithDate({summary,positions,stage}, cutTimes, {confirmed,corrections}) {
  const dates=positions.map(({position:{row},roll})=>{
    const key=printTimeKey(summary.supplyId,row.id,roll.id);
    const exact=finishedPrinting(roll) ? isoTime(roll.printedAt) ?? confirmed.get(key) : null;
    return {exact,recorded:exact ?? corrections.get(key)};
  });
  const cutDates=positions.map(({roll})=>isoTime(roll.cutAt) ??
    isoTime(cutTimes.get(JSON.stringify([summary.supplyId,roll.id])))).filter(Boolean);
  const lastCut=cutDates.sort().at(-1) ?? null;
  const group={...summary, completedAt:stage==='completed' ? lastCut : null, printedAt:null};
  if (dates.every(({exact})=>exact)) {
    const at=dates.map(({exact})=>exact).sort().at(-1);
    return {...group,printedAt:at,displayDate:at,displayDateSource:'print'};
  }
  const recorded=dates.map(part=>part.recorded).filter(Boolean);
  if (recorded.length) {
    return {...group,displayDate:recorded.sort().at(-1),displayDateSource:recorded.length===dates.length ? 'correction' : 'partial'};
  }
  const cutterDate=lastCut ?? isoTime(summary.startedAt);
  return cutterDate ? {...group,displayDate:cutterDate,displayDateSource:'cut'} : group;
}

async function supplyDates(db, summaries, supplies) {
  const undated=[...new Set(summaries.filter(roll=>!roll.displayDate).map(roll=>roll.supplyId))];
  const dates=new Map(undated.map(id=>[id,isoTime(supplies.get(id).stock_created_at)]));
  const missing=undated.filter(id=>!dates.get(id));
  if (missing.length) {
    const {results}=await db.prepare(`
      SELECT supply_id AS id, min(recorded_at) AS at FROM printing_receipts
      WHERE supply_id IN (SELECT value FROM json_each(?)) AND commit_token<>'sqlite-import'
        AND julianday(recorded_at) IS NOT NULL GROUP BY supply_id`).bind(JSON.stringify(missing)).all();
    for (const {id,at} of results) dates.set(id,isoTime(at));
  }
  const imported=undated.some(id=>!dates.get(id))
    ? isoTime((await db.prepare('SELECT captured_at FROM printing_import WHERE singleton=1').first())?.captured_at) : null;
  return {dates,imported};
}

async function decorateRollItems(db, supplies, rolls) {
  const byMarket=new Map();
  for (const {summary,positions} of rolls) {
    const {market,name:supplyName}=supplies.get(summary.supplyId);
    if (!market) continue;
    if (!byMarket.has(market)) byMarket.set(market,new Map());
    const byRow=byMarket.get(market);
    positions.forEach(({position:{row}},index)=>{
      if (!byRow.has(row)) byRow.set(row,{article:row.article,name:row.name,catalogStore:row.catalogStore,supplyName,items:[]});
      byRow.get(row).items.push(summary.items[index]);
    });
  }
  await Promise.all([...byMarket].map(async ([market,byRow])=>{
    const rows=[...byRow.values()];
    const decorated=await decorateRows(db,{market},rows);
    decorated.forEach(({name,items})=>{ for (const item of items) item.name=name; });
  }));
}

async function cutterFeed(db) {
  const data=await loadSupplies(db);
  const supplies=[], byStage={ready:[],inProgress:[],completed:[]};
  for (const supply of data.values()) {
    const rolls=supplyRolls(supply);
    let remaining=0;
    for (const roll of rolls) {
      byStage[roll.stage].push(roll);
      if (roll.stage!=='completed') remaining++;
    }
    if (supply.status==='open' || rolls.length) supplies.push({id:supply.id,name:supply.name,remaining,...groupScope(supply)});
  }
  const {ready,inProgress,completed}=byStage;
  const groups=[...ready,...inProgress,...completed];
  const [cutTimes,printTimes]=await Promise.all([
    historicCutTimes(db,completed),historicPrintTimes(db,groups).catch(()=>({confirmed:new Map(),corrections:new Map()})),
    decorateRollItems(db,data,groups),
  ]);
  const dated=new Map(groups.map(group=>[group.summary.id,rollWithDate(group,cutTimes,printTimes)]));
  const fallback=await supplyDates(db,[...dated.values()],data);
  const withDate=({summary:{id}})=>{
    const roll=dated.get(id);
    if (roll.displayDate) return roll;
    const at=fallback.dates.get(roll.supplyId);
    return {...roll,displayDate:at ?? fallback.imported,displayDateSource:at ? 'supply' : fallback.imported ? 'import' : null};
  };
  const history=completed.map(withDate);
  const byName=(left,right)=>compareText(left.name,right.name) || left.number-right.number;
  history.sort((left,right)=>compareText(right.completedAt??'',left.completedAt??'') || byName(left,right));
  return {supplies,ready:ready.map(withDate).sort(byName),inProgress:inProgress.map(withDate).sort(byName),completed:history};
}

function validInput(body) {
  return typeof body?.requestId==='string' && uuid.test(body.requestId) && Array.isArray(body.rolls) &&
    body.rolls.length>0 && body.rolls.length<=MAX_ROLLS &&
    body.rolls.every(roll=>supplyOf(roll?.id) && typeof roll.revision==='string' && hex.test(roll.revision)) &&
    new Set(body.rolls.map(roll=>roll.id)).size===body.rolls.length;
}

function planCutterWork(selected, {action,requestId}, employee, at) {
  const changes=new Map(), facts=[];
  for (const {positions,revision} of selected) {
    const cutterStart={revision,at,id:requestId};
    for (const {position,roll} of positions) {
      if (roll.cut>=roll.quantity) continue;
      const current=changes.get(position.row.id)??position.row;
      if (action==='take') {
        const rolls=current.rolls.map(value=>value.id===roll.id ? {...value,cutterStart} : value);
        changes.set(current.id,{...current,rolls});
        continue;
      }
      const {row,fact}=finishRollCut(current,roll,employee,at);
      changes.set(row.id,row);
      facts.push(fact);
    }
  }
  return {changes:[...changes.values()].map(row=>({
    id:row.id,payload:JSON.stringify(row),...progressFacts(row,'roll'),
  })),facts};
}

async function commitCutterWork(db, requestId, signature, at, result, plans) {
  const token=randomUUID();
  const receipts=plans.map(({supply,facts},index)=>({
    supplyId:supply.id,id:index===0 ? requestId : requestId+':'+index,
    facts:JSON.stringify(facts),
  }));
  const expected=plans.map(({supply})=>({
    id:supply.id,revision:supply.revision,positions:supply.rows.length,
  }));
  const changes=plans.flatMap(({supply,changes})=>changes.map(change=>({...change,supplyId:supply.id})));
  // Guard every affected supply before recording any operation. The D1 batch keeps
  // receipts and position updates together even when the selection spans supplies.
  const [reservation]=await db.batch([
    db.prepare(`
      INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
      SELECT ?,?,?,?,'[]',?,?,?
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
          SELECT 1 FROM printing_supplies s JOIN printing_positions p ON p.supply_id=s.id
          WHERE s.id=json_extract(e.value,'$.id') AND s.department='roll' AND s.status='open' AND s.retired=0
          GROUP BY s.id
          HAVING count(*)=json_extract(e.value,'$.positions') AND sum(p.revision)=json_extract(e.value,'$.revision')
        )
      )
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) c JOIN printing_positions p
            ON p.supply_id=json_extract(c.value,'$.supplyId') AND p.row_id=json_extract(c.value,'$.id')
          WHERE p.stock_archived<>0
        )
      ON CONFLICT(id) DO NOTHING`).bind(requestId,receipts[0].supplyId,signature,at,JSON.stringify(result),
      receipts[0].facts,token,JSON.stringify(expected),JSON.stringify(changes)),
    db.prepare(`
      INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
      SELECT json_extract(r.value,'$.id'),json_extract(r.value,'$.supplyId'),?,?,'[]','{}',
        json_extract(r.value,'$.facts'),?
      FROM json_each(?) r
      WHERE EXISTS (SELECT 1 FROM printing_receipts WHERE id=? AND commit_token=?)`)
      .bind(signature,at,token,JSON.stringify(receipts.slice(1)),requestId,token),
    db.prepare(`
      UPDATE printing_positions AS p SET
        payload=json_extract(c.value,'$.payload'),plan=json_extract(c.value,'$.plan'),
        printed=json_extract(c.value,'$.printed'),cut=json_extract(c.value,'$.cut'),
        cut_available=json_extract(c.value,'$.cutAvailable'),revision=p.revision+1
      FROM json_each(?) c
      WHERE p.supply_id=json_extract(c.value,'$.supplyId') AND p.row_id=json_extract(c.value,'$.id')
        AND EXISTS (SELECT 1 FROM printing_receipts WHERE id=? AND commit_token=?)`)
      .bind(JSON.stringify(changes),requestId,token),
  ]);
  return reservation.meta.changes===1;
}

async function cutterWork(db, body, employee) {
  const {action,requestId}=body;
  const selection=new Map(body.rolls.map(({id,revision})=>[id,revision]));
  const entries=[...selection].sort();
  const signature=digest(action ? ['cutter',action,entries] : ['cutter',entries]);
  const receipt=db.prepare('SELECT fingerprint,outcome FROM printing_receipts WHERE id=?').bind(requestId);
  const supplyIds=[...new Set([...selection.keys()].map(supplyOf))];
  for (let attempt=0;attempt<3;attempt++) {
    const prior=await receipt.first();
    if (prior) return prior.fingerprint===signature ? json(JSON.parse(prior.outcome)) :
      reject('Этот ID уже относится к другой записи.');
    if (!action) return reject('Рабочее место обновилось. Обновите страницу и возьмите рулон в порезку.');
    const supplies=await loadSupplies(db,supplyIds);
    const at=new Date().toISOString();
    const plans=[];
    let selectedCount=0,quantity=0;
    for (const supply of supplies.values()) {
      const stage=action==='take' ? 'ready' : 'inProgress';
      const selected=supplyRolls(supply).filter(roll=>
        roll.stage===stage && roll.summary.revision===selection.get(roll.summary.id));
      if (!selected.length) continue;
      selectedCount+=selected.length;
      quantity+=selected.reduce((sum,{summary})=>sum+summary.remaining,0);
      plans.push({supply,...planCutterWork(selected,body,employee,at)});
    }
    if (selectedCount!==selection.size) {
      // An identical in-flight request may have completed while the positions were read.
      const settled=await receipt.first();
      if (settled?.fingerprint===signature) return json(JSON.parse(settled.outcome));
      break;
    }
    const result={message:action==='take' ? 'Рулоны взяты в порезку.' : 'Порезка записана.',
      recorded:selectedCount,quantity};
    if (await commitCutterWork(db,requestId,signature,at,result,plans)) return json(result);
  }
  return reject('Состав или статус рулонов изменился. Обновите очередь и выберите рулоны снова.');
}

export async function printingCutter(db, request, employee, work) {
  if (request.method==='GET' && !work) return json(await cutterFeed(db));
  if (request.method!=='POST') return reject('Метод недоступен.',405);
  if (!sameOriginJson(request)) return reject('Откройте рабочее место резчика.',403);
  const body=await readJson(request,260_000);
  if (!validInput(body) || (work ? !['take','cut'].includes(body.action) : body.action!==undefined)) {
    return reject('Проверьте действие и выбранные рулоны.',400);
  }
  return cutterWork(db,body,employee);
}
