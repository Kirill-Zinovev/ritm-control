import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../worker/index.mjs';
import { fingerprint } from '../worker/import-data.mjs';
import { refreshCatalog } from '../worker/catalog.mjs';
import { correctionPlan, progressFacts } from '../worker/workflow.mjs';
import { transferPrinting } from '../scripts/import-snapshot.mjs';
import { createPrintingSync } from '../scripts/office-printing-sync.mjs';
import { syncPrintingStock } from '../scripts/office-stock-inbox.mjs';
import { boxQueueStage, boxQueueWorkMatches, boxSelectionText, boxStockScope, boxTakeBlockReason, boxWorkComplete, boxWorkEntry, boxWorkRemaining, matchesRoll, rollEmployee, rollSizeLabel, takeEntry } from '../src/printing-workflow.mjs';
import { buildJobFilterIndex, filterJobRows, selectedJobRows, sortJobRowsByArticle } from '../src/job-filters.mjs';
import { rollBatchEntries, rollChoiceMatches, rollWorkChoice } from '../src/roll-batch-work.mjs';
import { printingListStatus } from '../src/shipment-progress.mjs';

const boxSupply='fixture-workspace-box-0001:1';
const rollSupply='fixture-workspace-roll-001:2';
const url='https://fixture.print.test';
const hash='a'.repeat(64);
const at='2026-11-20T10:00:00.000Z';
const reports='/api/reporting/printing-work?month=2026-11';
const reportAccess={Authorization:'Bearer '+'e'.repeat(64)};

function binding(sql) {
  function prepare(query, params=[]) {
    function execute() {
      const stmt=sql.prepare(query);
      if (stmt.columns().length) return {results:stmt.all(...params),meta:{changes:0}};
      return {results:[],meta:{changes:stmt.run(...params).changes}};
    }
    return {
      bind: (...values)=>prepare(query,values),
      first: async ()=>execute().results[0]??null,
      all: async ()=>execute(),
      run: async ()=>execute(),
      execute,
    };
  }
  async function batch(statements) {
    sql.exec('BEGIN IMMEDIATE');
    try {
      const rows=statements.map(statement=>statement.execute());
      sql.exec('COMMIT');
      return rows;
    } catch (error) {sql.exec('ROLLBACK');throw error;}
  }
  return {prepare,batch};
}

function snapshot(extraRoll = false) {
  const a={id:'a',article:'SKU-A',name:'Изделие',machine:'XEROX',catalogStore:'2',plan:2,taken:2,printed:0,cut:0,
    sheetsInProduct:1,multiplicity:2,fingerprint:hash,areaPerPiece:0.03};
  const b={id:'b',article:'SKU-B',name:'Рулонный заказ',machine:'УФ',plan:2,printed:0,cut:0,rolls:[],
    cutEmployeeCode:'лукман',areaPerPiece:0.04};
  const c={...b,id:'c',article:'SKU-C',plan:3};
  const priorId='11111111-1111-4111-8111-111111111111';
  const old=[boxSupply,{rowId:'a',requestId:priorId,action:'take',unit:'sheets',employeeId:'e1',fingerprint:hash,quantity:1}];
  const past=[{operation:'take',employee:'Печатник',article:'SKU-A',pieces:2,quantity:1,unit:'sheets',area:null}];
  const parts={
    supplies:[[[boxSupply,'OZON Поставка 2 магазин','box','open',0,'OZON'],
      [rollSupply,'OZON Рулоны','roll','open',1,'OZON']]],
    positions:[[[boxSupply,a.id,0,JSON.stringify(a),2,0,0,0],
      [rollSupply,b.id,0,JSON.stringify(b),2,0,0,0],
      ...(extraRoll ? [[rollSupply,c.id,1,JSON.stringify(c),3,0,0,0]] : [])]],
    employees:[[['e1','Печатник',0]]],
    receipts:[[[priorId,boxSupply,fingerprint(old),at,JSON.stringify(old),
      JSON.stringify({ok:true,rowId:'a',article:'SKU-A',totals:{taken:1,printed:0,cut:0}}),JSON.stringify(past),'sqlite-import']]],
    catalog:[[['c2','OZON','SKU-A(OZ)','SKU-A','2','Карточка магазина 2','DTF','','','catalog-v1'],
      ['c1','OZON','SKU-A(OZ)','SKU-A','1','Чужая карточка','FP','','','catalog-v1']]],
  };
  const manifest=Object.fromEntries(Object.entries(parts).map(([key,group])=>[key,
    {count:group.flat().length,chunks:group.map(fingerprint)}]));
  return {snapshotId:hash,capturedAt:at,catalogAt:at,manifest,parts,manifestHash:fingerprint([hash,at,at,manifest]),old};
}

function host(t, {cutterConfigured=true, kpiConfigured=true, dbFile=':memory:', initialize=true,
  layoutRegistry, boxRecovery, reviewerStarter, officeDatabase=false}={}) {
  const sql=new DatabaseSync(dbFile);
  t.after(()=>sql.close());
  if (initialize) {
    const migrations = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json',import.meta.url),'utf8'));
    for (const {tag} of migrations.entries) {
      sql.exec(readFileSync(new URL('../drizzle/'+tag+'.sql',import.meta.url),'utf8'));
    }
  }
  const configs={box:'2580',roll:'1479',cutter:'3692'};
  const pins=Object.fromEntries(Object.entries(configs).map(([key,pin])=>{
    const salt='d'.repeat(32);
    return [key,{salt,hash:scryptSync(pin,salt,32).toString('hex')}];
  }));
  const db=binding(sql);
  const env={PRINTING_IMPORT_KEY:'b'.repeat(64),PRINTING_PINS:JSON.stringify({version:1,pins})};
  if (officeDatabase) {
    env.PRINTING_LOCAL_D1={async fetch(url,init) {
      assert.equal(url,'https://printing-d1.internal/query');
      assert.equal(init.method,'POST');
      const queries=JSON.parse(init.body);
      return Response.json(await db.batch(queries.map(query=>db.prepare(query.sql).bind(...query.params))));
    }};
  } else env.DB=db;
  if (layoutRegistry !== undefined) env.PRINTING_LAYOUT_REGISTRY=layoutRegistry;
  if (boxRecovery !== undefined) env.PRINTING_BOX_RECOVERY=JSON.stringify(boxRecovery);
  if (kpiConfigured) env.PRINTING_KPI_READ_KEY='e'.repeat(64);
  if (cutterConfigured) env.PRINTING_CUTTER_PIN=JSON.stringify({...pins.cutter,employee:'Резчик теста'});
  if (reviewerStarter!==undefined) {
    const salt='c'.repeat(32);
    env.PRINTING_REVIEWER_BOOTSTRAP=JSON.stringify({salt,hash:scryptSync(reviewerStarter,salt,32).toString('hex')});
  }
  async function call(route, body, headers={}, method=body ? 'POST' : 'GET') {
    const init=body?{method,headers:{Origin:url,'Content-Type':'application/json',...headers},body:JSON.stringify(body)}:{method,headers};
    const result=await worker.fetch(new Request(url+route,init),env,{});
    const setCookie=result.headers.get('set-cookie');
    return {status:result.status,value:await result.json(),cookie:setCookie?.split(';',1)[0],setCookie};
  }
  async function admin(input) {
    const result=await call('/api/printing-import',input,{'X-Ritm-Printing-Import':env.PRINTING_IMPORT_KEY});
    assert.equal(result.status,200,JSON.stringify({step:input.action,result:result.value}));
    return result.value;
  }
  async function login(department,pin=configs[department]) {
    return call('/api/printing-access',{action:'login',department,pin});
  }
  return {sql,call,login,admin};
}

const list='/api/printing-workspace?department=';
const write='/api/printing-write';
const cutter='/api/printing-cutter';
const cutterWork=cutter+'/work';
const use = cookie => ({Cookie:cookie});
const rollSelection = rolls => rolls.map(({id,revision})=>({id,revision}));

test('opening Print appearance does not create access to a production workspace', async t=>{
  const h=host(t);
  const route='/api/printing-access';
  const guest={configured:true,cloud:true,cutterConfigured:true,department:null,expiresAt:null};
  assert.deepEqual((await h.call(route)).value,guest);
  const obsoleteAction=await h.call(route,{action:'theme',pin:'2580'});
  assert.equal(obsoleteAction.status,400);
  assert.equal(obsoleteAction.setCookie,null);
  assert.equal(h.sql.prepare('SELECT count(*) AS count FROM printing_sessions').get().count,0);
  assert.equal((await h.call(list+'box')).status,401);
  assert.equal((await h.call(list+'roll')).status,401);
  assert.equal((await h.call(cutter)).status,401);

  await transferPrinting(snapshot(),h.admin);
  assert.equal((await h.login('box','05716')).status,400);
  const box=await h.login('box');
  assert.equal(box.status,200);
  assert.deepEqual((await h.call(route,null,use(box.cookie))).value,box.value);
  assert.equal((await h.call(list+'roll',null,use(box.cookie))).status,401);
  assert.equal((await h.call(cutter,null,use(box.cookie))).status,403);
  assert.equal(h.sql.prepare('SELECT count(*) AS count FROM printing_sessions').get().count,1);
});

test('office workers can retry a PIN immediately even with old failed attempts on the department',async t=>{
  const h=host(t,{officeDatabase:true,reviewerStarter:'5083'});
  await transferPrinting(snapshot(),h.admin);
  const oldAttempt=h.sql.prepare('INSERT INTO printing_login_attempts VALUES(?,?,?,?)');
  for (const department of ['box','roll','cutter']) {
    for (let i=0;i<30;i++) oldAttempt.run(randomUUID(),department,'old-client',Date.now());
    const wrong=await h.login(department,'0000');
    assert.equal(wrong.status,401);
    assert.equal(wrong.setCookie,null);
    const success=await h.login(department);
    assert.equal(success.status,200);
    assert.equal(success.value.department,department);
    assert.ok(success.cookie);
  }
  const setup=await h.login('box','5083');
  assert.equal(setup.value.reviewerSetupRequired,true);
  const enrolled=await h.call('/api/printing-access',
    {action:'set-reviewer-pin',pin:'8150',confirmPin:'8150'},use(setup.cookie));
  assert.equal(enrolled.value.role,'reviewer');
  assert.equal((await h.login('box','8150')).value.role,'reviewer');
  assert.equal(h.sql.prepare('SELECT count(*) AS n FROM printing_login_attempts').get().n,90);
});

test('only the local Printing database allows more retries than the hosted limit',async t=>{
  for (const officeDatabase of [true,false]) {
    const h=host(t,{officeDatabase});
    await transferPrinting(snapshot(),h.admin);
    for (let i=0;i<5;i++) assert.equal((await h.login('roll','0000')).status,401);
    const result=await h.login('roll');
    assert.equal(result.status,officeDatabase ? 200 : 429);
    assert.equal(Boolean(result.cookie),officeDatabase);
    assert.equal(h.sql.prepare('SELECT count(*) AS n FROM printing_login_attempts').get().n,officeDatabase ? 0 : 5);
  }
});

test('office PIN sessions remain valid across database connections, retain department scope and expire after 30 days', async t=>{
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-print-sessions-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile});
  const reopened=host(t,{dbFile,initialize:false});
  t.after(() => {
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  const cloud=host(t,{kpiConfigured:false});
  await Promise.all([transferPrinting(snapshot(),h.admin),transferPrinting(snapshot(),cloud.admin)]);
  const hour=60*60*1000;
  const start=Date.now();
  let now=start;
  t.mock.method(Date,'now',()=>now);

  const officeLogin=await h.login('box');
  const office=use(officeLogin.cookie);
  assert.equal(officeLogin.status,200);
  assert.match(officeLogin.setCookie,/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  assert.equal(officeLogin.value.expiresAt,start+30*24*hour);
  const persisted=h.sql.prepare('SELECT token_hash,department,expires_at FROM printing_sessions').get();
  assert.match(persisted.token_hash,/^[a-f0-9]{64}$/);
  assert.notEqual(persisted.token_hash,officeLogin.cookie.split('=')[1]);
  assert.deepEqual([persisted.department,persisted.expires_at],['box',officeLogin.value.expiresAt]);

  const hostedLogin=await cloud.login('box');
  const hosted=use(hostedLogin.cookie);
  assert.match(hostedLogin.setCookie,/; Max-Age=28800$/);
  assert.equal(hostedLogin.value.expiresAt,start+8*hour);
  now=start+9*hour;
  const access=await reopened.call('/api/printing-access',null,office);
  assert.equal(access.value.department,'box');
  assert.equal(access.value.expiresAt,officeLogin.value.expiresAt);
  assert.equal(access.setCookie,null);
  assert.equal((await reopened.call(list+'box',null,office)).status,200);
  assert.equal((await reopened.call(list+'roll',null,office)).status,401);
  assert.equal((await cloud.call(list+'box',null,hosted)).status,401);

  const second=await reopened.login('roll');
  const secondCookie=use(second.cookie);
  const logout=await reopened.call('/api/printing-access',{action:'logout'},secondCookie);
  assert.match(logout.setCookie,/; Max-Age=0$/);
  assert.equal((await h.call(list+'roll',null,secondCookie)).status,401);
  now=officeLogin.value.expiresAt-1;
  assert.equal((await reopened.call(list+'box',null,office)).status,200);
  now=officeLogin.value.expiresAt;
  assert.equal((await reopened.call(list+'box',null,office)).status,401);
  assert.equal((await reopened.call('/api/printing-access',null,office)).value.department,null);
});

test('reviewer enrollment only starts in Box and grants no work access until one PIN change wins',async t=>{
  const starter='5083', route='/api/printing-access';
  const h=host(t,{reviewerStarter:starter});
  await transferPrinting(snapshot(),h.admin);

  assert.equal((await h.login('roll',starter)).status,401);
  assert.equal((await h.call(route,{action:'login',department:'box',pin:starter,entry:'layouts'})).status,401);
  assert.equal((await h.call(route,{action:'set-reviewer-pin',pin:'8150',confirmPin:'8150'})).status,409);
  const [first,second]=await Promise.all([h.login('box',starter),h.login('box',starter)]);
  for (const result of [first,second]) {
    assert.equal(result.status,200);
    assert.equal(result.value.department,null);
    assert.equal(result.value.reviewerSetupRequired,true);
    assert.match(result.setCookie,/; Secure; HttpOnly; SameSite=Strict; Max-Age=300$/);
    assert.deepEqual((await h.call(route,null,use(result.cookie))).value,result.value);
    assert.equal((await h.call(list+'box',null,use(result.cookie))).status,401);
    assert.equal((await h.call(route,{action:'switch',department:'roll'},use(result.cookie))).status,403);
  }

  const enroll=(cookie,pin,confirmPin=pin)=>h.call(route,{action:'set-reviewer-pin',pin,confirmPin},use(cookie));
  assert.equal((await enroll(first.cookie,starter)).status,400);
  assert.equal((await enroll(first.cookie,'1479')).status,400);
  assert.equal((await enroll(first.cookie,'8150','8151')).status,400);
  const outcomes=await Promise.all([enroll(first.cookie,'8150'),enroll(second.cookie,'8151')]);
  assert.deepEqual(outcomes.map(result=>result.status).sort(),[200,409]);
  const winner=outcomes.findIndex(result=>result.status===200);
  assert.equal(outcomes[winner].value.role,'reviewer');
  assert.equal(outcomes[winner].value.department,'box');
  assert.equal(h.sql.prepare('SELECT count(*) AS count FROM printing_reviewer_setup').get().count,0);
  assert.equal(h.sql.prepare('SELECT count(*) AS count FROM printing_reviewer_sessions').get().count,1);
  const stored=h.sql.prepare('SELECT salt,hash FROM printing_reviewer_pin').get();
  assert.match(stored.salt,/^[a-f0-9]{32}$/);
  assert.equal(stored.hash,scryptSync(`815${winner}`,stored.salt,32).toString('hex'));
  assert.equal((await h.login('box',starter)).status,401);
  assert.equal((await h.login('box',`815${1-winner}`)).status,401);
});

test('reviewer stays signed in when switching, can log out everywhere, and can sign back in after restart',async t=>{
  const starter='5083', pin='8150', route='/api/printing-access';
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-print-reviewer-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile,reviewerStarter:starter});
  const restarted=host(t,{dbFile,initialize:false});
  t.after(() => {
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  await transferPrinting(snapshot(),h.admin);
  const ordinary=use((await h.login('box')).cookie);
  assert.equal((await h.call(route,{action:'switch',department:'roll'},ordinary)).status,403);

  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const firstTicket=use((await h.login('box',starter)).cookie);
  now+=5*60*1000;
  assert.equal((await h.call(route,null,firstTicket)).value.reviewerSetupRequired,undefined);
  assert.equal((await h.call(route,{action:'set-reviewer-pin',pin,confirmPin:pin},firstTicket)).status,409);

  const setup=use((await h.login('box',starter)).cookie);
  const reviewer=await h.call(route,{action:'set-reviewer-pin',pin,confirmPin:pin},setup);
  assert.equal(reviewer.status,200);
  const reviewerCookie=use(reviewer.cookie);
  assert.deepEqual((await restarted.call(route,null,reviewerCookie)).value,reviewer.value);
  assert.equal((await restarted.call(list+'box',null,reviewerCookie)).status,200);
  assert.equal((await restarted.call(route,{action:'switch',department:'roll'},
    {...reviewerCookie,Origin:'https://other.invalid'})).status,403);

  for (const [department,workRoute] of [['roll',list+'roll'],['cutter',cutter],['box',list+'box']]) {
    const switched=await restarted.call(route,{action:'switch',department},reviewerCookie);
    assert.equal(switched.status,200);
    assert.equal(switched.value.department,department);
    assert.equal(switched.value.role,'reviewer');
    assert.equal(switched.value.expiresAt,reviewer.value.expiresAt);
    assert.equal(switched.setCookie,null);
    assert.equal((await restarted.call(workRoute,null,reviewerCookie)).status,200);
    if (department!=='box') assert.notEqual((await restarted.call(list+'box',null,reviewerCookie)).status,200);
  }
  const signedOut=await restarted.call(route,{action:'logout'},reviewerCookie);
  assert.match(signedOut.setCookie,/; Max-Age=0$/);
  assert.equal((await restarted.call(list+'box',null,reviewerCookie)).status,401);
  assert.equal((await restarted.call(route,{action:'switch',department:'roll'},reviewerCookie)).status,403);
  assert.equal((await restarted.call(list+'box',null,ordinary)).status,200);
  assert.equal((await restarted.login('roll',pin)).status,401);
  assert.equal((await restarted.login('box',pin)).value.role,'reviewer');
});

const sheetRoute='/api/printing-fbs-fbo';
const sheetReport=(from,to)=>`/api/reporting/printing-work?report=fbs-fbo&from=${from}&to=${to}`;

test('daily FBS/FBO sheets are limited to authenticated Box on the local deployment', async t=>{
  const date='2026-11-30', route=sheetRoute+'?date='+date;
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const cutter=use((await h.login('cutter')).cookie);
  assert.equal((await h.call(route)).status,401);
  assert.equal((await h.call(route,null,roll)).status,403);
  assert.equal((await h.call(route,null,cutter)).status,403);
  const emptySupplyReport={unallocated:{acrylic:0,pet:0},supplies:[]};
  assert.deepEqual((await h.call(route,null,box)).value,{date,employees:[{id:'e1',name:'Печатник'}],entries:[],deletedEntries:[],
    supplies:[{id:boxSupply,name:'OZON Поставка 2 магазин',market:'OZON'}],supplyReport:emptySupplyReport});
  assert.equal((await h.call(list+'box',null,box)).value.fbsFboSheets,true);
  assert.equal((await h.call(list+'roll',null,roll)).value.fbsFboSheets,undefined);
  assert.equal((await h.call(sheetRoute,{}, {...box,Origin:'https://other.example'})).status,403);
  assert.equal((await h.call(sheetRoute,{},box)).status,400);
  assert.equal((await h.call(sheetRoute+'?date=2026-02-29',null,box)).status,400);
  assert.equal((await h.call(sheetRoute+'?date=9999-12-31',null,box)).status,400);
  assert.equal((await h.call(sheetReport(date,date),null,box)).status,404);
  assert.deepEqual((await h.call(sheetReport(date,date),null,reportAccess)).value,{entries:[],supplyReport:emptySupplyReport});

  const cloud=host(t,{kpiConfigured:false});
  await transferPrinting(snapshot(),cloud.admin);
  const cloudBox=use((await cloud.login('box')).cookie);
  assert.equal((await cloud.call(list+'box',null,cloudBox)).value.fbsFboSheets,undefined);
  assert.equal((await cloud.call(route,null,cloudBox)).status,404);
  assert.equal((await cloud.call(sheetReport(date,date),null,reportAccess)).status,404);
});

test('FBO plans retain revisions and report the plan known at the end of the selected Moscow day', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  let now=Date.parse('2026-11-29T21:15:00Z');
  t.mock.method(Date,'now',()=>now);
  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const route=sheetRoute+'?view=supply&supply='+boxSupply;
  const plan={acrylic:48,pet:24,expectedRevision:0};
  const supply={id:boxSupply,name:'OZON Поставка 2 магазин',market:'OZON'};
  assert.equal((await h.call(route)).status,401);
  assert.equal((await h.call(route,undefined,roll)).status,403);
  assert.equal((await h.call(sheetRoute+'?view=supply&supply='+rollSupply,undefined,box)).status,404);
  assert.equal((await h.call(route,plan,{...box,Origin:'https://other.example'})).status,403);
  assert.deepEqual((await h.call(route,undefined,box)).value,{supply,plan:null,actual:{acrylic:0,pet:0}});
  assert.equal((await h.call(route,{...plan,pet:-1},box)).status,400);
  const first=(await h.call(route,plan,box)).value;
  assert.deepEqual(first,{supply,plan:{acrylic:48,pet:24,revision:1,updatedAt:new Date(now).toISOString()},actual:{acrylic:0,pet:0}});
  assert.deepEqual((await h.call(route,plan,box)).value,first);
  now=Date.parse('2026-11-30T21:15:00Z');
  const second=await h.call(route,{...plan,pet:28,expectedRevision:1},box);
  assert.equal(second.value.plan.revision,2);
  assert.equal((await h.call(route,{...plan,pet:29},box)).status,409);
  assert.deepEqual(h.sql.prepare('SELECT revision,pet FROM printing_fbo_supply_plans ORDER BY revision').all()
    .map(row=>[row.revision,row.pet]),[[1,24],[2,28]]);
  const historical=async day=>(await h.call(sheetReport(day,day),undefined,reportAccess)).value.supplyReport;
  assert.deepEqual((await historical('2026-11-29')).supplies,[]);
  assert.deepEqual((await historical('2026-11-30')).supplies[0].plan,{acrylic:48,pet:24});
  assert.deepEqual((await historical('2026-12-01')).supplies[0].plan,{acrylic:48,pet:28});
  h.sql.prepare("UPDATE printing_supplies SET status='completed' WHERE id=?").run(boxSupply);
  assert.equal((await h.call(route,{...plan,pet:29,expectedRevision:2},box)).status,409);
  assert.equal((await h.call(route,undefined,box)).value.plan.pet,28);
});

