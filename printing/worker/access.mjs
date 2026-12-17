import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { isPrintingDepartment, printingPinDigits } from '../src/printing-departments.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';
import { validPrintingReportKey } from './work-report.mjs';

const stretch=promisify(scrypt);
const cookieName='__Host-ritm-print-d1';
const hostedSessionSeconds=8*60*60;
const officeSessionSeconds=30*24*60*60;
const setupSeconds=5*60;
const minute=60_000;
const pinPattern=new RegExp(`^${printingPinDigits}$`);
const sha = value => createHash('sha256').update(value).digest('hex');
const signOut={department:null,expiresAt:null};
const cookie = (value='',age=0) => `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const validRecord = record => /^[a-f0-9]{32}$/.test(record?.salt??'') && /^[a-f0-9]{64}$/.test(record?.hash??'');

function pinRecords(env) {
  try {
    const value=JSON.parse(env.PRINTING_PINS);
    if (value.version===1 && ['box','roll'].every(key=>validRecord(value.pins?.[key]))) return value.pins;
  } catch { /* Invalid configuration denies access. */ }
  return null;
}

export function cutterPinRecord(env) {
  try {
    const record=JSON.parse(env.PRINTING_CUTTER_PIN);
    if (validRecord(record)) return {salt:record.salt,hash:record.hash,
      employee:typeof record.employee==='string' ? record.employee.trim().slice(0,100) || 'Лукман' : 'Лукман'};
  } catch { /* Cutter access requires a configured PIN. */ }
  return null;
}

function reviewerBootstrap(env) {
  try {
    const record=JSON.parse(env.PRINTING_REVIEWER_BOOTSTRAP);
    return validRecord(record) ? record : null;
  } catch { return null; }
}

async function matchesPin(pin, record) {
  const hash=await stretch(pin,record.salt,32);
  return timingSafeEqual(hash,Buffer.from(record.hash,'hex'));
}

function sessionToken(request) {
  const entry=request.headers.get('Cookie')?.split(';').map(value=>value.trim())
    .find(value=>value.startsWith(cookieName+'='));
  const token=entry?.slice(cookieName.length+1)??'';
  return /^[a-f0-9]{64}$/.test(token) ? sha(token) : null;
}

export async function activeSession(db, request) {
  const hash=sessionToken(request);
  if (!hash) return null;
  const now=Date.now();
  const session=await db.prepare(`SELECT department,expires_at AS expiresAt,1 AS reviewer FROM printing_reviewer_sessions
    WHERE token_hash=? AND expires_at>?
    UNION ALL SELECT department,expires_at AS expiresAt,0 AS reviewer FROM printing_sessions
    WHERE token_hash=? AND expires_at>? LIMIT 1`).bind(hash,now,hash,now).first();
  if (!session) return null;
  const { department,expiresAt,reviewer }=session;
  return {department,expiresAt,...(reviewer===1 && {role:'reviewer'})};
}

function revoke(db, hash) {
  return hash ? [
    db.prepare('DELETE FROM printing_sessions WHERE token_hash=?').bind(hash),
    db.prepare('DELETE FROM printing_reviewer_sessions WHERE token_hash=?').bind(hash),
    db.prepare('DELETE FROM printing_reviewer_setup WHERE token_hash=?').bind(hash),
  ] : [];
}

function setupChoice(expiresAt) {
  return {department:null,expiresAt,reviewerSetupRequired:true};
}

async function setupSession(db, hash, now = Date.now()) {
  return hash ? db.prepare(`SELECT expires_at AS expiresAt FROM printing_reviewer_setup WHERE token_hash=? AND expires_at>?
    AND NOT EXISTS (SELECT 1 FROM printing_reviewer_pin WHERE singleton=1)`).bind(hash,now).first() : null;
}

// The office gateway serves shared workstations. Only the server's local
// database binding opts out of lockouts; hosted logins still reserve a slot.
async function reserveLogin(db, request, env, department) {
  if (typeof env.PRINTING_LOCAL_D1?.fetch==='function') return [];
  const now=Date.now();
  const id=randomUUID();
  const client=sha(request.headers.get('CF-Connecting-IP')??'unknown');
  const [reserved]=await db.batch([
    db.prepare(`INSERT INTO printing_login_attempts(id,department,client,at)
      SELECT ?,?,?,? FROM (SELECT count(*) AS daily,count(CASE WHEN at>? THEN 1 END) AS recent,
        count(CASE WHEN client=? AND at>? THEN 1 END) AS from_client
        FROM printing_login_attempts WHERE department=? AND at>?)
      WHERE daily<30 AND recent<8 AND from_client<5`)
      .bind(id,department,client,now,now-10*minute,client,now-15*minute,department,now-1440*minute),
    db.prepare('DELETE FROM printing_login_attempts WHERE department=? AND at<=?').bind(department,now-1440*minute),
  ]);
  if (!reserved.meta.changes) return null;
  return [db.prepare('DELETE FROM printing_login_attempts WHERE id=?').bind(id)];
}

const limited=()=>json({message:'Слишком много попыток. Попробуйте позже.'},429,{'Retry-After':'900'});
const setupUnavailable=()=>json({message:'Сеанс настройки завершён. Войдите в Бокс снова.'},409);
const sessionLifetime=env=>validPrintingReportKey(env.PRINTING_KPI_READ_KEY) ? officeSessionSeconds : hostedSessionSeconds;
const newToken=()=>randomBytes(32).toString('hex');

async function openSetup(db, configured, previous, clearAttempt) {
  const now=Date.now(),token=newToken(),expiresAt=now+setupSeconds*1000;
  const [created]=await db.batch([
    db.prepare(`INSERT INTO printing_reviewer_setup(token_hash,expires_at) SELECT ?,?
      WHERE NOT EXISTS (SELECT 1 FROM printing_reviewer_pin WHERE singleton=1)`).bind(sha(token),expiresAt),
    db.prepare('DELETE FROM printing_reviewer_setup WHERE expires_at<=?').bind(now),
    ...clearAttempt,
    ...revoke(db,previous),
  ]);
  return created.meta.changes ? json({...configured,...setupChoice(expiresAt)},200,{'Set-Cookie':cookie(token,setupSeconds)})
    : setupUnavailable();
}

async function setReviewerPin(db, request, env, input, {configured,records,cutter,bootstrap,previous}) {
  if (!bootstrap || !await setupSession(db,previous)) return setupUnavailable();
  const {pin,confirmPin}=input;
  if (typeof pin!=='string' || !pinPattern.test(pin) || pin!==confirmPin) {
    return json({message:'Введите новый PIN из четырёх цифр и подтвердите его.'},400);
  }
  const clearAttempt=await reserveLogin(db,request,env,'box');
  if (!clearAttempt) return limited();
  const known=[bootstrap,records.box,records.roll,cutter].filter(Boolean);
  if ((await Promise.all(known.map(record=>matchesPin(pin,record)))).some(Boolean)) {
    return json({message:'Укажите другой PIN для проверяющего.'},400);
  }
  const salt=randomBytes(16).toString('hex');
  const hash=(await stretch(pin,salt,32)).toString('hex');
  const now=Date.now(),maxAge=sessionLifetime(env),token=newToken(),expiresAt=now+maxAge*1000;
  const [created,opened]=await db.batch([
    db.prepare(`INSERT INTO printing_reviewer_pin(singleton,salt,hash) SELECT 1,?,?
      WHERE EXISTS (SELECT 1 FROM printing_reviewer_setup WHERE token_hash=? AND expires_at>?)
      ON CONFLICT(singleton) DO NOTHING`).bind(salt,hash,previous,now),
    db.prepare(`INSERT INTO printing_reviewer_sessions(token_hash,department,expires_at) SELECT ?,'box',?
      WHERE EXISTS (SELECT 1 FROM printing_reviewer_pin WHERE singleton=1 AND salt=? AND hash=?)`)
      .bind(sha(token),expiresAt,salt,hash),
    db.prepare(`DELETE FROM printing_reviewer_setup WHERE EXISTS
      (SELECT 1 FROM printing_reviewer_pin WHERE singleton=1) OR expires_at<=?`).bind(now),
    ...clearAttempt,
  ]);
  if (!created.meta.changes || !opened.meta.changes) return setupUnavailable();
  return json({...configured,department:'box',expiresAt,role:'reviewer'},200,{'Set-Cookie':cookie(token,maxAge)});
}

async function switchDepartment(db, configured, department, previous) {
  if (!isPrintingDepartment(department)) return json({message:'Выберите участок.'},400);
  if (department==='cutter' && !configured.cutterConfigured) return json({message:'Рабочее место резчика ещё не настроено.'},503);
  const session=previous && await db.prepare(`UPDATE printing_reviewer_sessions SET department=?
    WHERE token_hash=? AND expires_at>? RETURNING department,expires_at AS expiresAt`)
    .bind(department,previous,Date.now()).first();
  return session ? json({...configured,...session,role:'reviewer'})
    : json({message:'Войдите как проверяющий через Бокс.'},403);
}

export async function printingAccess(db, request, env) {
  const records=pinRecords(env);
  if (!records) return json({message:'Вход ещё не подключён.'},503);
  const cutter=cutterPinRecord(env);
  const bootstrap=reviewerBootstrap(env);
  const configured={configured:true,cloud:true,cutterConfigured:!!cutter};
  const previous=sessionToken(request);
  if (request.method==='GET') {
    const session=await activeSession(db,request);
    const pending=!session && bootstrap && await setupSession(db,previous);
    return json({...configured,...(session??(pending ? setupChoice(pending.expiresAt) : signOut))});
  }
  if (request.method!=='POST') return json({message:'Метод недоступен.'},405);
  if (!sameOriginJson(request)) return json({message:'Откройте форму входа РИТМ.'},403);
  const input=await readJson(request,1024);
  if (input?.action==='logout') {
    if (previous) await db.batch(revoke(db,previous));
    return json(signOut,200,{'Set-Cookie':cookie()});
  }
  if (input?.action==='switch') return switchDepartment(db,configured,input.department,previous);
  if (input?.action==='set-reviewer-pin') {
    return setReviewerPin(db,request,env,input,{configured,records,cutter,bootstrap,previous});
  }
  if (input?.action!=='login' || !isPrintingDepartment(input.department) ||
      typeof input.pin!=='string' || !pinPattern.test(input.pin)) {
    return json({message:'Выберите участок и введите четыре цифры.'},400);
  }
  const { department,pin }=input;
  const record=department==='cutter' ? cutter : records[department];
  if (!record) return json({message:'PIN резчика ещё не настроен.'},503);
  const ready=await db.prepare('SELECT ready FROM printing_import WHERE singleton=1').first();
  if (ready?.ready!==1) return json({message:'Поставки ещё переносятся в облако.'},503);

  const clearAttempt=await reserveLogin(db,request,env,department);
  if (!clearAttempt) return limited();
  let reviewer=false;
  if (!await matchesPin(pin,record)) {
    if (department==='box' && input.entry!=='layouts') {
      const saved=await db.prepare('SELECT salt,hash FROM printing_reviewer_pin WHERE singleton=1').first();
      if (validRecord(saved)) reviewer=await matchesPin(pin,saved);
      else if (!saved && bootstrap && await matchesPin(pin,bootstrap)) return openSetup(db,configured,previous,clearAttempt);
    }
    if (!reviewer) return json({message:'Неверный PIN.'},401);
  }

  const now=Date.now(),maxAge=sessionLifetime(env);
  const token=newToken(),expiresAt=now+maxAge*1000;
  const table=reviewer ? 'printing_reviewer_sessions' : 'printing_sessions';
  const statements=[
    ...clearAttempt,
    db.prepare(`DELETE FROM ${table} WHERE expires_at<=?`).bind(now),
    db.prepare(`INSERT INTO ${table}(token_hash,department,expires_at) VALUES(?,?,?)`).bind(sha(token),department,expiresAt),
    ...revoke(db,previous),
  ];
  await db.batch(statements);
  return json({...configured,department,expiresAt,...(reviewer && {role:'reviewer'})},200,{'Set-Cookie':cookie(token,maxAge)});
}

export async function checkPinRuntime(env) {
  if (!pinRecords(env)) return false;
  const result=await stretch('RITM host check','health',32);
  return result.length===32;
}