test('FBO allocations stay within per-material day totals and follow edits, deletion and reporting range', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const other='fixture-closed-supply-box:3';
  h.sql.prepare("INSERT INTO printing_supplies(id,name,department,status,sort_order,market) VALUES (?,?, 'box','completed',2,'WB')")
    .run(other,'Другая поставка');
  const box=use((await h.login('box')).cookie);
  const firstDay='2026-11-30', secondDay='2026-12-01';
  const input={date:firstDay,employeeId:'e1',acrylicFbs:14,acrylicFbo:36,petFbs:10,petFbo:20,expectedRevision:0};
  const firstAllocation={supplyId:boxSupply,acrylic:18,pet:9};
  const secondAllocation={supplyId:other,acrylic:10,pet:6};
  const daily=async date=>(await h.call(sheetRoute+'?date='+date,undefined,box)).value;
  const save=(change={})=>h.call(sheetRoute,{...input,...change},box);
  const report=async (from,to)=>(await h.call(sheetReport(from,to),undefined,reportAccess)).value;
  for (const allocations of [[{...firstAllocation,acrylic:37}],[{...firstAllocation,pet:21}],
    [firstAllocation,firstAllocation],[{...firstAllocation,supplyId:rollSupply}],
    [{...firstAllocation,supplyId:'fixture-missing-regular-box:6'}]]) {
    assert.equal((await save({allocations})).status,400);
  }
  assert.equal(h.sql.prepare('SELECT count(*) AS count FROM printing_fbs_fbo_sheets').get().count,0);
  const created=await save({allocations:[firstAllocation,secondAllocation]});
  assert.equal(created.status,200);
  assert.equal(created.value.entry.allocations.length,2);
  assert.deepEqual((await save({allocations:[secondAllocation,firstAllocation]})).value,created.value);
  assert.equal((await save({expectedRevision:1,acrylicFbo:27})).status,400);
  const compatibility=(await save({expectedRevision:1,acrylicFbo:38})).value.entry;
  assert.deepEqual(compatibility.allocations,created.value.entry.allocations);
  assert.deepEqual((await daily(firstDay)).supplyReport.unallocated,{acrylic:10,pet:5});
  assert.equal((await save({date:secondDay,allocations:[{supplyId:boxSupply,acrylic:4,pet:2}]})).status,200);
  const second=await report(secondDay,secondDay);
  assert.equal(second.entries[0].allocations,undefined);
  assert.deepEqual(second.supplyReport.unallocated,{acrylic:32,pet:18});
  assert.deepEqual(second.supplyReport.supplies.map(row=>[row.id,row.actual,row.periodActual]),
    [[boxSupply,{acrylic:22,pet:11},{acrylic:4,pet:2}]]);
  const details=(await h.call(sheetRoute+'?view=supply&supply='+boxSupply,undefined,box)).value;
  assert.deepEqual(details.actual,{acrylic:22,pet:11});
  h.sql.prepare('UPDATE printing_supplies SET retired=1 WHERE id=?').run(other);
  assert.ok((await daily(firstDay)).supplies.some(row=>row.id===other));
  assert.ok(!(await daily(secondDay)).supplies.some(row=>row.id===other));
  assert.equal((await save({date:secondDay,expectedRevision:1,allocations:[secondAllocation]})).status,400);
  const updated=await save({expectedRevision:2,allocations:[firstAllocation,{...secondAllocation,acrylic:9}]});
  assert.equal(updated.status,200);
  assert.equal((await h.call(sheetRoute,{date:firstDay,employeeId:'e1',expectedRevision:3},box,'DELETE')).status,200);
  assert.deepEqual((await report(secondDay,secondDay)).supplyReport.supplies[0].actual,{acrylic:4,pet:2});
  assert.deepEqual((await report(firstDay,firstDay)).entries,[]);
  assert.equal((await save({expectedRevision:4})).value.entry.allocations,undefined);
});

test('FBO apportions confirmed Box print by employee, Moscow day and material in all three views', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const box=use((await h.login('box')).cookie);
  const date='2026-11-30', nextDate='2026-12-01';
  const other='fixture-workspace-box-0001:2';
  const stock='fixture-workspace-box-0001:3';
  h.sql.prepare("INSERT INTO printing_employees(id,name,sort_order) VALUES ('e2','Печатник',1)").run();
  const insertSupply=h.sql.prepare("INSERT INTO printing_supplies(id,name,department,status,sort_order,market,kind) VALUES (?,?,'box','open',2,'WB',?)");
  insertSupply.run(other,'Другая поставка','supply');
  insertSupply.run(stock,'Запасы','stock');
  h.sql.prepare("INSERT INTO printing_positions(supply_id,row_id,sort_order,payload) VALUES (?,'unknown',0,'{}')").run(other);
  const save=(employeeId, workDate=date,expectedRevision=0)=>h.call(sheetRoute,{
    date:workDate,employeeId,expectedRevision,acrylicFbs:8,acrylicFbo:5,petFbs:12,petFbo:3,
  },box);
  const daily=async (day=date)=>(await h.call(sheetRoute+'?date='+day,undefined,box)).value;
  const report=async (day=date)=>(await h.call(sheetReport(day,day),undefined,reportAccess)).value;
  const detail=async id=>(await h.call(sheetRoute+'?view=supply&supply='+id,undefined,box)).value.actual;
  const allocation=(supplyId,acrylic,pet)=>({supplyId,acrylic,pet});
  const receipt=h.sql.prepare(`INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
    VALUES (?,?,?,?,?,'{}',?,?)`);
  function write(supplyId,rowId,employeeId,pieces,material,options={}) {
    const {at='2026-11-30T12:00:00.000Z',completed=true,reopened=false,correction=false,token='native'}=options;
    const payload=correction ? [supplyId,'correct',[{rowId}]] : [supplyId,{rowId,employeeId}];
    receipt.run(randomUUID(),supplyId,hash,at,JSON.stringify(payload),JSON.stringify([
      {rowId,article:rowId,employee:'Печатник',operation:'print',pieces,material,completed,reopened,correction},
    ]),token);
  }
  assert.equal((await save('e1')).value.entry.allocationMode,'auto');
  assert.deepEqual((await daily()).supplyReport.unallocated,{acrylic:5,pet:3});
  write(boxSupply,'acrylic-one','e1',6,'acrylic',{at:'2026-11-29T21:00:00.000Z',completed:false});
  write(boxSupply,'acrylic-one','e2',30,'acrylic');
  write(other,'acrylic-two','e1',4,'acrylic');
  write(boxSupply,'pet-one','e1',3,'pet');
  write(other,'unknown','e1',3,null);
  write(other,'older','e1',100,'acrylic',{at:'2026-11-29T20:59:59.999Z'});
  write(other,'unfinished','e1',100,'acrylic',{completed:false});
  write(other,'imported','e1',100,'acrylic',{token:'sqlite-import'});
  write(other,'without-id',undefined,100,'acrylic');
  write(other,'corrected','e1',100,'acrylic',{correction:true});
  write(stock,'stock-print','e1',100,'acrylic');
  write(rollSupply,'roll-print','e1',100,'acrylic');
  write(other,'next-day','e1',100,'acrylic',{at:'2026-11-30T21:00:00.000Z'});
  h.sql.prepare(`INSERT INTO printing_fbs_fbo_sheets
    (work_date,employee_id,employee_name,acrylic_fbs,acrylic_fbo,pet_fbs,pet_fbo,updated_at,revision)
    VALUES (?,'e2','Печатник',8,5,12,3,?,1)`).run(date,at);
  assert.equal((await daily()).entries[1].allocationMode,undefined);
  assert.equal((await save('e2')).status,409);
  assert.deepEqual((await save('e2',date,1)).value.entry.allocations,[allocation(boxSupply,5,0)]);
  assert.deepEqual((await daily()).entries[0].allocations,[allocation(boxSupply,3,3),allocation(other,2,0)]);
  assert.deepEqual((await report()).supplyReport.unallocated,{acrylic:0,pet:3});

  const tag=sheetRoute+'?view=article-material&supply='+other;
  assert.equal((await h.call(tag,{rowId:'unknown',material:'pet',expectedRevision:0},box)).status,200);
  assert.deepEqual((await daily()).entries[0].allocations,[allocation(boxSupply,3,2),allocation(other,2,1)]);
  assert.deepEqual((await daily()).supplyReport.unallocated,{acrylic:0,pet:3});
  assert.deepEqual((await report()).supplyReport.supplies.map(row=>[row.id,row.actual,row.periodActual]),[
    [boxSupply,{acrylic:8,pet:2},{acrylic:8,pet:2}],
    [other,{acrylic:2,pet:1},{acrylic:2,pet:1}],
  ]);
  assert.equal((await report()).entries[0].allocationMode,undefined);

  write(other,'acrylic-two',undefined,-2,'acrylic',{completed:false,reopened:true,correction:true});
  assert.deepEqual((await daily()).entries[0].allocations,[allocation(boxSupply,5,2),allocation(other,0,1)]);
  write(other,'acrylic-two','e1',2,'acrylic');
  assert.deepEqual((await daily()).entries[0].allocations,[allocation(boxSupply,3,2),allocation(other,2,1)]);
  assert.deepEqual((await save('e1',nextDate)).value.entry.allocations,[allocation(other,5,0)]);
  assert.deepEqual(await detail(boxSupply),{acrylic:8,pet:2});
  assert.deepEqual(await detail(other),{acrylic:7,pet:1});
  assert.deepEqual((await report(nextDate)).supplyReport.supplies[0].periodActual,{acrylic:5,pet:0});
  assert.deepEqual((await report()).supplyReport.supplies[1].actual,{acrylic:2,pet:1});
  assert.equal((await h.call(sheetRoute,{date,employeeId:'e1',expectedRevision:1},box,'DELETE')).status,200);
  assert.deepEqual(await detail(other),{acrylic:5,pet:0});
  assert.deepEqual((await daily()).entries.map(row=>row.employeeId),['e2']);
});

test('FBS/FBO replaces one employee day atomically, supports retries and reports inclusive date bounds', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  h.sql.prepare('INSERT INTO printing_employees(id,name,sort_order) VALUES (?,?,?)').run('e2','Роман',1);
  const box=use((await h.login('box')).cookie);
  const date='2026-11-30', nextDate='2026-12-01';
  const zero={acrylicFbs:0,acrylicFbo:0,petFbs:0,petFbo:0};
  const input={date,employeeId:'e1',acrylicFbs:120,acrylicFbo:80,petFbs:45,petFbo:30,expectedRevision:0};
  const save=(change={})=>h.call(sheetRoute,{...input,...change},box);
  for (const change of [zero,{acrylicFbs:1_000_001},{petFbo:-1},{petFbo:'10'},{petFbs:1.5},
    {employeeId:'missing'},{expectedRevision:-1},{date:'2030-04-31'}]) {
    assert.equal((await save(change)).status,400);
  }
  const first=await save();
  assert.equal(first.status,200);
  assert.deepEqual(first.value.entry,{date,employeeId:'e1',employee:'Печатник',acrylicFbs:120,acrylicFbo:80,
    petFbs:45,petFbo:30,updatedAt:first.value.entry.updatedAt,revision:1,allocationMode:'auto'});
  assert.deepEqual((await save()).value,first.value);
  const competing=await Promise.all([save({petFbs:41,expectedRevision:1}),save({petFbs:42,expectedRevision:1})]);
  const accepted=competing.find(result=>result.status===200)?.value.entry;
  const rejected=competing.find(result=>result.status===409)?.value.entry;
  assert.equal(accepted?.revision,2);
  assert.deepEqual(rejected,accepted);
  assert.deepEqual((await save({petFbs:accepted.petFbs,expectedRevision:1})).value,{entry:accepted});
  assert.equal((await save({acrylicFbo:59,expectedRevision:0})).status,409);
  assert.equal(h.sql.prepare('SELECT COUNT(*) AS count FROM printing_fbs_fbo_sheets').get().count,1);

  assert.equal((await save({employeeId:'e2',petFbo:31})).value.entry.employee,'Роман');
  h.sql.prepare("UPDATE printing_employees SET name='Новое имя' WHERE id='e1'").run();
  const corrected=(await save({...zero,expectedRevision:2})).value.entry;
  assert.equal(corrected.revision,3);
  assert.equal(corrected.employee,'Печатник');
  assert.deepEqual(Object.fromEntries(Object.keys(zero).map(key=>[key,corrected[key]])),zero);
  assert.equal((await save({date:nextDate})).value.entry.employee,'Новое имя');
  const reading=await h.call(sheetRoute+'?date='+date,null,box);
  assert.equal(reading.value.entries.length,2);
  assert.equal(reading.value.employees[0].name,'Новое имя');
  const days=await h.call(sheetReport(date,nextDate),null,reportAccess);
  assert.equal(days.status,200);
  assert.deepEqual(days.value.entries.map(entry=>entry.date),[nextDate,date,date]);
  assert.equal((await h.call(sheetReport(nextDate,nextDate),null,reportAccess)).value.entries.length,1);
  assert.equal((await h.call(sheetReport('2026-12-01','2026-12-31'),null,reportAccess)).status,200);
  assert.equal((await h.call(sheetReport('2026-12-01','2027-01-01'),null,reportAccess)).status,400);
  assert.equal((await h.call(sheetReport(nextDate,date),null,reportAccess)).status,400);
});

test('FBS/FBO deletion removes the amounts from both views, preserves history and rejects stale writes after recreation', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  h.sql.prepare('INSERT INTO printing_employees(id,name,sort_order) VALUES (?,?,?)').run('e2','Роман',1);
  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const date='2026-11-30', employeeId='e1';
  const input={date,employeeId,acrylicFbs:120,acrylicFbo:80,petFbs:45,petFbo:30,expectedRevision:0};
  const deleteInput={date,employeeId,expectedRevision:1};
  const save=(change={})=>h.call(sheetRoute,{...input,...change},box);
  const remove=(change={},headers=box)=>h.call(sheetRoute,{...deleteInput,...change},headers,'DELETE');
  const daily=async()=> (await h.call(sheetRoute+'?date='+date,null,box)).value;
  const report=async()=> (await h.call(sheetReport(date,date),null,reportAccess)).value.entries;
  assert.equal((await remove({},{})).status,401);
  assert.equal((await remove({},roll)).status,403);
  assert.equal((await remove({}, {...box, Origin:'https://other.example'})).status,403);
  assert.equal((await remove({expectedRevision:0})).status,400);
  assert.equal((await remove()).status,409);
  const first=(await save()).value.entry;
  const other=(await save({employeeId:'e2'})).value.entry;
  assert.deepEqual((await report()).map(entry=>entry.employeeId),[employeeId,'e2']);
  const stale=await remove({expectedRevision:2});
  assert.equal(stale.status,409);
  assert.deepEqual(stale.value.entry,first);

  const deleted={date,employeeId,revision:2};
  assert.deepEqual((await remove()).value,{deleted});
  assert.deepEqual((await remove()).value,{deleted});
  assert.equal((await remove({expectedRevision:2})).status,409);
  const stored=h.sql.prepare('SELECT * FROM printing_fbs_fbo_sheets WHERE work_date=? AND employee_id=?').get(date,employeeId);
  assert.deepEqual([stored.acrylic_fbs,stored.acrylic_fbo,stored.pet_fbs,stored.pet_fbo], [120,80,45,30]);
  assert.equal(stored.updated_at,first.updatedAt);
  assert.ok(Number.isFinite(Date.parse(stored.deleted_at)));
  assert.deepEqual((await daily()).entries,[other]);
  assert.deepEqual((await daily()).deletedEntries,[{employeeId,revision:2}]);
  const {allocationMode,...otherReportEntry}=other;
  assert.deepEqual(await report(),[otherReportEntry]);
  const staleSave=await save({expectedRevision:1});
  assert.equal(staleSave.status,409);
  assert.deepEqual(staleSave.value.deleted,deleted);
  assert.equal(staleSave.value.entry,undefined);
  assert.equal((await save()).status,409);
  assert.equal((await save({expectedRevision:2,acrylicFbs:0,acrylicFbo:0,petFbs:0,petFbo:0})).status,400);

  const recreated=(await save({expectedRevision:2,acrylicFbs:121})).value.entry;
  assert.equal(recreated.acrylicFbs,121);
  assert.equal(recreated.revision,3);
  assert.deepEqual((await save({expectedRevision:2,acrylicFbs:121})).value.entry,recreated);
  assert.equal((await save({expectedRevision:2,acrylicFbs:122})).status,409);
  assert.equal((await remove()).status,409);
  assert.equal((await remove({expectedRevision:2})).status,409);
  assert.deepEqual((await daily()).deletedEntries,[]);
  const {allocationMode:recreatedMode,...recreatedReportEntry}=recreated;
  assert.equal(recreatedMode,'auto');
  assert.deepEqual(await report(),[recreatedReportEntry,otherReportEntry]);

  h.sql.prepare("DELETE FROM printing_employees WHERE id='e2'").run();
  assert.equal((await remove({employeeId:'e2'})).status,200);
  assert.deepEqual(await report(),[recreatedReportEntry]);
  assert.equal((await save({employeeId:'e2',expectedRevision:2})).status,400);
});

test('roll operation selection includes unprinted articles awaiting rolls and keeps cutting separate', ()=>{
  const base={plan:50,areaPerPiece:0.063,cutEmployeeCode:'лукман'};
  const readyForAssignment=rollWorkChoice({...base,id:'unassigned',printed:0,cut:null,rolls:[]},'',true);
  const readyForCut=rollWorkChoice({...base,id:'printed',printed:50,cut:0,
    rolls:[{id:'r',name:'д5',quantity:50,printed:50,cut:0}]},'',true);
  const selected=[readyForAssignment,readyForCut];
  assert.deepEqual(selected.filter(value=>rollChoiceMatches(value,'print')).map(value=>value.row.id),['unassigned']);
  assert.deepEqual(selected.filter(value=>rollChoiceMatches(value,'cut')).map(value=>value.row.id),['printed']);
  assert.equal(readyForAssignment.unassigned,50);
  assert.equal(readyForAssignment.print.length,0);
  assert.equal(rollChoiceMatches(rollWorkChoice({...readyForAssignment.row,printed:null},'',true),'print'),true);
  assert.equal(rollChoiceMatches(rollWorkChoice({...readyForAssignment.row,printed:50},'',true),'print'),false);

  const assigned={...readyForAssignment.row,rolls:[{id:'rd',name:'д5',quantity:50,printed:0,cut:0}]};
  const readyForPrint=rollWorkChoice(assigned,'д5',true);
  assert.equal(readyForPrint.print[0].quantity,50);
  assert.equal(readyForPrint.unassigned,0);
  assert.equal(rollChoiceMatches(readyForPrint,'print'),true);
  assert.equal(rollChoiceMatches(rollWorkChoice(assigned,'а5',true),'print'),false);
});

test('roll search and batch operations match complete names without regard to case', ()=>{
  const base={quantity:20,printed:10,cut:0};
  const rolls=[
    {...base,id:'exact',name:'Д1'},
    {...base,id:'prefix',name:'д11'},
    {...base,id:'suffix',name:'ад1'},
    {...base,id:'numbered',name:'д1',number:2},
    {...base,id:'spaced',name:'д 1'},
  ];
  const row={id:'a',plan:100,printed:50,cut:0,areaPerPiece:0.03,cutEmployeeCode:'лукман',rolls};
  assert.deepEqual(rolls.filter(roll=>matchesRoll(roll,' д1 ')).map(roll=>roll.id),['exact','numbered']);
  assert.deepEqual(rolls.filter(roll=>matchesRoll(roll,'Д1 №2')).map(roll=>roll.id),['numbered']);
  assert.deepEqual(rolls.filter(roll=>matchesRoll(roll,'д1№2')).map(roll=>roll.id),['numbered']);
  assert.equal(matchesRoll(rolls[0],'д'),false);
  assert.equal(matchesRoll(rolls[0],'  '),false);
  for (const operation of ['print','cut']) {
    assert.deepEqual(rollBatchEntries(row,operation,'д1').map(entry=>entry.rollId),['exact','numbered']);
    assert.deepEqual(rollBatchEntries(row,operation,'Д11').map(entry=>entry.rollId),['prefix']);
  }
});

test('direct Box, Roll, Cutter, and Layout URLs serve the app without a redirect to the home URL', async ()=>{
  const assets={fetch:request=>new URL(request.url).pathname==='/' ? new Response('print app') : Response.redirect(url)};
  for (const section of ['/box','/roll','/box?stock=1','/roll?stock=1','/cutter','/cutter/','/layouts','/layouts/','/layouts?article=MT0012.A0318']) {
    const response=await worker.fetch(new Request(url+section),{ASSETS:assets});
    assert.equal(response.status,200);
    assert.equal(await response.text(),'print app');
  }
});

test('imports position state and existing receipts, preserves shop scope, and blocks unauthorized reads', async t=>{
  const h=host(t), data=snapshot();
  assert.equal((await h.call('/api/printing-import',{action:'verify'})).status,404);
  assert.equal((await h.login('box')).status,503);
  const ready=await transferPrinting(data,h.admin);
  assert.equal(ready.counts.positions,2);
  assert.equal(ready.counts.receipts,1);
  assert.equal((await transferPrinting(data,h.admin)).counts.receipts,1);
  const login=await h.login('box');
  assert.equal(login.status,200);
  assert.equal((await h.call(list+'roll',null,use(login.cookie))).status,401);
  const detail=await h.call(list+'box&supply='+encodeURIComponent(boxSupply),null,use(login.cookie));
  assert.equal(detail.value.rows[0].name,'Карточка магазина 2');
  assert.equal(detail.value.rows[0].extension,'DTF');
  const replay=await h.call(write,{department:'box',supplyId:boxSupply,command:'work',items:[data.old[1]]},use(login.cookie));
  assert.equal(replay.value.results[0].repeated,true);
  assert.equal((await h.call(list+'box&journal=1',null,use(login.cookie))).value.work.length,1);
});

test('the office database binding serves the queue and confirms a journal write exactly once', async t=>{
  const h=host(t,{officeDatabase:true});
  await transferPrinting(snapshot(),h.admin);
  const access=use((await h.login('box')).cookie);
  const operation={department:'box',supplyId:boxSupply,command:'work',items:[{
    rowId:'a',requestId:randomUUID(),action:'print',employeeId:'e1',unit:'sheets',quantity:1,fingerprint:hash,
  }]};
  assert.equal((await h.call(write,operation,access)).value.results[0].ok,true);
  assert.equal((await h.call(write,operation,access)).value.results[0].repeated,true);
  assert.equal((await h.call(list+'box',null,access)).value.supplies[0].progress.printed,1);
  assert.equal((await h.call(list+'box&journal=1',null,access)).value.work.length,2);
});

test('printing journal pages exact facts, searches archived work, and uses Moscow dates', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const route=list+'box&journal=page';
  const retired='fixture-workspace-box-0001:99';
  h.sql.prepare("INSERT INTO printing_supplies(id,name,department,status,sort_order,market,retired) VALUES (?,'Архивная поставка','box','completed',9,'WB',1)").run(retired);
  const insert=h.sql.prepare(`INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
    VALUES (?,?,?,?,'{}','{}',?,?)`);
  const stamp='2026-11-20T13:00:00.000Z';
  const facts=Array.from({length:7},(_,i)=>({article:'SKU-'+i,employee:'Печатник',operation:'print',quantity:1,unit:'pieces'}));
  const special={article:'РЁ-42',employee:'ПЁТР ПЕЧАТНИК',operation:'cut',quantity:2,unit:'pieces',area:0.01};
  for (let i=0;i<15;i++) insert.run('batch-'+i,boxSupply,hash,stamp,JSON.stringify(facts),'native');
  for (const [id,supply,recordedAt] of [
    ['before',retired,'2026-11-18T20:59:59.999Z'],
    ['at-start',retired,'2026-11-18T21:00:00.000Z'],
    ['at-end',retired,'2026-11-19T20:59:59.999Z'],
    ['after',retired,'2026-11-19T21:00:00.000Z'],
    ['other-department',rollSupply,'2026-11-19T00:00:00.000Z'],
  ]) insert.run(id,supply,hash,recordedAt,JSON.stringify([special]),'sqlite-import');

  assert.equal((await h.call(route)).status,401);
  assert.equal((await h.call(route,null,roll)).status,401);
  const expected=(await h.call(list+'box&journal=1',null,box)).value.work;
  const first=await h.call(route,null,box);
  assert.equal(first.status,200);
  assert.equal(first.value.work.length,60);
  assert.ok(first.value.next);
  insert.run('new-same-time',boxSupply,hash,stamp,JSON.stringify(facts),'native');
  const rest=await h.call(route+'&before='+encodeURIComponent(first.value.next),null,box);
  assert.equal(rest.status,200);
  assert.deepEqual([...first.value.work,...rest.value.work],expected);
  assert.equal(rest.value.next,null);
  assert.equal((await h.call(route,null,box)).value.work[0].id,'new-same-time:0');

  const filters=new URLSearchParams({article:' рё-4 ',employee:'пётр',from:'2026-11-19',to:'2026-11-19'});
  const filtered=await h.call(route+'&'+filters,null,box);
  assert.equal(filtered.status,200);
  assert.deepEqual(filtered.value.work.map(row=>[row.id,row.supplyName,row.area]),[
    ['at-end:0','Архивная поставка',0.01],['at-start:0','Архивная поставка',0.01],
  ]);
  assert.equal(filtered.value.next,null);
  assert.equal((await h.call(route+'&from=2026-11-31',null,box)).status,400);
  assert.equal((await h.call(route+'&from=2026-12-01&to=2026-11-19',null,box)).status,400);
  assert.equal((await h.call(route+'&before=wrong',null,box)).status,400);
});

test('box intake journal resolves the exact supply row and aggregates confirmed assignments', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const route=list+'box&journal=intake&supply='+encodeURIComponent(boxSupply)+'&row=a';
  const insert=h.sql.prepare(`INSERT INTO printing_receipts(id,supply_id,fingerprint,recorded_at,payload,outcome,facts,commit_token)
    VALUES (?,?,?,?,?,'{}',?,'native')`);
  for (const [id,rowId,operation,employee,pieces] of [
    ['new-a','a','take','Печатник',3],['new-b','a','take','Другой',4],
    ['same-article','different-row','take','Другой',20],['printing','a','print','Другой',15],
  ]) insert.run(id,boxSupply,hash,at,JSON.stringify([boxSupply,{rowId,action:operation}]),
    JSON.stringify([{article:'SKU-A',operation,employee,pieces}]));
  assert.equal((await h.call(route)).status,401);
  assert.equal((await h.call(route,null,roll)).status,401);
  const response=await h.call(route,null,box);
  assert.equal(response.status,200);
  assert.deepEqual(response.value.intake,[{employee:'Печатник',pieces:5},{employee:'Другой',pieces:4}]);
  assert.equal((await h.call(list+'box&journal=intake&supply='+encodeURIComponent(boxSupply),null,box)).status,400);
});

test('ordinary Box intake and work are exclusive and cutting starts only after the full print plan', async t=>{
  const h=host(t);
  const data=snapshot();
  await transferPrinting(data,h.admin);
  const insert=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available) VALUES (?,?,0,?,?,?,?,?)`);
  const original=JSON.parse(data.parts.positions[0][0][3]);
  for (const [id,article,plan,taken,printed,cut] of [
    ['uv20','WI0009.A0143',20,0,0,0],
    ['uv10','NI0027.A6873',10,0,0,0],
    ['imported','SKU-IMPORTED-CUT',20,0,7,1],
    ['legacy','SKU-LEGACY',20,null,7,7],
    ['complete','SKU-FINISHED',20,0,20,20],
  ]) {
    const row={...original,id,article,machine:'УФ планшет',extension:'MU',plan,taken,printed,cut};
    insert.run(boxSupply,id,JSON.stringify(row),plan,printed,cut,printed-cut);
  }
  h.sql.prepare("UPDATE printing_positions SET payload=json_set(payload,'$.taken',0) WHERE supply_id=? AND row_id='a'").run(boxSupply);
  const {cookie}=await h.login('box');
  const readRows=async()=> (await h.call(list+'box&supply='+encodeURIComponent(boxSupply),null,use(cookie))).value.rows;
  const entry=(rows,id)=>rows.find(row=>row.id===id);
  const canPrint=row=>!boxWorkEntry(row,[],'print',true).error;
  const selected=async()=> (await readRows()).filter(canPrint).map(row=>row.id).sort();
  const send=async (rowId,action,quantity,unit='pieces')=>(await h.call(write,
    {department:'box',supplyId:boxSupply,command:'work',items:[{rowId,requestId:randomUUID(),action,quantity,
      unit,employeeId:'e1',fingerprint:hash}]},use(cookie))).value.results[0];

  const initial=await readRows();
  assert.equal(boxTakeBlockReason(entry(initial,'uv20'),[],true),'');
  assert.equal(boxTakeBlockReason(entry(initial,'uv10'),[],true),'');
  assert.deepEqual(await selected(),['a','legacy']);
  assert.deepEqual(['uv20','a','imported','legacy','complete'].map(id=>boxQueueStage(entry(initial,id))),
    ['take','take','work','work','completed']);
  assert.equal(boxWorkRemaining(entry(initial,'uv20'),[],'cut'),0);
  assert.equal(boxWorkRemaining(entry(initial,'imported'),[],'cut'),0);
  assert.equal(boxTakeBlockReason(entry(initial,'complete'),[],true),'План печати выполнен');
  assert.equal((await send('uv20','print',1)).error,'Сначала возьмите нужное количество в работу.');
  assert.equal((await send('uv10','cut',1)).notSaved,true);

  assert.equal((await send('uv20','take',7)).ok,true);
  assert.deepEqual(await selected(),['a','legacy','uv20']);
  assert.equal(boxQueueStage(entry(await readRows(),'uv20')),'work');
  assert.equal(boxWorkEntry(entry(await readRows(),'uv20'),[],'print',true).pieces,7);
  assert.equal(boxTakeBlockReason(entry(await readRows(),'uv20'),[],true),'');
  assert.equal((await send('uv20','print',8)).notSaved,true);
  assert.equal((await send('uv20','print',7)).ok,true);
  assert.equal((await send('uv20','print',1)).notSaved,true);
  assert.equal((await send('uv20','cut',7)).error,'Сначала напечатайте весь тираж артикула.');
  assert.equal((await send('imported','cut',6)).notSaved,true);
  assert.equal(entry(await readRows(),'imported').cut,1);
  assert.equal((await send('imported','take',20)).ok,true);
  assert.equal((await send('imported','print',13)).ok,true);
  assert.equal(boxWorkRemaining(entry(await readRows(),'imported'),[],'cut'),19);
  assert.equal((await send('imported','cut',19)).ok,true);
  assert.equal(boxQueueStage(entry(await readRows(),'imported')),'completed');
  assert.equal((await send('legacy','print',1)).ok,true);
  assert.equal((await send('a','print',1,'sheets')).ok,true);
  assert.deepEqual(await selected(),['legacy']);
});

test('one 100-piece Box job progresses from intake to final cutting without appearing in two phases', async t=>{
  const h=host(t);
  const data=snapshot();
  const [position]=data.parts.positions[0];
  const row={...JSON.parse(position[3]),article:'NC0005.A5939',plan:100,taken:0,printed:0,cut:0,
    machine:'XEROX',sheetsInProduct:1,multiplicity:1};
  position.splice(3,5,JSON.stringify(row),100,0,0,0);
  data.manifest.positions.chunks[0]=fingerprint(data.parts.positions[0]);
  data.manifestHash=fingerprint([data.snapshotId,data.capturedAt,data.catalogAt,data.manifest]);
  await transferPrinting(data,h.admin);
  const cookie=use((await h.login('box')).cookie);
  const read=async()=> (await h.call(list+'box&supply='+encodeURIComponent(boxSupply),null,cookie)).value.rows.find(r=>r.id===row.id);
  const send=async(action,quantity)=>(await h.call(write,{department:'box',supplyId:boxSupply,command:'work',
    items:[{rowId:row.id,requestId:randomUUID(),action,quantity,unit:'pieces',employeeId:'e1',fingerprint:hash}]},
  cookie)).value.results[0];
  const stage=async()=> {
    const current=await read();
    return [boxQueueStage(current),...['print','cut'].map(operation=>boxQueueWorkMatches(current,[],operation,true))];
  };
  assert.deepEqual(await stage(),['take',false,false]);
  assert.equal((await send('take',100)).ok,true);
  assert.deepEqual(await stage(),['work',true,false]);
  assert.equal((await send('print',40)).ok,true);
  assert.deepEqual(await stage(),['work',true,false]);
  assert.equal((await send('cut',1)).error,'Сначала напечатайте весь тираж артикула.');
  assert.equal((await send('print',60)).ok,true);
  assert.deepEqual(await stage(),['work',false,true]);
  assert.equal((await send('cut',65)).ok,true);
  assert.equal(boxWorkRemaining(await read(),[],'cut'),35);
  assert.equal((await send('cut',35)).ok,true);
  assert.deepEqual(await stage(),['completed',false,false]);
});

test('Box stocks expose and record printing only for the quantity already taken into work', async t=>{
  const h=host(t);
  const data=snapshot();
  await transferPrinting(data,h.admin);
  const batch='ritm-stock-11111111-1111-4111-8111-111111111111:2';
  const legacy='fixture-stock-box-warehouse:1';
  const supply=h.sql.prepare(`INSERT INTO printing_supplies
    (id,name,department,status,sort_order,market,kind,stock_destination)
    VALUES (?,?,'box','open',2,'OZON','stock','warehouse')`);
  supply.run(batch,'Запасы склад · Заявка №1');
  supply.run(legacy,'Запасы склад');
  const insert=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available) VALUES (?,?,0,?,?,?,?,?)`);
  const original=JSON.parse(data.parts.positions[0][0][3]);
  function add(id, rowId, taken, printed=0) {
    const row={...original,id:rowId,plan:6,taken,printed};
    insert.run(id, rowId, JSON.stringify(row), row.plan, printed, 0, printed);
  }
  add(batch,'fresh',0);
  add(batch,'another',0);
  add(batch,'unconfirmed',null);
  add(legacy,'historical',null,2);
  const {cookie}=await h.login('box');
  const send=(supplyId, items)=>h.call(write,{department:'box',supplyId,command:'work',
    items:items.map(([rowId,action,quantity])=>({rowId,requestId:randomUUID(),action,quantity,
      unit:'sheets',employeeId:'e1',fingerprint:hash})),
  },use(cookie));
  const summary=async()=> (await h.call(list+'box',null,use(cookie))).value.supplies.find(group=>group.id===batch);
  const detail=async()=> (await h.call(list+'box&supply='+encodeURIComponent(batch),null,use(cookie))).value;
  assert.equal((await summary()).progress.toTake,2);
  assert.equal((await summary()).progress.toPrint,0);
  const scope=boxStockScope(await summary());
  const initial=(await detail()).rows.find(row=>row.id==='fresh');
  assert.ok(boxWorkEntry(initial,[],'print',true,scope).error);
  assert.equal(boxWorkRemaining(initial,[{operation:'take',pieces:2}],'print',scope),2);
  const receiptCount=()=>h.sql.prepare('SELECT count(*) AS total FROM printing_receipts').get().total;
  const before=receiptCount();
  assert.equal((await send(batch,[['fresh','print',1]])).value.results[0].notSaved,true);
  assert.ok((await send(batch,[['fresh','print',1],['another','print',1],['unconfirmed','print',1]]))
    .value.results.every(result=>result.notSaved));
  assert.equal(receiptCount(),before);
  assert.equal((await send(batch,[['fresh','take',1]])).value.results[0].ok,true);
  assert.equal((await summary()).progress.toTake,1);
  assert.equal((await summary()).progress.toPrint,1);
  const partial=(await detail()).rows.find(row=>row.id==='fresh');
  assert.equal(boxWorkEntry(partial,[],'print',true,scope).pieces,2);
  assert.equal((await send(batch,[['fresh','print',2]])).value.results[0].notSaved,true);
  assert.equal((await send(batch,[['fresh','print',1]])).value.results[0].ok,true);
  assert.equal((await send(batch,[['fresh','print',1]])).value.results[0].notSaved,true);
  assert.equal((await summary()).progress.toPrint,0);
  assert.equal((await send(batch,[['fresh','cut',1]])).value.results[0].notSaved,true);
  assert.equal((await send(batch,[['fresh','take',2]])).value.results[0].ok,true);
  assert.equal((await send(batch,[['fresh','print',2]])).value.results[0].ok,true);
  assert.equal((await send(batch,[['fresh','cut',1]])).value.results[0].ok,true);
  assert.equal((await send(legacy,[['historical','cut',1]])).value.results[0].notSaved,true);
  const legacyPrint=(await send(legacy,[['historical','print',1]])).value.results[0];
  assert.equal(legacyPrint.ok,true);
  assert.equal(legacyPrint.totals.taken,null);
  h.sql.prepare("UPDATE printing_positions SET payload=json_set(payload,'$.taken',0) WHERE supply_id=?").run(boxSupply);
  assert.equal((await send(boxSupply,[['a','print',1]])).value.results[0].ok,true);
});

test('local stock batches with repeated articles stay separate in Printing and the cutter queue', async t=>{
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-print-stock-batches-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile});
  t.after(()=>{
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  await transferPrinting(snapshot(),h.admin);
  const oldRoll='fixture-warehouse-for-roll:1';
  const first='ritm-stock-11111111-1111-4111-8111-111111111111:1';
  const firstBox='ritm-stock-11111111-1111-4111-8111-111111111111:2';
  const second='ritm-stock-22222222-2222-4222-8222-222222222222:1';
  const secondBox='ritm-stock-22222222-2222-4222-8222-222222222222:2';
  const idsFor = department => department==='roll'
    ? [first,...(revision>=2 ? [second] : [])] : [firstBox,...(revision>=2 ? [secondBox] : [])];
  const rows = new Map([
    [oldRoll, {rawUid:'legacy-stock-row',article:'SKU-B',plan:5,printed:5,cut:5,rolls:[]}],
    [first, {rawUid:'first-stock-row',article:'SKU-B',plan:4,printed:0,cut:0,rolls:[],areaPerPiece:0.04}],
    [firstBox, {rawUid:'first-stock-box-row',article:'SKU-A',machine:'УФ',plan:6,taken:0,printed:0,cut:0,areaPerPiece:0.03}],
    [secondBox, {rawUid:'second-stock-box-row',article:'SKU-A',machine:'УФ',plan:8,taken:0,printed:0,cut:0,areaPerPiece:0.03}],
    [second, {rawUid:'second-stock-row',article:'SKU-B',plan:6,printed:0,cut:0,rolls:[],areaPerPiece:0.04}],
  ]);
  let stockMode='local';
  let revision=1;
  const firstCreated='2026-12-02T07:53:09.051Z';
  const secondCreated='2026-12-02T08:03:00.000Z';
  let backfillDate=false;
  const firstRevision=1_796_197_000_000;
  const stockRevision = id => id===first ? firstRevision+(revision===3 ? 2 : 0) :
    id===second || id===secondBox ? firstRevision+1 : id===firstBox ? firstRevision : undefined;
  const requestedDetails=[];
  const sync=createPrintingSync({dbFile,secret:hash,activatedAt:1,fetcher:async url=>{
    const query=new URL(url).searchParams;
    const department=query.get('department');
    const metadata={stale:false,sourceRevision:firstRevision+revision-1};
    if (!query.has('stock')) return Response.json({...metadata,supplies:[]});
    const detail=query.get('supply');
    const archived=revision===3 && detail===first;
    if (detail) {
      requestedDetails.push(detail);
      return Response.json({...metadata,stockMode,stockRevision:stockRevision(detail),id:detail,detailsAvailable:true,
        rows:rows.has(detail) && !archived ? [rows.get(detail)] : [],
        archivedUids:archived ? [rows.get(first).rawUid] : []});
    }
    const legacy=[
      {id:department==='roll' ? oldRoll : 'fixture-warehouse-for-box:1', name:'Запасы склад', destination:'warehouse'},
      {id:'fixture-urgent-for-'+department+':1', name:'Срочные 2 этаж', destination:'urgent'},
    ];
    const batches=idsFor(department).map(id=>({
      id,name:'Запасы склад · Заявка №'+(id===second || id===secondBox ? 2 : 1),destination:'warehouse',
      ...(id===second || id===secondBox ? {createdAt:secondCreated} : backfillDate ? {createdAt:firstCreated} : {}),
    }));
    return Response.json({...metadata,stockMode,supplies:[...legacy,...batches].map(group=>({
      ...group,kind:'stock',market:'OZON',department,stockRevision:stockRevision(group.id),
      count:rows.has(group.id) && !(revision===3 && group.id===first) ? 1 : 0,
    }))});
  }});
  assert.deepEqual((await sync()).stocks.roll.value,{deferred:false,changed:2});
  const [{cookie:rollCookie},{cookie:boxCookie},{cookie:cutterCookie}]=await Promise.all([
    h.login('roll'),h.login('box'),h.login('cutter'),
  ]);
  const boxDetail = async id => (await h.call(list+'box&supply='+encodeURIComponent(id),null,use(boxCookie))).value;
  const boxSummary = async () => (await h.call(list+'box',null,use(boxCookie))).value.supplies;
  const initialBox = (await boxDetail(firstBox)).rows[0];
  assert.equal(initialBox.taken,0);
  assert.equal(boxTakeBlockReason(initialBox,[],true),'');
  assert.equal((await boxSummary()).find(group=>group.id===firstBox).progress.toTake,1);
  assert.equal((await boxSummary()).find(group=>group.id===firstBox).createdAt,undefined);
  const taken = await h.call(write,{department:'box',supplyId:firstBox,command:'work',items:[{
    rowId:initialBox.id,requestId:randomUUID(),action:'take',unit:'pieces',employeeId:'e1',
    fingerprint:initialBox.fingerprint,quantity:initialBox.plan,
  }]},use(boxCookie));
  assert.equal(taken.status,200);
  assert.equal((await boxSummary()).find(group=>group.id===firstBox).progress.toTake,0);
  const savedBoxRows=() => h.sql.prepare('SELECT * FROM printing_positions WHERE supply_id=?').all(firstBox);
  const beforeDate= savedBoxRows();
  const beforeReceipts=h.sql.prepare('SELECT count(*) AS total FROM printing_receipts').get().total;
  backfillDate=true;
  requestedDetails.length=0;
  assert.deepEqual((await sync()).stocks.box.value,{deferred:false,changed:0});
  assert.deepEqual(requestedDetails,[]);
  assert.equal((await boxSummary()).find(group=>group.id===firstBox).createdAt,firstCreated);
  assert.equal((await boxDetail(firstBox)).createdAt,firstCreated);
  assert.deepEqual(savedBoxRows(),beforeDate);
  assert.equal(h.sql.prepare('SELECT count(*) AS total FROM printing_receipts').get().total,beforeReceipts);
  const rollDetail = async id => (await h.call(list+'roll&supply='+encodeURIComponent(id),null,use(rollCookie))).value;
  const send = (payload) => h.call(write,{
    department:'roll',supplyId:first,requestId:randomUUID(),...payload,
  },use(rollCookie));
  const initialRow=(await rollDetail(first)).rows[0];
  const created=await send({command:'create',items:[
    {rowId:initialRow.id,name:'д13',quantity:4,count:1,expectedPlan:4,expectedAllocated:0},
  ]});
  assert.equal(created.status,200);
  const [roll]=created.value.patches[0].rolls;
  const printed=await send({command:'work',operation:'print',items:[
    {rowId:initialRow.id,rollId:roll.id,quantity:4,expectedQuantity:4,expectedActual:0},
  ]});
  assert.equal(printed.status,200);
  revision=2;
  stockMode=undefined;
  assert.equal((await sync()).stocks.roll.status,'rejected');
  stockMode='local';
  requestedDetails.length=0;
  assert.deepEqual((await sync()).stocks.roll.value,{deferred:false,changed:1});
  assert.ok(requestedDetails.includes(second));
  assert.ok(requestedDetails.includes(secondBox));
  assert.ok(!requestedDetails.includes(first) && !requestedDetails.includes(firstBox));
  assert.deepEqual((await sync()).stocks.roll.value,{deferred:false,changed:0});
  const workspace=(await h.call(list+'roll',null,use(rollCookie))).value;
  assert.deepEqual(workspace.supplies.filter(group=>group.kind==='stock').slice(0,2).map(group=>group.id),[second,first]);
  const [legacy,one,two] = await Promise.all([oldRoll,first,second].map(rollDetail));
  assert.deepEqual([legacy,one,two].map(({rows:[row]})=>[row.article,row.plan,row.printed,row.cut]),[
    ['SKU-B',5,5,5],['SKU-B',4,4,0],['SKU-B',6,0,0],
  ]);
  const takenBox = (await boxDetail(firstBox)).rows[0];
  const freshBox = (await boxDetail(secondBox)).rows[0];
  assert.deepEqual([takenBox,freshBox].map(row=>[row.article,row.plan,row.taken]),[
    ['SKU-A',6,6],['SKU-A',8,0],
  ]);
  assert.notEqual(takenBox.id,freshBox.id);
  assert.equal(boxTakeBlockReason(takenBox,[],true),'Уже взято в работу');
  assert.equal(boxTakeBlockReason(freshBox,[],true),'');
  assert.deepEqual((await boxSummary()).filter(group=>[firstBox,secondBox].includes(group.id))
    .map(group=>[group.id,group.status,group.progress.toTake,group.createdAt]),
    [[secondBox,'open',1,secondCreated],[firstBox,'open',0,firstCreated]]);
  const ready=(await h.call(cutter,null,use(cutterCookie))).value.ready;
  assert.deepEqual(ready.map(group=>group.supplyId),[first]);
  assert.equal(ready[0].createdAt,firstCreated);
  const cutStock = (action,rolls) => h.call(cutterWork,{
    action,requestId:randomUUID(),rolls:rollSelection(rolls),
  },use(cutterCookie));
  assert.equal((await cutStock('take',ready)).status,200);
  const active=(await h.call(cutter,null,use(cutterCookie))).value.inProgress;
  const cutRequest={action:'cut',requestId:randomUUID(),rolls:rollSelection(active)};
  const cut=await h.call(cutterWork,cutRequest,use(cutterCookie));
  assert.equal(cut.status,200);
  assert.equal((await rollDetail(first)).rows[0].cut,4);
  const rollSummary=async()=> (await h.call(list+'roll',null,use(rollCookie))).value.supplies;
  const cutterFeed=async()=> (await h.call(cutter,null,use(cutterCookie))).value;
  const rollJournal=async()=> (await h.call(list+'roll&journal=1',null,use(rollCookie))).value.work;
  assert.equal((await rollSummary()).find(group=>group.id===first).status,'completed');
  assert.ok((await cutterFeed()).completed.some(roll=>roll.supplyId===first));
  const journalBefore=await rollJournal();
  assert.ok(journalBefore.some(fact=>fact.rollId===roll.id && fact.operation==='cut'));
  revision=3;
  assert.deepEqual((await sync()).stocks.roll.value,{deferred:false,changed:1});
  assert.equal((await rollDetail(first)).rows[0].stockArchived,true);
  assert.equal((await rollDetail(second)).rows[0].printed,0);
  assert.equal((await rollSummary()).find(group=>group.id===first).stockClosed,true);
  assert.ok(!(await cutterFeed()).completed.some(roll=>roll.supplyId===first));
  assert.ok(!(await cutterFeed()).supplies.some(group=>group.id===first));
  assert.deepEqual(await h.call(cutterWork,cutRequest,use(cutterCookie)),cut);
  assert.deepEqual(await rollJournal(),journalBefore);
});

async function verifyPrintingSupplyRetirement(t, source) {
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-print-retirement-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile});
  t.after(()=>{
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  await transferPrinting(snapshot(),h.admin);
  const boxId=source==='local' ? 'RITM_LOCAL_D1_BOX_PRINTING:101' : 'fixture-legacy-document-box:1';
  const rollId=source==='local' ? 'RITM_LOCAL_D1_ROLL_PRINTING:102' : 'fixture-legacy-document-roll:2';
  const addSupply=h.sql.prepare(`INSERT INTO printing_supplies(id,name,department,status,sort_order,market)
    SELECT ?,coalesce(?,name),department,status,sort_order,market FROM printing_supplies WHERE id=?`);
  const addRow=h.sql.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
    SELECT ?,row_id,sort_order,payload,plan,printed,cut,cut_available FROM printing_positions WHERE supply_id=?`);
  const name=source==='local' ? 'OZON Локальная поставка' : null;
  addSupply.run(boxId,name,boxSupply);
  addSupply.run(rollId,name,rollSupply);
  addRow.run(boxId,boxSupply);
  addRow.run(rollId,rollSupply);
  const roll={id:'roll-open',name:'д2',number:1,quantity:1,printed:1,cut:0};
  const completed={...roll,id:'roll-done',name:'д1',cut:1,cutAt:at};
  h.sql.prepare(`UPDATE printing_positions SET payload=json_set(payload,'$.rolls',json(?),'$.printed',2,'$.cut',1),
    printed=2,cut=1,cut_available=1 WHERE supply_id=?`).run(JSON.stringify([roll,completed]),rollId);
  h.sql.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(),boxId,hash,at,
    JSON.stringify([boxId,{rowId:'a'}]),'{}',
    JSON.stringify([{operation:'print',employee:'Печатник',article:'SKU-A',pieces:2,unit:'pieces',quantity:2,area:0.06}]),'recorded');
  const [box,rollLogin,cutterLogin]=await Promise.all([h.login('box'),h.login('roll'),h.login('cutter')]);
  const readDept=(dept,login)=>h.call(list+dept,null,use(login.cookie));
  const readCutter=async()=>(await h.call(cutter,null,use(cutterLogin.cookie))).value;
  const initialCutter=await readCutter();
  assert.equal(initialCutter.ready[0].supplyId,rollId);
  assert.equal(initialCutter.completed[0].supplyId,rollId);
  const kpi=await h.call(reports,null,reportAccess);
  assert.ok(kpi.value.work.some(row=>row.supplyId===boxId));
  const journal=async()=>(await h.call(list+'box&journal=1',null,use(box.cookie))).value.work;
  const journalBefore=await journal();
  let includeRetirements=false;
  let wrongDepartment=false;
  let activeOverlap=false;
  const sync=createPrintingSync({dbFile,secret:hash,activatedAt:1,fetcher:async url=>{
    const query=new URL(url).searchParams;
    if (query.has('stock')) return new Response(null,{status:409});
    const department=query.get('department');
    const id=department==='box'?boxId:rollId;
    return Response.json({stale:false,sourceRevision:10,supplies:activeOverlap ? [{id}] : [],
      ...(includeRetirements && {retiredSupplyIds:wrongDepartment && department==='box' ? [id,rollId] : [id]})});
  }});
  await sync();
  assert.ok((await readDept('box',box)).value.supplies.some(group=>group.id===boxId));
  includeRetirements=true;
  wrongDepartment=true;
  assert.equal((await sync()).box.status,'rejected');
  assert.ok((await readDept('box',box)).value.supplies.some(group=>group.id===boxId));
  wrongDepartment=false;
  activeOverlap=true;
  assert.equal((await sync()).box.status,'rejected');
  assert.ok((await readDept('box',box)).value.supplies.some(group=>group.id===boxId));
  activeOverlap=false;
  for (let attempt=0;attempt<2;attempt++) {
    const result=await sync();
    assert.equal(result.box.status,'fulfilled');
    assert.equal(result.roll.status,'fulfilled');
  }
  assert.deepEqual((await readDept('box',box)).value.supplies.map(group=>group.id),[boxSupply]);
  assert.deepEqual((await readDept('roll',rollLogin)).value.supplies.map(group=>group.id),[rollSupply]);
  assert.equal((await h.call(list+'box&supply='+encodeURIComponent(boxId),null,use(box.cookie))).status,404);
  assert.equal((await h.call(list+'roll&search=SKU-B',null,use(rollLogin.cookie))).value.hits.some(row=>row.supplyId===rollId),false);
  assert.deepEqual((await readCutter()).ready,[]);
  assert.deepEqual((await readCutter()).completed,[]);
  assert.equal((await h.call(cutterWork,{action:'take',requestId:randomUUID(),
    rolls:rollSelection(initialCutter.ready)},use(cutterLogin.cookie))).status,409);
  const stale={...snapshot().old[1],requestId:randomUUID()};
  assert.equal((await h.call(write,{department:'box',supplyId:boxId,command:'work',items:[stale]},use(box.cookie))).status,409);
  assert.deepEqual(await journal(),journalBefore);
  assert.deepEqual(await h.call(reports,null,reportAccess),kpi);
  assert.deepEqual({...h.sql.prepare('SELECT printed,cut FROM printing_positions WHERE supply_id=?').get(rollId)},{printed:2,cut:1});
}

test('confirmed local retirement hides Box and Roll tasks and blocks stale work without changing KPIs or journals', t=>
  verifyPrintingSupplyRetirement(t,'local'));

test('confirmed imported retirement hides the exact Box and Roll tasks including completed cutter rolls', t=>
  verifyPrintingSupplyRetirement(t,'imported'));

test('a removed printed position leaves the roll plan and cutter queue while its facts stay intact', async t=>{
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-position-retirement-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile});
  t.after(()=>{
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  await transferPrinting(snapshot({extraRoll:true}),h.admin);
  const target=h.sql.prepare('SELECT row_id,payload FROM printing_positions WHERE supply_id=? ORDER BY sort_order').get(rollSupply);
  const row=JSON.parse(target.payload);
  const roll={id:'retirement-roll',name:'п451',number:1,quantity:2,printed:2,cut:0};
  h.sql.prepare(`UPDATE printing_positions SET payload=json_set(payload,'$.rolls',json(?),'$.printed',2),
    printed=2,cut_available=2 WHERE supply_id=? AND row_id=?`).run(JSON.stringify([roll]),rollSupply,target.row_id);
  const cutters=use((await h.login('cutter')).cookie), printers=use((await h.login('roll')).cookie);
  const before=await h.call(cutter,null,cutters);
  assert.equal(before.value.ready[0].name,"п451");
  const record={department:'roll',supplyId:rollSupply,rowId:target.row_id,rawUid:row.rawUid || '',article:row.article};
  const sync=createPrintingSync({dbFile,secret:hash,activatedAt:1,fetcher:async url=>{
    const query=new URL(url).searchParams;
    if (query.has('stock')) return new Response(null,{status:409});
    return Response.json({stale:false,sourceRevision:10,supplies:[],
      ...(query.get('department')==='roll' && {retiredPositions:[record]})});
  }});
  assert.equal((await sync()).roll.status,'fulfilled');
  assert.equal((await sync()).roll.status,'fulfilled');
  const detail=await h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,printers);
  assert.equal(detail.value.rows.length,1);
  assert.ok(detail.value.rows.every(row=>row.id!==target.row_id));
  assert.deepEqual((await h.call(cutter,null,cutters)).value.ready,[]);
  assert.equal((await h.call(cutterWork,{action:'take',requestId:randomUUID(),
    rolls:rollSelection(before.value.ready)},cutters)).status,409);
  const preserved=h.sql.prepare('SELECT printed,cut,stock_archived FROM printing_positions WHERE supply_id=? AND row_id=?')
    .get(rollSupply,target.row_id);
  assert.deepEqual({...preserved},{printed:2,cut:0,stock_archived:1});
});

test('approved Box rows resume on the original retired supply without reopening other rows or departments', async t=>{
  const completed='fixture-archived-box-0004:4';
  const untouched='fixture-archived-box-0005:5';
  const boxRecovery={version:1,capturedAt:at,rows:[
    {supplyId:boxSupply,rowId:'1::recover-article',article:'SKU-RESUME'},
    {supplyId:boxSupply,rowId:'1::different-article',article:'SKU-EXPECTED'},
    {supplyId:completed,rowId:'4::finished-article',article:'SKU-FINISHED'},
    {supplyId:rollSupply,rowId:'2::still-hidden',article:'SKU-NOT-BOX'},
  ]};
  const h=host(t,{boxRecovery});
  const data=snapshot();
  await transferPrinting(data,h.admin);
  const addSupply=h.sql.prepare(`INSERT INTO printing_supplies(id,name,department,status,sort_order,market,retired)
    VALUES(?,?,'box',?,3,'OZON',1)`);
  addSupply.run(completed,'Завершённый Бокс','completed');
  addSupply.run(untouched,'Скрытый Бокс','open');
  h.sql.prepare('UPDATE printing_supplies SET retired=1 WHERE id IN (?,?)').run(boxSupply,rollSupply);
  const insert=h.sql.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
    VALUES (?,?,4,?,4,?,?,?)`);
  const sample=JSON.parse(data.parts.positions[0][0][3]);
  function add(id,rowId,article,printed=1,cut=0) {
    const row={...sample,id:rowId,article,extension:'U3',plan:4,multiplicity:1,taken:4,printed,cut};
    insert.run(id,rowId,JSON.stringify(row),printed,cut,printed-cut);
  }
  add(boxSupply,'1::recover-article','SKU-RESUME');
  add(boxSupply,'1::different-article','SKU-SIBLING');
  add(completed,'4::finished-article','SKU-FINISHED',4,4);
  add(untouched,'5::retired-article','SKU-RETIRED');
  add(rollSupply,'2::still-hidden','SKU-NOT-BOX');

  const box=use((await h.login('box')).cookie);
  const roll=use((await h.login('roll')).cookie);
  const boxRoute=list+'box&supply='+encodeURIComponent(boxSupply);
  const summary=await h.call(list+'box',null,box);
  assert.deepEqual(summary.value.supplies.map(group=>[group.id,group.status,group.count]),[[boxSupply,'open',1],[completed,'completed',1]]);
  assert.deepEqual((await h.call(boxRoute,null,box)).value.rows.map(row=>[row.id,row.printed,row.cut]),[['1::recover-article',1,0]]);
  assert.deepEqual((await h.call(list+'box&search=SKU-RESUME',null,box)).value.hits.map(row=>row.rowId),['1::recover-article']);
  assert.equal((await h.call(list+'box&search=SKU-SIBLING',null,box)).value.total,0);
  assert.equal((await h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,roll)).status,404);

  const send=(supplyId,rowId)=>h.call(write,{department:'box',supplyId,command:'work',items:[{
    rowId,requestId:randomUUID(),action:'print',quantity:1,unit:'sheets',employeeId:'e1',fingerprint:hash,
  }]},box);
  const blocked=await send(boxSupply,'1::different-article');
  assert.notEqual(blocked.value.results?.[0]?.ok,true);
  const saved=await send(boxSupply,'1::recover-article');
  assert.equal(saved.value.results?.[0]?.ok,true,JSON.stringify(saved.value));
  assert.notEqual((await send(completed,'4::finished-article')).value.results?.[0]?.ok,true);
  assert.equal((await h.call(boxRoute,null,box)).value.rows[0].printed,2);
  assert.equal(h.sql.prepare('SELECT printed FROM printing_positions WHERE supply_id=? AND row_id=?').get(boxSupply,'1::different-article').printed,1);
  assert.equal(h.sql.prepare('SELECT retired FROM printing_supplies WHERE id=?').get(boxSupply).retired,1);
  assert.equal(h.sql.prepare('SELECT count(*) AS n FROM printing_receipts').get().n,2);
});

test('fully printed imported roll supplies appear as completed even with an unconfirmed source status', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  h.sql.prepare("UPDATE printing_supplies SET status='unknown' WHERE id=?").run(rollSupply);
  const setPrinted=h.sql.prepare(`UPDATE printing_positions
    SET printed=?,payload=json_set(payload,'$.printed',?) WHERE supply_id=? AND row_id=?`);
  setPrinted.run(2,2,rollSupply,'b');
  setPrinted.run(null,null,rollSupply,'c');
  const {cookie}=await h.login('roll');
  const summary=async()=> (await h.call(list+'roll',null,use(cookie))).value.supplies[0];
  assert.equal((await summary()).status,'unknown');

  setPrinted.run(3,3,rollSupply,'c');
  const printed=await summary();
  assert.equal(printed.status,'completed');
  assert.deepEqual([printed.progress.printed,printed.progress.total,printed.progress.cut],[2,2,0]);
  const detail=await h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,use(cookie));
  assert.equal(detail.value.writeReady,false);
  assert.equal(h.sql.prepare('SELECT status FROM printing_supplies WHERE id=?').get(rollSupply).status,'unknown');
});

test('roll sizes group equivalent separators without mixing units or orientation', ()=>{
  assert.equal(rollSizeLabel(' 40х60 мм '),'40 × 60 мм');
  assert.equal(rollSizeLabel('40 X 60  мм'),rollSizeLabel('40×60 мм'));
  assert.notEqual(rollSizeLabel('40×60 мм'),rollSizeLabel('40×60 см'));
  assert.notEqual(rollSizeLabel('40×60 мм'),rollSizeLabel('60×40 мм'));
  assert.equal(rollSizeLabel(undefined),'');
});

test('multiple sizes combine with machine, layout and extension and scope bulk selection', ()=>{
  const rows = [
    {id:'a',size:'40х60 мм',machine:'УФ',layout:'available',extension:'PDF'},
    {id:'b',size:'75×100 мм',machine:'УФ',layout:'available',extension:'PDF'},
    {id:'c',size:'75 X 100 мм',machine:'Латекс',layout:'available',extension:'PDF'},
    {id:'d',size:'40×60 мм',machine:'УФ',layout:'missing',extension:'PDF'},
    {id:'e',size:'40×60 мм',machine:'УФ',layout:'available',extension:'TIFF'},
    {id:'f',size:'100×200 мм',machine:'УФ',layout:'available',extension:'PDF'},
    {id:'g',machine:'УФ',layout:'available',extension:'PDF'},
  ];
  const groups = [
    ['size','Размеры',row=>rollSizeLabel(row.size)],
    ['machine','Станок',row=>row.machine],['layout','Макет',row=>row.layout],
    ['extension','Расширение',row=>row.extension],
  ];
  const indexed = buildJobFilterIndex(rows,groups);
  assert.deepEqual(indexed.options.size,['40 × 60 мм','75 × 100 мм','100 × 200 мм']);
  const filters={size:['40 × 60 мм','75 × 100 мм'],machine:['УФ'],layout:['available'],extension:['PDF']};
  const matching = filterJobRows(indexed,filters,()=>true);
  assert.deepEqual(matching.map(row=>row.id),['a','b']);
  assert.deepEqual(filterJobRows(indexed,{...filters,size:['75 × 100 мм']},()=>true).map(row=>row.id),['b']);
  assert.deepEqual(filterJobRows(indexed,filters,row=>row.id!=='a').map(row=>row.id),['b']);
  assert.deepEqual(filterJobRows(indexed,{},()=>true),rows);
  const refreshed = buildJobFilterIndex(rows.slice(2),groups);
  assert.deepEqual(filterJobRows(refreshed,{...filters,size:['75 × 100 мм']},()=>true),[]);
  assert.deepEqual(selectedJobRows(matching,new Set(rows.map(row=>row.id)),new Set(['a','c','f'])).map(row=>row.id),['a']);
});

test('catalog upgrade refreshes sizes and keeps the existing market and store scope', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const route=list+'roll&supply='+encodeURIComponent(rollSupply);
  assert.equal((await h.call(route,null,use(cookie))).value.rows[0].size,undefined);

  const position=h.sql.prepare('SELECT payload FROM printing_positions WHERE supply_id=? AND row_id=?');
  const stored=JSON.parse(position.get(rollSupply,'b').payload);
  h.sql.prepare('UPDATE printing_positions SET payload=? WHERE supply_id=? AND row_id=?')
    .run(JSON.stringify({...stored,catalogStore:'2'}),rollSupply,'b');
  h.sql.prepare('UPDATE printing_catalog_sync SET page=7,updated_at=? WHERE singleton=1')
    .run(new Date().toISOString());

  const cards=[
    ['b-1','SKU-B','1','90×100 мм'],['b-2','SKU-B','2',' 40х60 мм '],
    ['c-1','SKU-C','1','10×20 мм'],['c-2','SKU-C','2','30×40 мм'],
  ].map(([id,sku,store,size])=>({id,sku,store,size,market:'OZON',importId:'fixture-catalog'}));
  const pages=[];
  t.mock.method(globalThis,'fetch',async url=>{
    const target=new URL(url);
    if (target.pathname==='/api/access/collector') {
      return new Response(null,{headers:{'set-cookie':'__Host-av2-workplace=fixture; Secure; Path=/'}});
    }
    assert.equal(target.pathname,'/api/catalog');
    pages.push(target.searchParams.get('page'));
    return Response.json({active:{id:'fixture-catalog'},page:0,total:cards.length,items:cards});
  });
  const jobs=[];
  const state=await refreshCatalog(binding(h.sql),'f'.repeat(64),false,{waitUntil:job=>jobs.push(job)});
  assert.equal(state.refreshing,true);
  await Promise.all(jobs);
  assert.deepEqual(pages,['0']);
  assert.equal(h.sql.prepare('SELECT format_version FROM printing_catalog_sync').get().format_version,2);

  const result=await h.call(route,null,use(cookie));
  assert.equal(result.status,200);
  assert.deepEqual(result.value.rows.map(({id,size})=>[id,size]),[['b','40х60 мм'],['c',undefined]]);
});

test('stock and reconciled supply sizes take precedence over a stale catalog card', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const readRows=async()=> (await h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,use(cookie))).value.rows;
  h.sql.prepare("UPDATE printing_supplies SET kind='stock',stock_destination='warehouse' WHERE id=?").run(rollSupply);
  h.sql.prepare("UPDATE printing_positions SET payload=json_set(payload,'$.size','100 × 30','$.areaPerPiece',0.3) WHERE row_id='b'").run();
  const cache=h.sql.prepare("INSERT INTO printing_catalog_cards(id,market,sku,sku_key,store,name,extension,photo,photo_id,import_id,size) VALUES(?, 'OZON', ?, ?, '1','', '', '', '', 'catalog-v1', ?)");
  cache.run('stale','SKU-B(OZ)','SKU-B','100x20');
  cache.run('fallback','SKU-C(OZ)','SKU-C','60x30');
  assert.deepEqual((await readRows()).map(({id,size})=>[id,size]),[['b','100 × 30'],['c','60x30']]);
  h.sql.prepare("UPDATE printing_supplies SET kind='supply',stock_destination=NULL WHERE id=?").run(rollSupply);
  assert.deepEqual((await readRows()).map(({id,size})=>[id,size]),[['b','100x20'],['c','60x30']]);
  h.sql.prepare("UPDATE printing_positions SET printed=1,payload=json_set(payload,'$.printed',1) WHERE row_id='b'").run();
  assert.deepEqual((await readRows()).map(({id,size})=>[id,size]),[['b','100 × 30'],['c','60x30']]);
  h.sql.prepare("UPDATE printing_positions SET printed=0,payload=json_set(payload,'$.printed',0,'$.supplyGeometryFromCatalog',json('true')) WHERE row_id='b'").run();
  assert.deepEqual((await readRows()).map(({id,size})=>[id,size]),[['b','100 × 30'],['c','60x30']]);
});

test('catalog retry remains pending during backoff and resumes after a temporary upstream error', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const jobs=[], log=[];
  const ctx={waitUntil:job=>jobs.push(job)};
  const db=binding(h.sql);
  let unavailable=true, calls=0;
  t.mock.method(console,'error',(...args)=>log.push(args));
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    calls++;
    assert.equal(init.redirect,'manual');
    const path=new URL(url).pathname;
    if (path==='/api/access/collector') {
      return unavailable ? new Response(null,{status:503}) :
        new Response(null,{headers:{'set-cookie':'__Host-av2-workplace=fixture; Secure; Path=/'}});
    }
    assert.equal(path,'/api/catalog');
    return Response.json({active:{id:'fixture-catalog'},page:0,total:1,
      items:[{id:'sku-b',sku:'SKU-B',store:'2',market:'OZON',importId:'fixture-catalog',size:'40×60 мм'}]});
  });

  const token='b'.repeat(64);
  assert.equal((await refreshCatalog(db,token,false,ctx)).refreshing,true);
  await Promise.all(jobs.splice(0));
  assert.deepEqual(log,[['Printing catalog sync paused',{stage:'collector_http',status:503}]]);
  const paused=await refreshCatalog(db,token,false,ctx);
  assert.equal(paused.refreshing,true);
  assert.ok(paused.retryAfterMs>0 && paused.retryAfterMs<=30_000);
  assert.equal(jobs.length,0);
  assert.equal(calls,1);

  unavailable=false;
  h.sql.prepare('UPDATE printing_catalog_sync SET retry_at=0 WHERE singleton=1').run();
  assert.equal((await refreshCatalog(db,token,false,ctx)).refreshing,true);
  await Promise.all(jobs.splice(0));
  assert.equal(h.sql.prepare('SELECT size FROM printing_catalog_cards WHERE sku_key=?').get('SKU-B').size,'40×60 мм');
  assert.equal((await refreshCatalog(db,token,false,ctx)).refreshing,false);
});

test('the verified layout registry decorates Roll detail, previews and search without changing saved work', async t=>{
  const layoutRegistry=JSON.stringify({version:1,capturedAt:at,articles:['  SKU-É ','SKU-ALIAS','SKU-PRESENT']});
  const h=host(t,{layoutRegistry});
  await transferPrinting(snapshot(true),h.admin);
  const roll=use((await h.login('roll')).cookie);
  const box=use((await h.login('box')).cookie);
  const setRow=h.sql.prepare("UPDATE printing_positions SET payload=json_patch(payload,?) WHERE supply_id=? AND row_id=?");
  setRow.run(JSON.stringify({article:'  sku-e\u0301  ',layout:'unknown'}),rollSupply,'b');
  setRow.run(JSON.stringify({layout:'available'}),rollSupply,'c');
  const addRollPosition=h.sql.prepare(`INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut)
    VALUES (?,?,?, ?,1,0,0)`);
  const cases=[
    ['new','SKU-PRESENT','unknown',undefined,'available'],
    ['newly-available','SKU-PRESENT','missing',undefined,'available'],
    ['not-registered','SKU-D','unknown',undefined,'missing'],
    ['alias','SKU-ALIAS(OZ)','unknown',undefined,'unknown'],
    ['direct-link','SKU-LINK','missing','https://fixture.layout.test/print','available'],
    ['saved-missing','SKU-OLD','missing',undefined,'missing'],
  ];
  cases.forEach(([id,article,layout,layoutUrl],i)=>addRollPosition.run(rollSupply,id,i+2,
    JSON.stringify({id,article,layout,layoutUrl,plan:1,printed:0,cut:0,rolls:[]})));
  const afterSeed=h.sql.prepare('SELECT * FROM printing_positions ORDER BY supply_id,row_id').all();
  const workBefore=h.sql.prepare('SELECT * FROM printing_receipts').all();
  const route=list+'roll&supply='+encodeURIComponent(rollSupply);
  for (const suffix of ['', '&preview=1']) {
    const result=await h.call(route+suffix,null,roll);
    assert.equal(result.status,200);
    assert.deepEqual(result.value.rows.map(row=>[row.id,row.layout]),[
      ['b','available'],['c','available'],...cases.map(([id,,,,expected])=>[id,expected]),
    ]);
    assert.equal(result.value.rows.find(row=>row.id==='direct-link').layoutUrl,'https://fixture.layout.test/print');
  }
  const search=await h.call(list+'roll&search=SKU-D',null,roll);
  assert.equal(search.value.hits.find(hit=>hit.rowId==='not-registered').layout,'missing');
  const legacyBox=await h.call(list+'box&supply='+encodeURIComponent(boxSupply),null,box);
  assert.equal(legacyBox.value.rows[0].layout,undefined);
  assert.deepEqual(h.sql.prepare('SELECT * FROM printing_positions ORDER BY supply_id,row_id').all(),afterSeed);
  assert.deepEqual(h.sql.prepare('SELECT * FROM printing_receipts').all(),workBefore);

  const invalid=host(t,{layoutRegistry:JSON.stringify({version:1,capturedAt:at,articles:[]})});
  await transferPrinting(snapshot(),invalid.admin);
  const invalidRoll=use((await invalid.login('roll')).cookie);
  assert.equal((await invalid.call(route,null,invalidRoll)).value.rows[0].layout,undefined);
});

test('article search shows current progress from other supplies in the signed-in department', async t=>{
  const h=host(t), data=snapshot();
  const otherBox='fixture-workspace-box-0002:3';
  const otherRoll='fixture-workspace-roll-002:4';
  const boxRow={...JSON.parse(data.parts.positions[0][0][3]),name:'Стикеры для блокнота',plan:12,taken:12,printed:8,cut:4};
  data.parts.supplies[0].push([otherBox,'OZON Другая поставка','box','open',2,'OZON']);
  data.parts.positions[0].push([otherBox,boxRow.id,0,JSON.stringify(boxRow),12,8,4,4]);
  const roll=data.parts.positions[0][1];
  const rollRow={...JSON.parse(roll[3]),article:'SKU-A'};
  roll[3]=JSON.stringify(rollRow);
  data.parts.supplies[0].push([otherRoll,'OZON Другие рулоны','roll','open',3,'OZON']);
  const confirmedRoll={...rollRow,plan:12,printed:9,cut:4,extension:'PDF',rolls:[{id:'roll-1',name:'д1',quantity:5,printed:5,cut:4}]};
  const unknownRoll={...confirmedRoll,id:'unconfirmed',rolls:[]};
  data.parts.positions[0].push([otherRoll,confirmedRoll.id,0,JSON.stringify(confirmedRoll),12,9,4,1],
    [otherRoll,unknownRoll.id,1,JSON.stringify(unknownRoll),12,9,4,null]);
  for (const kind of ['supplies','positions']) {
    data.manifest[kind]={count:data.parts[kind][0].length,chunks:[fingerprint(data.parts[kind][0])]};
  }
  data.manifestHash=fingerprint([data.snapshotId,data.capturedAt,data.catalogAt,data.manifest]);
  await transferPrinting(data,h.admin);
  const {cookie}=await h.login('box');
  const search=list+'box&supply='+encodeURIComponent(boxSupply)+'&search=';
  assert.equal((await h.call(search+'sku-a')).status,401);
  const initial=await h.call(search+'sku-a',null,use(cookie));
  assert.equal(initial.status,200);
  assert.deepEqual(initial.value,{
    hits:[{supplyId:otherBox,supplyName:'OZON Другая поставка',rowId:boxRow.id,article:'SKU-A',
      name:boxRow.name,plan:12,printed:8,cut:4,cutAvailable:0,taken:12,machine:'XEROX',extension:'DTF'}],total:1,
  });
  assert.equal((await h.call(search+encodeURIComponent('БЛОКНОТА'),null,use(cookie))).value.hits[0].supplyId,otherBox);
  const intakeBox='fixture-workspace-box-0003:5';
  h.sql.prepare("INSERT INTO printing_supplies(id,name,department,status,sort_order,market) VALUES(?,?,'box','open',4,'OZON')")
    .run(intakeBox,'OZON Третья поставка');
  h.sql.prepare("INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available) VALUES(?,?,0,?,12,0,0,0)")
    .run(intakeBox,boxRow.id,JSON.stringify({...boxRow,taken:0,printed:0,cut:0}));
  const searchStage=async (stage,operation)=>(await h.call(search+'sku-a&'+new URLSearchParams({
    boxStage:stage,...(operation && {boxOperation:operation}),
  }),null,use(cookie))).value.hits.map(hit=>hit.supplyId);
  assert.deepEqual(await searchStage('take'),[intakeBox]);
  assert.deepEqual(await searchStage('work','print'),[otherBox]);
  assert.deepEqual(await searchStage('work','cut'),[]);
  const send=async (supplyId,action,quantity)=>(await h.call(write,{department:'box',supplyId,command:'work',
    items:[{rowId:boxRow.id,requestId:randomUUID(),action,quantity,employeeId:'e1',unit:'sheets',fingerprint:hash}]},
  use(cookie))).value.results[0];
  assert.equal((await send(intakeBox,'take',1)).ok,true);
  assert.deepEqual(await searchStage('take'),[]);
  assert.deepEqual(await searchStage('work','print'),[otherBox,intakeBox]);
  assert.deepEqual(await searchStage('work','cut'),[]);
  assert.equal((await send(otherBox,'cut',1)).notSaved,true);
  assert.equal((await send(otherBox,'print',2)).ok,true);
  assert.deepEqual(await searchStage('work','print'),[intakeBox]);
  assert.deepEqual(await searchStage('work','cut'),[otherBox]);
  assert.equal((await send(otherBox,'cut',1)).ok,true);
  const updated=(await h.call(search+'sku-a',null,use(cookie))).value.hits[0];
  assert.equal(updated.cut,6);
  assert.equal(updated.cutAvailable,6);

  const rollLogin=await h.login('roll');
  const rollSearch=await h.call(list+'roll&supply='+encodeURIComponent(rollSupply)+'&search=sku-a',null,use(rollLogin.cookie));
  assert.equal(rollSearch.status,200);
  assert.deepEqual(rollSearch.value.hits.map(hit=>[hit.supplyId,hit.cutAvailable]),[[otherRoll,1],[otherRoll,null]]);
  assert.deepEqual(rollSearch.value.hits.map(hit=>hit.extension),['PDF','PDF']);
});

test('sorting Box articles uses natural numbers and preserves source order for equivalent articles', ()=>{
  const rows=[
    {id:'b',article:'BS0001.A0002'},
    {id:'ten',article:'AS0001.A0010'},
    {id:'two',article:'as0001.a0002'},
    {id:'repeat',article:'AS0001.A0002'},
  ];
  const sorted=sortJobRowsByArticle(rows);
  assert.deepEqual(sorted.map(row=>row.id),['two','repeat','ten','b']);
  assert.deepEqual(rows.map(row=>row.id),['b','ten','two','repeat']);
});

test('Box selection copies the selected operation amounts as spreadsheet columns in pieces', ()=>{
  const xerox = {id:'a',article:'SKU-A',machine:'Xerox',plan:30,taken:0,printed:0,sheetsInProduct:1,multiplicity:3};
  const other = {id:'b',article:'SKU-B',machine:'Laser',plan:1500,taken:230,printed:50,cut:24};
  assert.deepEqual(boxSelectionText([other,xerox],row=>takeEntry(row,[],row.id==='a'
    ? {quantity:'2',unit:'sheets'} : undefined)),{text:'SKU-B\t1270\nSKU-A\t6'});
  assert.match(boxSelectionText([other],row=>boxWorkEntry(row,[],'cut',false)).error,/SKU-B/u);
  assert.deepEqual(boxSelectionText([{...other,printed:1500}],row=>boxWorkEntry(row,[],'cut',false)),{text:'SKU-B\t1476'});
  assert.match(boxSelectionText([xerox],row=>takeEntry(row,[],{quantity:'99'})).error,/SKU-A.*доступный остаток/u);
});

test('atomic Box write retries cannot exceed the plan or duplicate an existing receipt', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const {cookie}=await h.login('box');
  function print(requestId) {
    return h.call(write,{department:'box',supplyId:boxSupply,command:'work',
      items:[{rowId:'a',requestId,action:'print',employeeId:'e1',unit:'sheets',quantity:1,fingerprint:hash}]},use(cookie));
  }
  const first=randomUUID(),second=randomUUID();
  const results=await Promise.all([print(first),print(second)]);
  assert.equal(results.filter(result=>result.value.results[0].ok).length,1);
  const selected=results[0].value.results[0].ok?first:second;
  assert.equal((await print(selected)).value.results[0].repeated,true);
  const summary=await h.call(list+'box',null,use(cookie));
  assert.equal(summary.value.supplies[0].progress.printed,1);
  const journal=(await h.call(list+'box&journal=1',null,use(cookie))).value.work;
  assert.equal(journal.length,2);
  assert.equal(journal[0].area,0.06);
  assert.equal(journal[0].sheets,1);
  assert.equal((await h.call(reports)).status,404);
  h.sql.prepare("UPDATE printing_positions SET payload=json_set(payload,'$.areaPerPiece',0.36) WHERE supply_id=?").run(boxSupply);
  const month=new Date(Date.now()+3*3600_000).toISOString().slice(0,7);
  const currentReport='/api/reporting/printing-work?month='+month;
  const report=await h.call(currentReport,null,reportAccess);
  assert.equal(report.status,200);
  assert.deepEqual(report.value.work.map(({id,rowId,pieces,sheets,area,employee})=>({id,rowId,pieces,sheets,area,employee})),[
    {id:selected+':0',rowId:'a',pieces:2,sheets:1,area:0.06,employee:'Печатник'},
  ]);
  const resume=await h.call(currentReport+'&after='+report.value.next,null,reportAccess);
  assert.deepEqual(resume.value.work,[]);
});

test('the report cursor handles a receipt split across pages and excludes imported copies', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const uuid=randomUUID();
  const facts=Array.from({length:251},()=>({operation:'cut',employee:'Иван',article:'SKU-B',pieces:1,sheets:null,area:0.04}));
  const insert=h.sql.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?,?,?,?)');
  insert.run(randomUUID(),rollSupply,hash,at,'[]','{}',JSON.stringify(facts),'sqlite-import');
  insert.run(uuid,rollSupply,hash,at,JSON.stringify([rollSupply,'work-many','cut',facts.map(()=>({rowId:'b'}))]),'{}',JSON.stringify(facts),'test-commit');
  insert.run(randomUUID(),rollSupply,hash,'2026-11-30T21:00:00.000Z','[]','{}',JSON.stringify(facts.slice(0,1)),'test-commit');
  const page=await h.call(reports,null,reportAccess);
  assert.equal(page.status,200);
  assert.equal(page.value.complete,false);
  assert.equal(page.value.work.length,250);
  assert.deepEqual(page.value.work.map(x=>x.id),facts.slice(0,250).map((_,i)=>uuid+':'+i));
  assert.equal(page.value.work[249].rowId,'b');
  insert.run(randomUUID(),rollSupply,hash,at,'[]','{}',JSON.stringify(facts.slice(0,1)),'test-commit');
  const last=await h.call(reports+'&after='+page.value.next+'&through='+page.value.through,null,reportAccess);
  assert.equal(last.status,200);
  assert.equal(last.value.complete,true);
  assert.deepEqual(last.value.work.map(x=>x.id),[uuid+':250']);
});

test('a fully printed Box item cannot be taken again and can still be cut', async t=>{
  const h=host(t), data=snapshot();
  const position=data.parts.positions[0][0];
  const row={...JSON.parse(position[3]),taken:1};
  position[3]=JSON.stringify(row);
  data.manifest.positions.chunks[0]=fingerprint(data.parts.positions[0]);
  data.manifestHash=fingerprint([data.snapshotId,data.capturedAt,data.catalogAt,data.manifest]);
  await transferPrinting(data,h.admin);
  const {cookie}=await h.login('box');
  const processItem=(action,unit)=>h.call(write,{department:'box',supplyId:boxSupply,command:'work',
    items:[{rowId:row.id,requestId:randomUUID(),action,unit,employeeId:'e1',fingerprint:hash,quantity:1}]},use(cookie));
  assert.equal(boxTakeBlockReason(row,[],true),'');
  assert.equal((await processItem('print','sheets')).value.results[0].ok,true);
  const detail=await h.call(list+'box&supply='+encodeURIComponent(boxSupply),null,use(cookie));
  assert.equal(boxTakeBlockReason(detail.value.rows[0],[],true),'План печати выполнен');
  assert.equal((await processItem('take','pieces')).value.results[0].ok,false);
  assert.equal((await processItem('cut','sheets')).value.results[0].ok,true);
});

test('Box selection keeps whole pieces that are smaller than a Xerox sheet', ()=>{
  const row={machine:'XEROX',plan:10,printed:9,cut:0,fingerprint:hash,sheetsInProduct:3,multiplicity:4};
  assert.deepEqual(boxWorkEntry(row,[],'print',true),{quantity:1,unit:'pieces',pieces:1});
});

test('Box corrections reopen completed work, preserve history and reject stale totals', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const {cookie}=await h.login('box');
  const send=(command,items,requestId)=>h.call(write,{department:'box',supplyId:boxSupply,command,items,requestId},use(cookie));
  const record=action=>send('work',[{rowId:'a',requestId:randomUUID(),action,unit:'sheets',employeeId:'e1',fingerprint:hash,quantity:1}]);
  const feed=list+'box&supply='+encodeURIComponent(boxSupply);
  assert.equal((await record('print')).value.results[0].workRevision,1);
  assert.equal((await h.call(list+'box',null,use(cookie))).value.supplies[0].status,'open');
  assert.equal((await h.call(feed,null,use(cookie))).value.writeReady,true);
  assert.equal((await record('cut')).value.results[0].workRevision,2);
  const complete=await h.call(feed,null,use(cookie));
  assert.equal((await h.call(list+'box',null,use(cookie))).value.supplies[0].status,'completed');
  assert.equal(complete.value.writeReady,false);
  assert.equal(complete.value.correctionReady,true);
  assert.equal(complete.value.rows[0].workRevision,2);
  assert.equal((await send('correct',[{rowId:'a',revision:2,printed:0}],randomUUID())).status,409);

  const fix={rowId:'a',revision:2,cut:0}, operationId=randomUUID();
  const cutFixed=await send('correct',[fix],operationId);
  assert.deepEqual(cutFixed.value.patches,[{id:'a',printed:2,cut:0,workRevision:3}]);
  assert.equal((await h.call(feed,null,use(cookie))).value.writeReady,true);
  assert.equal((await send('correct',[fix],operationId)).status,200);
  assert.equal((await send('correct',[{rowId:'a',revision:2,printed:0}],randomUUID())).status,409);
  const printFixed=await send('correct',[{rowId:'a',revision:3,printed:1}],randomUUID());
  assert.equal(printFixed.value.patches[0].printed,1);
  const {work}= (await h.call(list+'box&journal=1',null,use(cookie))).value;
  const corrections=work.filter(value=>value.correction);
  assert.deepEqual(corrections.map(({operation,before,after,pieces})=>[operation,before,after,pieces]),
    [['print',2,1,-1],['cut',2,0,-2]]);
  assert.equal(work.filter(value=>!value.correction).length,3);
  assert.equal(corrections[0].area,-0.03);
});

test('Box correction search returns only finished rows and allows corrections from a working row', async t=>{
  const h=host(t), data=snapshot();
  const otherBox='fixture-correction-search-box:1';
  const base={...JSON.parse(data.parts.positions[0][0][3]),name:'Проверка',plan:20,taken:20};
  const rows=[
    {...base,id:'offline',article:'TEST-1',printed:0,cut:0},
    {...base,id:'uncut',article:'TEST-2',printed:20,cut:18},
    {...base,id:'unknown',article:'TEST-3',printed:20,cut:null},
    {...base,id:'complete',article:'TEST-4',printed:20,cut:20},
  ];
  assert.deepEqual(rows.map(row=>boxWorkComplete(row)),[false,false,false,true]);
  assert.equal(boxWorkComplete({...rows[3],printed:20-1e-10}),true);
  data.parts.supplies[0].push([otherBox,'OZON Бокс','box','open',2,'OZON']);
  data.parts.positions[0].push(...rows.map((row,index)=>[otherBox,row.id,index,JSON.stringify(row),row.plan,
    row.printed,row.cut,row.cut==null ? null : row.printed-row.cut]));
  for (const kind of ['supplies','positions']) {
    data.manifest[kind]={count:data.parts[kind][0].length,chunks:[fingerprint(data.parts[kind][0])]};
  }
  data.manifestHash=fingerprint([data.snapshotId,data.capturedAt,data.catalogAt,data.manifest]);
  await transferPrinting(data,h.admin);
  const {cookie}=await h.login('box');
  const search=list+'box&supply='+encodeURIComponent(boxSupply)+'&search=test-';
  const find=async completed=>{
    const result=await h.call(search+(completed ? '&completed=1' : ''),null,use(cookie));
    assert.equal(result.status,200);
    return result.value.hits.map(hit=>hit.rowId);
  };
  assert.deepEqual(await find(false),rows.map(row=>row.id));
  assert.deepEqual(await find(true),['complete']);

  const correct=async (rowId,cut)=>{
    const result=await h.call(write,{department:'box',supplyId:otherBox,command:'correct',requestId:randomUUID(),
      items:[{rowId,revision:0,cut}]},use(cookie));
    assert.equal(result.status,200,JSON.stringify(result.value));
  };
  await correct('uncut',20);
  await correct('complete',18);
  assert.deepEqual(await find(true),['uncut']);
});

test('roll corrections rename and resize a roll and reset article progress independently', async t=>{
  const h=host(t), data=snapshot();
  const position=data.parts.positions[0][1];
  const row={...JSON.parse(position[3]),plan:6};
  position[3]=JSON.stringify(row);
  position[4]=row.plan;
  data.manifest.positions.chunks[0]=fingerprint(data.parts.positions[0]);
  data.manifestHash=fingerprint([data.snapshotId,data.capturedAt,data.catalogAt,data.manifest]);
  await transferPrinting(data,h.admin);
  const {cookie}=await h.login('roll');
  const send=(command,items,operation,requestId=randomUUID())=>h.call(write,{
    department:'roll',supplyId:rollSupply,command,requestId,operation,items,
  },use(cookie));
  const created=await send('create',[{rowId:'b',name:'д13',quantity:2,count:2,expectedPlan:6,expectedAllocated:0}]);
  const [first,second]=created.value.patches[0].rolls;
  const log=(operation,roll,quantity)=>send('work',[{
    rowId:'b',rollId:roll.id,quantity,expectedQuantity:2,expectedActual:0,
  }],operation);
  await log('print',first,2);
  const printed=await log('print',second,2);
  const cut=await log('cut',first,1);
  assert.equal(cut.status,403);
  assert.equal(cut.value.rejected,true);
  const revision=printed.value.patches[0].workRevision;
  const edit={rowId:'b',rollId:first.id,revision,name:'а52',quantity:3,printed:1};
  const changed=await send('correct',[edit]);
  const saved=changed.value.patches[0];
  assert.deepEqual([saved.printed,saved.cut,saved.rolls[0].name,saved.rolls[0].quantity],[3,0,'а52',3]);
  assert.equal(rollEmployee(saved.rolls[0],saved,'print'),'Андрей');
  assert.equal((await send('correct',[{...edit,revision:saved.workRevision,quantity:5}])).status,409);
  assert.equal((await send('correct',[{rowId:'b',revision:saved.workRevision,reset:'cut'}])).status,403);
  assert.equal((await send('correct',[{rowId:'b',rollId:first.id,revision:saved.workRevision,cut:1}])).status,403);
  const clearPrint=(await send('correct',[{rowId:'b',revision:saved.workRevision,reset:'print'}])).value.patches[0];
  assert.deepEqual([clearPrint.printed,clearPrint.cut],[0,0]);
  assert.deepEqual(clearPrint.rolls.map(roll=>[roll.name,roll.quantity,roll.printed]),[['а52',3,0],['д13',2,0]]);
  const {work}=(await h.call(list+'roll&journal=1',null,use(cookie))).value;
  assert.ok(work.some(entry=>entry.operation==='roll-edit' && entry.beforeName==='д13' && entry.afterName==='а52'));
  assert.equal(work.find(entry=>entry.correction && entry.operation==='print' && !entry.rollId).rolls.length,2);
});

test('delete-roll removes the entire selected group, releases its allocation and records one retryable receipt', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const send=(command,items,requestId=randomUUID())=>h.call(write,{
    department:'roll',supplyId:rollSupply,command,requestId,items,
  },use(cookie));
  const created=await send('create',[
    {rowId:'b',name:'д13',quantity:1,count:2,expectedPlan:2,expectedAllocated:0},
    {rowId:'c',name:'д13',quantity:3,count:1,expectedPlan:3,expectedAllocated:0},
  ]);
  assert.equal(created.status,200);
  const [b,c]=created.value.patches;
  const items=[b,c].map(row=>({rowId:row.id,rollId:row.rolls[0].id,revision:row.workRevision}));
  const readRows=async()=> (await h.call(list+'roll&supply='+rollSupply,null,use(cookie))).value.rows;
  assert.equal((await send('delete-roll',[items[0]])).status,409);
  assert.equal((await send('delete-roll',[items[0],items[0]])).status,409);
  assert.equal((await send('delete-roll',[items[0],{...items[1],revision:0}])).status,409);
  assert.deepEqual((await readRows()).map(row=>row.rolls.length),[2,1]);

  const requestId=randomUUID();
  const deleted=await send('delete-roll',items,requestId);
  assert.equal(deleted.status,200);
  assert.deepEqual(deleted.value.patches.map(row=>[row.id,row.workRevision,row.printed,row.cut]),[
    ['b',2,0,0],['c',2,0,0],
  ]);
  assert.deepEqual((await readRows()).map(row=>[row.plan,row.rolls.map(roll=>roll.id)]),[
    [2,[b.rolls[1].id]],[3,[]],
  ]);
  assert.deepEqual((await send('delete-roll',items,requestId)).value,deleted.value);
  assert.equal((await send('delete-roll',[items[1]],requestId)).status,409);
  assert.equal(h.sql.prepare('SELECT count(*) AS total FROM printing_receipts WHERE id=?').get(requestId).total,1);
  const work=(await h.call(list+'roll&journal=1',null,use(cookie))).value.work;
  assert.deepEqual(work.filter(entry=>entry.operation==='roll-delete')
    .map(entry=>[entry.rollId,entry.before,entry.after]),[[b.rolls[0].id,1,0],[c.rolls[0].id,3,0]]);
  const allocated=await send('create',[
    {rowId:'c',name:'п20',quantity:3,count:1,expectedPlan:3,expectedAllocated:0},
  ]);
  assert.equal(allocated.status,200);
  assert.equal(allocated.value.patches[0].rolls[0].quantity,3);
});

test('stock roll correction and deletion stay in the selected list and protect recorded work', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const warehouse='fixture-stock-roll-warehouse:3';
  const urgent='fixture-stock-roll-urgent-001:4';
  const supply=h.sql.prepare(`INSERT INTO printing_supplies
    (id,name,department,status,sort_order,market,kind,stock_destination)
    VALUES (?,?,'roll','open',2,'OZON','stock',?)`);
  supply.run(warehouse,'Запасы на склад','warehouse');
  supply.run(urgent,'Срочное на 2 этаж','urgent');
  const insert=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
    VALUES (?,?,0,?,?,?,0,?)`);
  const storedRoll={id:'warehouse-roll',name:'д17',number:1,quantity:8,printed:0,cut:0};
  const printedRoll={...storedRoll,id:'urgent-roll',printed:8};
  for (const [supplyId,id,roll] of [[warehouse,'warehouse-item',storedRoll],[urgent,'urgent-item',printedRoll]]) {
    const row={id,article:'SKU-'+id,plan:10,printed:roll.printed,cut:0,areaPerPiece:0.03,rolls:[roll]};
    insert.run(supplyId,id,JSON.stringify(row),row.plan,roll.printed,roll.printed);
  }
  const {cookie}=await h.login('roll');
  const read=async supplyId => (await h.call(list+'roll&supply='+encodeURIComponent(supplyId),null,use(cookie))).value;
  const send=(supplyId,command,item,requestId=randomUUID())=>h.call(write,{
    department:'roll',supplyId,command,requestId,items:[item],
  },use(cookie));
  const initial=await read(warehouse);
  assert.equal(initial.correctionReady,true);
  assert.equal(initial.writeReady,true);
  const item={rowId:'warehouse-item',rollId:storedRoll.id,revision:0};
  const edited=await send(warehouse,'correct',{...item,name:'п17',quantity:6});
  assert.equal(edited.status,200,JSON.stringify(edited.value));
  assert.deepEqual((await read(warehouse)).rows[0].rolls,[{...storedRoll,name:'п17',quantity:6,printedAt:null}]);
  const printed={rowId:'urgent-item',rollId:printedRoll.id,revision:0};
  const blocked=await send(urgent,'delete-roll',printed);
  assert.equal(blocked.status,409);
  assert.match(blocked.value.message,/без отметок печати и порезки/);
  const requestId=randomUUID();
  const confirmed=await send(warehouse,'delete-roll',{...item,revision:1},requestId);
  assert.equal(confirmed.status,200,JSON.stringify(confirmed.value));
  assert.deepEqual((await send(warehouse,'delete-roll',{...item,revision:1},requestId)).value,confirmed.value);
  assert.deepEqual((await read(warehouse)).rows[0].rolls,[]);
  assert.deepEqual((await read(urgent)).rows[0].rolls,[printedRoll]);
  const reassigned=await send(warehouse,'create',{rowId:item.rowId,name:'д17',quantity:10,count:1,
    expectedPlan:10,expectedAllocated:0});
  assert.equal(reassigned.status,200,JSON.stringify(reassigned.value));
});

test('delete-roll rejects a group containing recorded work and keeps the unprinted members attached', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const send=(command,items,operation)=>h.call(write,{
    department:'roll',supplyId:rollSupply,command,requestId:randomUUID(),operation,items,
  },use(cookie));
  const created=await send('create',[
    {rowId:'b',name:'д13',quantity:2,count:1,expectedPlan:2,expectedAllocated:0},
    {rowId:'c',name:'д13',quantity:3,count:1,expectedPlan:3,expectedAllocated:0},
  ]);
  assert.equal(created.status,200);
  const [b,c]=created.value.patches;
  const printed=await send('work',[
    {rowId:'b',rollId:b.rolls[0].id,quantity:1,expectedQuantity:2,expectedActual:0},
  ],'print');
  assert.equal(printed.status,200);
  const rejected=await send('delete-roll',[printed.value.patches[0],c].map(row=>({
    rowId:row.id,rollId:row.rolls[0].id,revision:row.workRevision,
  })));
  assert.equal(rejected.status,409);
  const {rows}=(await h.call(list+'roll&supply='+rollSupply,null,use(cookie))).value;
  assert.deepEqual(rows.map(row=>[row.rolls.length,row.printed]),[[1,1],[1,0]]);
  const {work}=(await h.call(list+'roll&journal=1',null,use(cookie))).value;
  assert.deepEqual(work.map(entry=>entry.operation),['print']);
});

test('delete-roll with an article selection removes only untouched selected assignments in one roll', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const send=(command,items,options={})=>h.call(write,{
    department:'roll',supplyId:rollSupply,command,requestId:randomUUID(),items,...options,
  },use(cookie));
  const created=await send('create',[
    {rowId:'b',name:'д13',quantity:1,count:2,expectedPlan:2,expectedAllocated:0},
    {rowId:'c',name:'д13',quantity:3,count:1,expectedPlan:3,expectedAllocated:0},
  ]);
  assert.equal(created.status,200);
  const [b,c]=created.value.patches;
  const printed=await send('work',[
    {rowId:'b',rollId:b.rolls[0].id,quantity:1,expectedQuantity:1,expectedActual:0},
  ],{operation:'print'});
  assert.equal(printed.status,200);
  const article=(row,roll=row.rolls[0])=>({rowId:row.id,rollId:roll.id,revision:row.workRevision});
  const selected=article(c);
  const other=printed.value.patches[0];
  const selection={selection:'articles'};
  assert.equal((await send('delete-roll',[selected],{selection:'wrong'})).status,409);
  assert.equal((await send('delete-roll',[{...selected,revision:0}],selection)).status,409);
  assert.equal((await send('delete-roll',[selected,article(other,other.rolls[1])],selection)).status,409);
  assert.equal((await send('delete-roll',[article(other)],selection)).status,409);

  h.sql.prepare("UPDATE printing_positions SET payload=json_set(payload,'$.rolls[0].cutterStart',json(?)) WHERE supply_id=? AND row_id='b'")
    .run(JSON.stringify({id:randomUUID(),at:'2026-12-03T08:00:00Z'}),rollSupply);
  const cutting=await send('delete-roll',[selected],selection);
  assert.equal(cutting.status,409);
  assert.match(cutting.value.message,/взят в порезку/);
  h.sql.prepare("UPDATE printing_positions SET payload=json_remove(payload,'$.rolls[0].cutterStart') WHERE supply_id=? AND row_id='b'")
    .run(rollSupply);

  const readRows=async()=> (await h.call(list+'roll&supply='+rollSupply,null,use(cookie))).value.rows;
  const [retainedBefore,selectedBefore]=await readRows();
  assert.deepEqual(selectedBefore.rolls,c.rolls);
  const requestId=randomUUID();
  const removed=await send('delete-roll',[selected],{...selection,requestId});
  assert.equal(removed.status,200);
  assert.deepEqual(removed.value.patches.map(row=>[row.id,row.workRevision,row.printed,row.cut,row.rolls]),[
    ['c',2,0,0,[]],
  ]);
  const [retainedAfter,selectedAfter]=await readRows();
  assert.deepEqual(retainedAfter,retainedBefore);
  assert.deepEqual([selectedAfter.plan,selectedAfter.rolls],[3,[]]);
  assert.deepEqual((await send('delete-roll',[selected],{...selection,requestId})).value,removed.value);
  assert.equal((await send('delete-roll',[selected],{requestId})).status,409);
  const work=(await h.call(list+'roll&journal=1',null,use(cookie))).value.work;
  assert.deepEqual(work.filter(entry=>entry.operation==='roll-remove-article').map(entry=>entry.rollId),[selected.rollId]);
});

test('corrections preserve historical rolls and the planned cap for imported overages', ()=>{
  const row={id:'r',article:'SKU-OLD',plan:10,printed:10,cut:10,rolls:[
    {id:'live',name:'д1',quantity:15,printed:15,cut:15},
    {id:'old',name:'д2',quantity:30,printed:30,cut:1,legacyOnly:true},
  ]};
  const change=(position,patch)=>correctionPlan({row:position,revision:0},{department:'roll',items:[{revision:0,...patch}]}).changes[0].row;
  const smaller=change(row,{rollId:'live',printed:12,cut:12});
  assert.deepEqual([smaller.printed,smaller.cut],[10,10]);
  assert.throws(()=>change(smaller,{reset:'print'}),/порезка уже записана/);
  const uncut=change(smaller,{rollId:'live',cut:0});
  const reset=change(uncut,{reset:'print'});
  assert.deepEqual([reset.printed,reset.cut,reset.rolls[0].printed],[0,0,0]);
  assert.deepEqual(reset.rolls[1],row.rolls[1]);
  assert.equal(progressFacts(reset,'roll').cutAvailable,0);
});

test('roll assignment and counted print are stored once with the automatic employee', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const {cookie}=await h.login('roll');
  const send=body=>h.call(write,{department:'roll',supplyId:rollSupply,...body},use(cookie));
  const input={command:'create',requestId:randomUUID(),items:[{rowId:'b',name:'д заказ',quantity:2,count:1,expectedPlan:2,expectedAllocated:0}]};
  const assigned=await send(input);
  assert.equal(assigned.status,200);
  const roll=assigned.value.patches[0].rolls[0];
  const op={command:'work',requestId:randomUUID(),operation:'print',
    items:[{rowId:'b',rollId:roll.id,quantity:1,expectedQuantity:2,expectedActual:0}]};
  assert.equal((await send(op)).value.patches[0].printed,1);
  assert.equal((await send(op)).value.patches[0].printed,1);
  assert.equal((await send({...input,requestId:randomUUID()})).status,409);
  const journal=(await h.call(list+'roll&journal=1',null,use(cookie))).value.work;
  assert.equal(journal.length,1);
  assert.equal(journal[0].employee,rollEmployee(roll,{},'print'));
  assert.equal(journal[0].area,0.04);
});

test('batch print, cutter take and completion handle several articles and rolls atomically', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const {cookie}=await h.login('roll');
  const cutterLogin=await h.login('cutter');
  assert.equal(cutterLogin.status,200);
  assert.equal(cutterLogin.value.cutterConfigured,true);
  const cuttingAsCutter=body=>h.call(body ? cutterWork : cutter,body,use(cutterLogin.cookie));
  const send=body=>h.call(write,{department:'roll',supplyId:rollSupply,...body},use(cookie));
  const detail=()=>h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,use(cookie));
  const rollSummary=async ()=>(await h.call(list+'roll',null,use(cookie))).value.supplies[0];
  const journal=()=>h.call(list+'roll&journal=1',null,use(cookie));
  const assigned=await send({command:'create',requestId:randomUUID(),items:[
    {rowId:'b',name:'д3',quantity:1,count:2,expectedPlan:2,expectedAllocated:0},
    {rowId:'c',name:'Д3',quantity:3,count:1,expectedPlan:3,expectedAllocated:0},
  ]});
  assert.equal(assigned.status,200);
  let rows=(await detail()).value.rows;
  assert.equal(rollBatchEntries(rows[0],'cut').length,0);
  assert.equal(rollBatchEntries(rows[0],'print','д3№2').length,1);
  const items=rows.flatMap(row=>rollBatchEntries(row,'print'));
  const printing={command:'work-many',requestId:randomUUID(),operation:'print',items};
  const duplicate=await send({...printing,items:[...items,items[0]]});
  assert.equal(duplicate.status,409);
  const earlyPrint=await send({...printing,requestId:randomUUID(),items:[items[0]]});
  assert.equal(earlyPrint.status,200);
  assert.equal((await rollSummary()).status,'open');
  assert.equal((await detail()).value.writeReady,true);
  assert.deepEqual((await cuttingAsCutter()).value.ready,[]);
  assert.deepEqual((await cuttingAsCutter()).value.inProgress,[]);
  printing.items=items.slice(1);
  const print=await send(printing);
  assert.equal(print.status,200);
  assert.deepEqual(print.value.patches.map(row=>row.printed),[2,3]);
  const printedSupply=await rollSummary();
  assert.equal(printedSupply.status,'completed');
  assert.equal(printedSupply.progress.cut,0);
  const printedDetail=(await detail()).value;
  assert.equal(printedDetail.writeReady,false);
  assert.equal(printedDetail.correctionReady,true);
  assert.equal((await send(printing)).value.confirmed,2);
  assert.equal((await journal()).value.work.length,3);

  const {ready,supplies}= (await cuttingAsCutter()).value;
  assert.equal(supplies.find(supply=>supply.id===rollSupply).remaining,2);
  assert.deepEqual(ready.map(roll=>[roll.name,roll.number,roll.quantity,roll.items.length]),[['д3',1,4,2],['д3',2,1,1]]);
  const {recorded_at:printedAt}=h.sql.prepare('SELECT recorded_at FROM printing_receipts WHERE id=?').get(printing.requestId);
  assert.deepEqual(ready.map(roll=>roll.printedAt),[printedAt,printedAt]);
  assert.deepEqual(ready.map(roll=>[roll.displayDate,roll.displayDateSource]),[[printedAt,'print'],[printedAt,'print']]);
  rows=(await detail()).value.rows;
  const oldCutting={command:'work-many',requestId:randomUUID(),operation:'cut',items:rows.flatMap(row=>rollBatchEntries(row,'cut'))};
  assert.equal((await send(oldCutting)).status,403);
  assert.equal((await h.call(cutter,null,use(cookie))).status,403);
  assert.equal((await h.call(write,{department:'roll',supplyId:rollSupply,...printing},use(cutterLogin.cookie))).status,403);
  const taking={action:'take',requestId:randomUUID(),rolls:rollSelection(ready)};
  assert.equal((await h.call(cutterWork,taking,use(cookie))).status,403);
  assert.equal((await h.call(cutterWork,null,use(cutterLogin.cookie))).status,405);
  assert.equal((await h.call(cutterWork,{requestId:taking.requestId,rolls:taking.rolls},use(cutterLogin.cookie))).status,400);
  assert.equal((await h.call(cutter,{requestId:taking.requestId,rolls:taking.rolls},use(cutterLogin.cookie))).status,409);
  assert.equal((await cuttingAsCutter({...taking,action:'cut'})).status,409);
  const wrong=[taking.rolls[0],{...taking.rolls[1],revision:hash}];
  assert.equal((await cuttingAsCutter({...taking,rolls:wrong})).status,409);
  assert.equal((await cuttingAsCutter()).value.ready.length,2);
  assert.equal((await cuttingAsCutter()).value.inProgress.length,0);
  const [taken,takenRetry]=await Promise.all([cuttingAsCutter(taking),cuttingAsCutter(taking)]);
  assert.equal(taken.status,200);
  assert.equal(takenRetry.status,200);
  assert.deepEqual(taken.value,takenRetry.value);
  assert.deepEqual([taken.value.recorded,taken.value.quantity],[2,5]);
  const secondCutter=await h.login('cutter');
  const active=(await h.call(cutter,null,use(secondCutter.cookie))).value;
  assert.equal(active.supplies.find(supply=>supply.id===rollSupply).remaining,2);
  assert.equal(active.ready.length,0);
  assert.equal(active.completed.length,0);
  assert.equal(active.inProgress.length,2);
  assert.ok(active.inProgress.every(roll=>Number.isFinite(Date.parse(roll.startedAt))));
  assert.ok(active.inProgress.every(roll=>roll.printedAt===printedAt));
  assert.notDeepEqual(rollSelection(active.inProgress),taking.rolls);
  assert.equal((await journal()).value.work.length,3);
  assert.deepEqual((await detail()).value.rows.map(row=>row.cut),[0,0]);
  const cutting={action:'cut',requestId:randomUUID(),rolls:rollSelection(active.inProgress)};
  assert.equal((await cuttingAsCutter({...cutting,requestId:taking.requestId})).status,409);
  assert.equal((await cuttingAsCutter({...cutting,rolls:[cutting.rolls[0],{...cutting.rolls[1],revision:hash}]})).status,409);
  assert.deepEqual((await detail()).value.rows.map(row=>row.cut),[0,0]);
  const [cut,retried]=await Promise.all([cuttingAsCutter(cutting),cuttingAsCutter(cutting)]);
  assert.equal(cut.status,200);
  assert.equal(retried.status,200);
  assert.deepEqual(cut.value,retried.value);
  assert.equal(cut.value.recorded,2);
  assert.equal(cut.value.quantity,5);
  const current=(await detail()).value.rows;
  assert.deepEqual(current.map(row=>row.cut),[2,3]);
  assert.equal((await send({command:'correct',requestId:randomUUID(),items:[{rowId:'b',revision:current[0].workRevision,reset:'print'}]})).status,409);
  assert.equal((await cuttingAsCutter({...cutting,requestId:randomUUID()})).status,409);
  const completed=(await cuttingAsCutter()).value;
  assert.equal(completed.supplies.find(supply=>supply.id===rollSupply).remaining,0);
  assert.equal(completed.ready.length,0);
  assert.equal(completed.inProgress.length,0);
  assert.equal(completed.completed.length,2);
  assert.ok(completed.completed.every(roll=>roll.remaining===0 && Number.isFinite(Date.parse(roll.completedAt))));
  assert.ok(completed.completed.every(roll=>roll.printedAt===printedAt));
  const work=(await journal()).value.work;
  assert.equal(work.length,6);
  assert.equal(work.filter(entry=>entry.operation==='cut' && entry.employee==='Резчик теста').length,3);
  assert.ok(work.every(entry=>entry.area===entry.pieces*0.04));
});

test('cutter displays a grouped journal date after print corrections without restoring the exact print date', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const update=h.sql.prepare(`UPDATE printing_positions SET payload=json_set(payload,'$.rolls',json(?),'$.printed',?),
    printed=? WHERE supply_id=? AND row_id=?`);
  const receipt=h.sql.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?,?,?,?)');
  const last='2026-12-01T22:15:00.000Z';
  for (const [rowId,quantity,recordedAt] of [['b',2,at],['c',3,last]]) {
    const rollId='roll-'+rowId;
    update.run(JSON.stringify([{id:rollId,name:'д12',number:1,quantity,printed:quantity,cut:0}]),quantity,quantity,rollSupply,rowId);
    receipt.run(randomUUID(),rollSupply,hash,recordedAt,
      JSON.stringify([rollSupply,'work','print',[{rowId,rollId,expectedActual:0,expectedQuantity:quantity,quantity}]]),'{}',
      JSON.stringify([{operation:'print',rollId,pieces:quantity}]),'confirmed-before-upgrade');
  }
  const cutterLogin=await h.login('cutter');
  const rollLogin=await h.login('roll');
  const read=async()=> (await h.call(cutter,null,use(cutterLogin.cookie))).value.ready;
  const correct=(revision,patch,requestId=randomUUID())=>h.call(write,{department:'roll',supplyId:rollSupply,command:'correct',requestId,
    items:[{rowId:'b',revision,...patch}]},use(rollLogin.cookie));
  assert.deepEqual((await read()).map(roll=>roll.printedAt),[last]);
  assert.equal((await correct(0,{rollId:'roll-b',printed:0})).status,200);
  assert.deepEqual(await read(),[]);
  const correctionId=randomUUID();
  assert.equal((await correct(1,{rollId:'roll-b',printed:2},correctionId)).status,200);
  const {recorded_at:correctedAt}=h.sql.prepare('SELECT recorded_at FROM printing_receipts WHERE id=?').get(correctionId);
  const displayDate=[last,correctedAt].sort().at(-1);
  const dates=async()=> (await read()).map(roll=>[roll.printedAt,roll.displayDate,roll.displayDateSource]);
  assert.deepEqual(await dates(),[[null,displayDate,'correction']]);
  h.sql.prepare(`UPDATE printing_positions SET payload=json_remove(payload,'$.rolls[0].printedAt')
    WHERE supply_id=? AND row_id='b'`).run(rollSupply);
  assert.deepEqual(await dates(),[[null,displayDate,'correction']]);

  h.sql.prepare(`UPDATE printing_positions SET payload=json_set(payload,'$.rolls[0].id','unknown-roll')
    WHERE supply_id=? AND row_id='b'`).run(rollSupply);
  const positions=h.sql.prepare('SELECT * FROM printing_positions ORDER BY supply_id,row_id');
  const journal=h.sql.prepare('SELECT * FROM printing_receipts ORDER BY id');
  const before=positions.all(), receipts=journal.all();
  assert.deepEqual(await dates(),[[null,last,'partial']]);
  assert.deepEqual(positions.all(),before);
  assert.deepEqual(journal.all(),receipts);
});

test('cutter loads legacy history and records a selection across supplies with separate journal receipts', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const other='fixture-workspace-roll-002:3';
  const insertSupply=h.sql.prepare('INSERT INTO printing_supplies(id,name,department,status,sort_order,market) VALUES (?,?,?,?,?,?)');
  insertSupply.run(other,'WB Рулоны','roll','open',2,'WB');
  const add=h.sql.prepare('INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available,revision) VALUES (?,?,?,?,?,?,?,?,?)');
  const amend=h.sql.prepare('UPDATE printing_positions SET payload=?,plan=?,printed=?,cut=?,cut_available=? WHERE supply_id=? AND row_id=?');
  const current=(id,rolls)=>({id,article:'SKU-'+id,name:'Позиция '+id,plan:rolls.length,printed:rolls.length,cut:0,rolls});
  const roll=(id,name)=>({id,name,number:1,quantity:1,printed:1,cut:0});
  const active=roll('active','п1'), additional=roll('additional','п1');
  const historical={...roll('old','п2'),cut:1,legacyOnly:true};
  const first={...current('b',[active,historical]),cut:1};
  amend.run(JSON.stringify(first),2,2,1,1,rollSupply,'b');
  add.run(other,'b',0,JSON.stringify(current('b',[additional])),1,1,0,1,0);
  const importCut=h.sql.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?,?,?,?)');
  const cutAt='2026-11-25T10:00:00.000Z';
  importCut.run(randomUUID(),rollSupply,'imported',cutAt,'[]','{}',
    JSON.stringify([{operation:'cut',pieces:1,rollId:historical.id}]),'sqlite-import');
  const sourceDate='2026-11-24T10:00:00.000Z';
  importCut.run(randomUUID(),other,'current',sourceDate,'[]','{}','[]','live-receipt');
  const login=await h.login('cutter');
  const read=()=>h.call(cutter,null,use(login.cookie));
  const initial=(await read()).value;
  assert.deepEqual(initial.supplies.map(s=>s.remaining),[1,1]);
  assert.deepEqual(initial.completed.map(({name,completedAt,printedAt,displayDate,displayDateSource})=>
    [name,completedAt,printedAt,displayDate,displayDateSource]),[['п2',cutAt,null,cutAt,'cut']]);
  assert.equal(initial.ready.length,2);
  assert.notEqual(initial.ready[0].id,initial.ready[1].id);
  assert.deepEqual(initial.ready.filter(roll=>roll.supplyId===rollSupply).map(roll=>[roll.displayDate,roll.displayDateSource]),[[at,'import']]);
  assert.deepEqual(initial.ready.filter(roll=>roll.supplyId===other).map(roll=>[roll.displayDate,roll.displayDateSource]),[[sourceDate,'supply']]);
  const oldRequest={requestId:randomUUID(),rolls:[{
    id:initial.completed[0].id,revision:fingerprint([['b',historical.id,1,1,0]]),
  }]};
  const oldResult={message:'Порезка записана.',recorded:1,quantity:1};
  importCut.run(oldRequest.requestId,rollSupply,
    fingerprint(['cutter',oldRequest.rolls.map(({id,revision})=>[id,revision]).sort()]),at,'[]',
    JSON.stringify(oldResult),'[]','earlier-worker');
  assert.deepEqual((await h.call(cutter,oldRequest,use(login.cookie))).value,oldResult);
  assert.equal((await h.call(cutter,{...oldRequest,rolls:rollSelection(initial.ready)},use(login.cookie))).status,409);
  assert.deepEqual((await read()).value.supplies.map(s=>s.remaining),[1,1]);
  const take=await h.call(cutterWork,{action:'take',requestId:randomUUID(),rolls:rollSelection(initial.ready)},use(login.cookie));
  assert.equal(take.status,200);
  const activeFeed=(await read()).value;
  assert.deepEqual(activeFeed.supplies.map(s=>s.remaining),[1,1]);
  assert.equal(activeFeed.ready.length,0);
  assert.equal(activeFeed.inProgress.length,2);
  assert.ok(activeFeed.inProgress.every(roll=>roll.displayDate===roll.startedAt && roll.displayDateSource==='cut'));
  const input={action:'cut',requestId:randomUUID(),rolls:rollSelection(activeFeed.inProgress)};
  const result=await h.call(cutterWork,input,use(login.cookie));
  assert.equal(result.status,200);
  assert.deepEqual([result.value.recorded,result.value.quantity],[2,2]);
  const combined=h.sql.prepare('SELECT id,supply_id FROM printing_receipts WHERE id=? OR id=? ORDER BY id').all(input.requestId,input.requestId+':1');
  assert.deepEqual(combined.map(row=>row.supply_id),[rollSupply,other]);
  assert.deepEqual((await read()).value.supplies.map(s=>s.remaining),[0,0]);
});

test('cutter must take a changed roll composition again before completion', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(true),h.admin);
  const printedRoll={name:'д7',number:1,quantity:1,printed:1,cut:0};
  const amend=h.sql.prepare('UPDATE printing_positions SET payload=?,plan=1,printed=1,cut=0,cut_available=1,revision=revision+1 WHERE supply_id=? AND row_id=?');
  const row=id=>({id,article:'SKU-'+id,plan:1,printed:1,cut:0,rolls:[{...printedRoll,id:'roll-'+id}]});
  amend.run(JSON.stringify(row('b')),rollSupply,'b');
  const {cookie}=await h.login('cutter');
  const read=async()=>(await h.call(cutter,null,use(cookie))).value;
  const send=(action,rolls)=>h.call(cutterWork,{action,requestId:randomUUID(),rolls:rollSelection(rolls)},use(cookie));
  assert.equal((await send('take',(await read()).ready)).status,200);
  const first=(await read()).inProgress;
  assert.equal(first[0].items.length,1);
  amend.run(JSON.stringify(row('c')),rollSupply,'c');
  assert.equal((await send('cut',first)).status,409);
  const updated=await read();
  assert.equal(updated.inProgress.length,0);
  assert.equal(updated.ready[0].items.length,2);
  assert.equal((await send('cut',updated.ready)).status,409);
  assert.equal((await send('take',updated.ready)).status,200);
  let active=await read();
  assert.equal(active.inProgress[0].items.length,2);

  // Returning to a previously taken composition must still require a new take.
  const printer=await h.login('roll');
  const detail=async()=>(await h.call(list+'roll&supply='+encodeURIComponent(rollSupply),null,use(printer.cookie))).value;
  for (const name of ['д8','д7']) {
    const current=(await detail()).rows.find(row=>row.id==='b');
    const renamed=await h.call(write,{department:'roll',supplyId:rollSupply,command:'correct',requestId:randomUUID(),
      items:[{rowId:'b',rollId:'roll-b',revision:current.workRevision,name}]},use(printer.cookie));
    assert.equal(renamed.status,200);
  }
  assert.equal((await send('cut',active.inProgress)).status,409);
  const reopened=await read();
  assert.equal(reopened.inProgress.length,0);
  assert.equal(reopened.ready[0].items.length,2);
  assert.equal((await send('take',reopened.ready)).status,200);
  const previousRevision=active.inProgress[0].revision;
  active=await read();
  assert.notEqual(active.inProgress[0].revision,previousRevision);
  const cut=await send('cut',active.inProgress);
  assert.equal(cut.status,200);
  assert.deepEqual([cut.value.recorded,cut.value.quantity],[1,2]);
  assert.ok((await detail()).rows.every(row=>row.rolls.every(roll=>!roll.cutterStart)));
});

test('cutter works on each imported warehouse roll separately when labels match', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const warehouse='fixture-stock-roll-warehouse:3';
  const urgent='fixture-stock-roll-urgent-001:4';
  const supply=h.sql.prepare(`INSERT INTO printing_supplies
    (id,name,department,status,sort_order,market,kind,stock_destination,stock_created_at)
    VALUES (?,?,'roll','open',2,'OZON','stock',?,?)`);
  const stockCreatedAt='2026-11-28T10:00:00.000Z';
  supply.run(warehouse,'Запасы склад','warehouse',stockCreatedAt);
  supply.run(urgent,'Срочные 2 этаж','urgent',null);
  const insert=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available)
    VALUES (?,?,0,?,?,?,0,?)`);
  function add(supplyId,id,quantity,sourceGroupId) {
    const printed=sourceGroupId ? quantity : 0;
    const rolls=sourceGroupId ? [{id:'roll-'+id,name:'п382',number:1,quantity,printed,cut:0,sourceGroupId}] : [];
    const row={id,article:'SKU-'+id,plan:quantity,printed,cut:0,areaPerPiece:0.03,rolls};
    insert.run(supplyId,id,JSON.stringify(row),quantity,printed,printed);
  }
  const firstId='1'.repeat(64), secondId='2'.repeat(64);
  add(warehouse,'a1',36,firstId);
  add(warehouse,'a2',36,firstId);
  add(warehouse,'b1',45,secondId);
  add(warehouse,'b2',45,secondId);
  add(warehouse,'ordinary',11,'not-a-source-group');
  add(warehouse,'ordinary-next',10);
  add(urgent,'u1',7,firstId);
  add(urgent,'u2',8,secondId);

  const operator=await h.login('cutter');
  const printer=await h.login('roll');
  const read=async()=>(await h.call(cutter,null,use(operator.cookie))).value;
  const send=(action,rolls,requestId=randomUUID())=>h.call(cutterWork,
    {action,requestId,rolls:rollSelection(rolls)},use(operator.cookie));
  const detail=async()=>(await h.call(list+'roll&supply='+encodeURIComponent(warehouse),null,use(printer.cookie))).value;
  const stored=id=>JSON.parse(h.sql.prepare('SELECT payload FROM printing_positions WHERE supply_id=? AND row_id=?').get(warehouse,id).payload);
  const initial=await read();
  const named=initial.ready.filter(roll=>roll.supplyId===warehouse);
  assert.deepEqual(named.map(roll=>roll.remaining).sort((a,b)=>a-b),[11,72,90]);
  assert.equal(new Set(named.map(roll=>roll.id)).size,3);
  assert.ok(named.every(roll=>roll.name==='п382' && roll.number===1));
  assert.ok(named.every(roll=>roll.displayDate===stockCreatedAt && roll.displayDateSource==='supply'));
  assert.equal(named.find(roll=>roll.remaining===11).id,warehouse+'/'+fingerprint(JSON.stringify(['п382',1])));
  assert.deepEqual(initial.ready.filter(roll=>roll.supplyId===urgent).map(roll=>roll.remaining),[15]);

  assert.equal((await send('take',[named.find(roll=>roll.remaining===72)])).status,200);
  const cutting=(await read()).inProgress;
  assert.deepEqual(cutting.map(roll=>roll.remaining),[72]);
  const cutRequest=randomUUID();
  const cut=await send('cut',cutting,cutRequest);
  assert.equal(cut.status,200);
  assert.equal(cut.value.quantity,72);
  assert.deepEqual((await send('cut',cutting,cutRequest)).value,cut.value);
  const receipt=h.sql.prepare('SELECT facts FROM printing_receipts WHERE id=?').get(cutRequest);
  assert.deepEqual(JSON.parse(receipt.facts).map(fact=>[fact.rollId,fact.pieces]),[['roll-a1',36],['roll-a2',36]]);
  assert.equal(stored('a1').rolls[0].sourceGroupId,firstId);
  assert.equal(stored('b1').cut,0);

  const create=await h.call(write,{department:'roll',supplyId:warehouse,command:'create',requestId:randomUUID(),
    sourceGroupId:firstId,items:[{rowId:'ordinary-next',name:'п382',quantity:10,count:1,
      expectedPlan:10,expectedAllocated:0,sourceGroupId:firstId}]},use(printer.cookie));
  assert.equal(create.status,200);
  assert.equal(stored('ordinary-next').rolls[0].sourceGroupId,undefined);

  const twin=(await read()).ready.find(roll=>roll.supplyId===warehouse && roll.remaining===90);
  assert.equal((await send('take',[twin])).status,200);
  const active=(await read()).inProgress;
  const rename=async name=>{
    const row=(await detail()).rows.find(item=>item.id==='b1');
    return h.call(write,{department:'roll',supplyId:warehouse,command:'correct',requestId:randomUUID(),
      items:[{rowId:'b1',rollId:'roll-b1',revision:row.workRevision,name,sourceGroupId:firstId}]},use(printer.cookie));
  };
  assert.equal((await rename('П382')).status,200);
  assert.equal(stored('b1').rolls[0].sourceGroupId,secondId);
  assert.deepEqual(rollSelection((await read()).inProgress),rollSelection(active));

  assert.equal((await rename('п383')).status,200);
  assert.equal(stored('b1').rolls[0].sourceGroupId,undefined);
  assert.equal(stored('b2').rolls[0].sourceGroupId,secondId);
  assert.equal((await send('cut',active)).status,409);
  const reopened=(await read()).ready.filter(roll=>roll.supplyId===warehouse && roll.remaining===45);
  assert.deepEqual(reopened.map(roll=>[roll.name,roll.items[0].article]),[['п382','SKU-b2'],['п383','SKU-b1']]);
});

test('cutter shows catalog names for ready and completed rolls in the matching market and shop', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const wb='fixture-workspace-roll-002:3';
  const unscoped='fixture-workspace-roll-003:4';
  h.sql.prepare('UPDATE printing_supplies SET name=? WHERE id=?').run('OZON Рулоны 1 магазин',rollSupply);
  const supply=h.sql.prepare('INSERT INTO printing_supplies(id,name,department,status,sort_order,market) VALUES (?,?,?,?,?,?)');
  supply.run(wb,'WB Рулоны 2 магазин','roll','open',2,'WB');
  supply.run(unscoped,'OZON Рулоны без магазина','roll','open',3,'OZON');
  h.sql.prepare(`INSERT INTO printing_catalog_cards(id,market,sku,sku_key,store,name,extension,photo,photo_id,import_id)
    VALUES ('wb-a','WB','SKU-A','SKU-A','2','Карточка WB','','','','catalog-v1')`).run();
  h.sql.prepare('DELETE FROM printing_positions WHERE supply_id=?').run(rollSupply);
  const position=h.sql.prepare('INSERT INTO printing_positions(supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available,revision) VALUES (?,?,?,?,?,?,?,?,?)');
  function add(supplyId,id,article,name,rollName,cut,catalogStore) {
    const row={id,article,name,catalogStore,plan:1,printed:1,cut,
      rolls:[{id:'roll-'+id,name:rollName,number:1,quantity:1,printed:1,cut}]};
    position.run(supplyId,id,0,JSON.stringify(row),1,1,cut,1-cut,0);
  }
  add(rollSupply,'override','sku-a(oz)','','д1',0,'2');
  add(rollSupply,'history','sku-a','','д2',1);
  add(rollSupply,'missing','SKU-UNKNOWN','Название из поставки','д3',0);
  add(wb,'wb','SKU-A','','д4',0);
  add(unscoped,'ambiguous','SKU-A','Название без магазина','д5',0);

  const {cookie}=await h.login('cutter');
  const feed=await h.call(cutter,null,use(cookie));
  assert.equal(feed.status,200);
  assert.deepEqual(feed.value.ready.map(({name,items})=>[name,items[0].name]),[
    ['д1','Карточка магазина 2'],
    ['д3','Название из поставки'],
    ['д4','Карточка WB'],
    ['д5','Название без магазина'],
  ]);
  assert.deepEqual(feed.value.completed.map(({name,items})=>[name,items[0].name]),[['д2','Чужая карточка']]);
});

test('stock search is scoped, archived rows are immutable, and cutter keeps the active roll composition', async t=>{
  const h=host(t), data=snapshot();
  await transferPrinting(data,h.admin);
  const stockBox='fixture-stock-box-warehouse:1';
  const urgentBox='fixture-stock-box-urgent:2';
  const stockRoll='fixture-stock-roll-warehouse:3';
  const emptyBox='fixture-stock-box-empty:4';
  const closedEmptyBox='fixture-stock-box-closed-empty:5';
  const supply=h.sql.prepare(`INSERT INTO printing_supplies
    (id,name,department,status,sort_order,market,kind,stock_destination)
    VALUES (?,?,?,'open',2,'OZON','stock',?)`);
  const position=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut,cut_available,stock_archived)
    VALUES (?,?,0,?,?,?,?,?,?)`);
  supply.run(stockBox,'Запасы склад','box','warehouse');
  supply.run(urgentBox,'Срочные 2 этаж','box','urgent');
  supply.run(stockRoll,'Запасы склад','roll','warehouse');
  const createdAt='2026-12-01T22:00:00.000Z';
  h.sql.prepare('UPDATE printing_supplies SET stock_created_at=? WHERE id IN (?,?)').run(createdAt,stockBox,stockRoll);
  supply.run(emptyBox,'Пустой список','box','warehouse');
  supply.run(closedEmptyBox,'Закрытый список без строк','box','warehouse');
  h.sql.prepare("UPDATE printing_supplies SET status='completed' WHERE id=?").run(closedEmptyBox);
  const boxRow=JSON.parse(data.parts.positions[0][0][3]);
  const archived={...boxRow,printed:2,cut:2};
  position.run(stockBox,archived.id,JSON.stringify({...archived,cut:0}),2,2,0,2,0);
  position.run(urgentBox,boxRow.id,JSON.stringify(boxRow),2,0,0,0,0);
  for (const [id,article,quantity,cut] of [
    ['current-a','SKU-A',2,0],['current-b','SKU-B',3,0],['archived','SKU-C',1,1],['old-uncut','SKU-D',1,0],
  ]) {
    const row={id,article,plan:quantity,printed:quantity,cut,areaPerPiece:0.03,
      rolls:[{id:'roll-'+id,name:'д6',number:1,quantity,printed:quantity,cut}]};
    position.run(stockRoll,id,JSON.stringify(row),quantity,quantity,cut,quantity-cut,
      Number(id==='archived' || id==='old-uncut'));
  }

  const boxLogin=await h.login('box');
  const work={department:'box',supplyId:stockBox,command:'work',
    items:[{rowId:archived.id,requestId:randomUUID(),action:'cut',unit:'sheets',employeeId:'e1',fingerprint:hash,quantity:1}]};
  const saved=await h.call(write,work,use(boxLogin.cookie));
  assert.equal(saved.value.results[0].ok,true);
  const search=id=>h.call(list+'box&supply='+encodeURIComponent(id)+'&search=SKU-A',null,use(boxLogin.cookie));
  assert.equal((await search(boxSupply)).value.total,0);
  const stocks=(await search(urgentBox)).value;
  assert.equal(stocks.total,1);
  assert.equal(stocks.hits[0].supplyId,stockBox);
  assert.equal(stocks.hits[0].kind,'stock');
  assert.equal(stocks.hits[0].stockDestination,'warehouse');
  assert.equal(stocks.hits[0].createdAt,createdAt);
  const boxSummary=async()=> (await h.call(list+'box',null,use(boxLogin.cookie))).value.supplies;
  assert.equal((await boxSummary()).find(group=>group.id===stockBox).status,'completed');
  assert.equal((await boxSummary()).find(group=>group.id===emptyBox).status,'open');
  assert.ok(!(await boxSummary()).some(group=>group.id===closedEmptyBox));
  h.sql.prepare("UPDATE printing_supplies SET status='completed' WHERE id=?").run(stockBox);
  h.sql.prepare('UPDATE printing_positions SET stock_archived=1,revision=revision+1 WHERE supply_id=?').run(stockBox);
  assert.ok(!(await boxSummary()).some(group=>group.id===stockBox));
  const replay=await h.call(write,work,use(boxLogin.cookie));
  assert.equal(replay.value.results[0].repeated,true);
  const rejected=await h.call(write,{...work,items:[{...work.items[0],requestId:randomUUID()}]},use(boxLogin.cookie));
  assert.equal(rejected.value.results[0].notSaved,true);
  assert.deepEqual((await search(urgentBox)).value,{hits:[],total:0});
  const detail=await h.call(list+'box&supply='+encodeURIComponent(stockBox),null,use(boxLogin.cookie));
  assert.equal(detail.value.rows[0].stockArchived,true);
  assert.equal(detail.value.writeReady,false);
  assert.equal(detail.value.correctionReady,false);
  const correction=await h.call(write,{department:'box',supplyId:stockBox,command:'correct',
    requestId:randomUUID(),items:[{rowId:archived.id,revision:0,printed:1,cut:1}]},use(boxLogin.cookie));
  assert.equal(correction.status,409);

  const rollLogin=await h.login('roll');
  const rollSummary=async()=> (await h.call(list+'roll',null,use(rollLogin.cookie))).value.supplies.find(s=>s.id===stockRoll);
  const printedStock=await rollSummary();
  assert.equal(printedStock.status,'open','full print still leaves cutting for a stock group');
  assert.equal(printingListStatus(printedStock),'completed','the printing list follows printing progress');
  assert.equal(printedStock.count,2,'archived rows are excluded from the visible stock total');
  assert.equal(printingListStatus({...printedStock,progress:{...printedStock.progress,printed:1}}),'open');
  assert.equal(printingListStatus({...printedStock,progress:{total:0,printed:0}}),'open');
  assert.equal(printingListStatus({...printedStock,department:'box'}),'open');
  const cutterLogin=await h.login('cutter');
  const read=async()=> (await h.call(cutter,null,use(cutterLogin.cookie))).value;
  const initial=await read();
  const ready=initial.ready.find(roll=>roll.kind==='stock');
  assert.equal(ready.createdAt,createdAt);
  assert.deepEqual(ready.items.map(item=>[item.article,item.remaining]),[['SKU-A',2],['SKU-B',3]]);
  assert.ok(!initial.completed.some(roll=>roll.kind==='stock'));
  assert.equal(ready.remaining,5);
  assert.equal(initial.supplies.find(group=>group.id===stockRoll).stockDestination,'warehouse');
  const take=await h.call(cutterWork,{action:'take',requestId:randomUUID(),rolls:rollSelection([ready])},use(cutterLogin.cookie));
  assert.equal(take.status,200);
  const cut=await h.call(cutterWork,{action:'cut',requestId:randomUUID(),
    rolls:rollSelection((await read()).inProgress)},use(cutterLogin.cookie));
  assert.equal(cut.value.quantity,5);
  assert.equal((await rollSummary()).status,'completed','archived rows do not prevent active stock work from completing');
  h.sql.prepare("UPDATE printing_supplies SET status='completed' WHERE id=?").run(stockRoll);
  h.sql.prepare('UPDATE printing_positions SET stock_archived=1 WHERE supply_id=?').run(stockRoll);
  const closed=await rollSummary();
  assert.equal(closed.status,'completed');
  assert.equal(closed.stockClosed,true);
  assert.equal(closed.count,3,'archived rows without finished work are excluded');
  const rollDetail=await h.call(list+'roll&supply='+encodeURIComponent(stockRoll),null,use(rollLogin.cookie));
  assert.equal(rollDetail.value.rows.length,closed.count);
  assert.ok(rollDetail.value.rows.every(row=>row.stockArchived));
  assert.equal(rollDetail.value.writeReady,false);
  assert.equal(rollDetail.value.correctionReady,false);
  assert.ok(!(await read()).ready.some(roll=>roll.kind==='stock'));
});

test('both printing queues hide an empty urgent stock list until it has an active job', async t=>{
  const h=host(t);
  await transferPrinting(snapshot(),h.admin);
  const addList=h.sql.prepare(`INSERT INTO printing_supplies
    (id,name,department,status,sort_order,market,kind,stock_destination)
    VALUES (?,'Срочные 2 этаж',?,'open',2,'OZON','stock','urgent')`);
  const addPosition=h.sql.prepare(`INSERT INTO printing_positions
    (supply_id,row_id,sort_order,payload,plan,printed,cut) VALUES (?,'urgent-job',0,?,24,0,0)`);
  for (const department of ['roll','box']) {
    const id=`fixture-empty-urgent-${department}:1`;
    addList.run(id,department);
    const {cookie}=await h.login(department);
    const read=async()=> (await h.call(list+department,null,use(cookie))).value.supplies.find(group=>group.id===id);
    assert.equal(await read(),undefined);
    addPosition.run(id,JSON.stringify({id:'urgent-job',article:'SKU',plan:24,printed:0,cut:0}));
    assert.equal((await read()).count,1);
    h.sql.prepare('UPDATE printing_positions SET stock_archived=1 WHERE supply_id=?').run(id);
    assert.equal(await read(),undefined);
  }
});

test('Box and Roll receive urgent stock rows, retain regular rows, and refresh priority without rewriting work', async t=>{
  const folder=mkdtempSync(path.join(tmpdir(),'ritm-stock-priority-'));
  const dbFile=path.join(folder,'printing.sqlite');
  const h=host(t,{dbFile});
  t.after(() => {
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder,name));
    rmdirSync(folder);
  });
  const data=snapshot();
  await transferPrinting(data,h.admin);
  for (const [index,department] of ['box','roll'].entries()) {
    const row=JSON.parse(data.parts.positions[0][index][3]);
    const regular={...row,rawUid:'regular',article:'SKU-REGULAR',urgent:false};
    const urgent={...row,rawUid:'urgent',article:'SKU-URGENT',urgent:true,plan:4,printed:1};
    const legacy={...row,rawUid:'legacy',article:'SKU-LEGACY'};
    const stockId='fixture-stock-priority-'+department+':1';
    const legacyId='fixture-stock-priority-'+department+':2';
    const sync=(sourceRevision,rows,destination='warehouse')=>syncPrintingStock({
      dbFile,department,sourceRevision,rows,archivedUids:[],
      supply:{id:destination==='warehouse' ? stockId : legacyId, department,
        market:'OZON',kind:'stock',destination,count:rows.length,
        name:destination==='warehouse' ? 'Запасы склад' : 'Срочные 2 этаж'},
    });
    assert.equal(sync(1,[regular,urgent]).changed,2);
    assert.equal(sync(1,[regular,legacy],'urgent').changed,2);
    const {cookie}=await h.login(department);
    const read=path=>h.call(list+department+path,null,use(cookie));
    const detail=id=>'&supply='+encodeURIComponent(id);
    const summary=async()=>(await read('')).value.supplies.find(group=>group.id===stockId);
    assert.equal((await summary()).hasUrgentStockRows,true);
    assert.deepEqual((await read(detail(stockId))).value.rows.map(r=>[r.id,r.urgent,r.printed]),
      [['regular',false,0],['urgent',true,1]]);
    assert.deepEqual((await read(detail(legacyId))).value.rows.map(r=>[r.id,r.urgent]),
      [['regular',false],['legacy',true]]);
    assert.deepEqual((await read(detail(legacyId)+'&search=SKU-URGENT')).value.hits.map(r=>[r.rowId,r.urgent]),
      [['urgent',true]]);
    const readSaved=()=>h.sql.prepare('SELECT * FROM printing_positions WHERE supply_id=? AND row_id=?').get(stockId,'urgent');
    const before=readSaved();
    assert.throws(()=>sync(2,[regular,{...urgent,urgent:'true'}]),/Приоритет задания запасов/);
    assert.equal(sync(2,[regular,{...urgent,urgent:false}]).changed,1);
    const after=readSaved();
    assert.deepEqual({...after},{...before,revision:before.revision+1,
      payload:JSON.stringify({...JSON.parse(before.payload),urgent:false})});
    assert.equal(sync(2,[regular,urgent]).changed,0);
    assert.equal(sync(3,[regular,{...urgent,urgent:undefined}]).changed,0);
    assert.equal(Boolean((await summary()).hasUrgentStockRows),false);
    assert.deepEqual(readSaved(),after);
  }
});

test('missing cutter PIN leaves existing sign-ins available and cutter access fails closed', async t=>{
  const h=host(t,{cutterConfigured:false});
  await transferPrinting(snapshot(),h.admin);
  const user=await h.login('roll');
  assert.equal(user.status,200);
  assert.equal(user.value.cutterConfigured,false);
  assert.equal((await h.login('cutter')).status,503);
  assert.equal((await h.call(cutter)).status,401);
  assert.equal((await h.call(cutter,null,use(user.cookie))).status,403);
});

test('batch quantities are limited by the article and include only matching printed rolls', ()=>{
  const row={id:'x',plan:10,printed:10,cut:6,areaPerPiece:0.02,cutEmployeeCode:'лукман',
    rolls:[{id:'a',name:'д3',quantity:6,printed:6,cut:0},{id:'b',name:'д4',quantity:6,printed:6,cut:0}]};
  assert.deepEqual(rollBatchEntries(row,'cut','д4').map(entry=>[entry.rollId,entry.quantity]),[['b',4]]);
  assert.equal(rollBatchEntries(row,'cut').reduce((sum,entry)=>sum+entry.quantity,0),4);
  assert.deepEqual(rollBatchEntries(row,'print'),[]);
  assert.deepEqual(rollBatchEntries({...row,areaPerPiece:null},'cut'),[]);
});
