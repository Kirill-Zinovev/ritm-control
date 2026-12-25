import { validSupplyId } from '../src/workspace-write.mjs';
import { activeSession, cutterPinRecord, printingAccess } from './access.mjs';
import { refreshCatalog } from './catalog.mjs';
import { printingFeed, printingWrite, searchPrintingPositions } from './database.mjs';
import { importPrinting } from './import-data.mjs';
import { printingWorkReport, validPrintingReportKey } from './work-report.mjs';
import { printingFbsFboReport, printingFbsFboSheets } from './fbs-fbo-sheets.mjs';
import { json, readJson, sameOriginJson } from './http.mjs';
import { databaseBackup, databaseBackupPath } from './database-backup.mjs';
import { printingCutter } from './cutter.mjs';
import { printingLayoutRegistry } from './layout-registry.mjs';
import { printingBoxRecovery } from './box-recovery.mjs';
import { boxIntakeEmployees, printingJournalPage } from './printing-journal.mjs';
import { officePrintingDatabase } from './office-database.mjs';

async function printingOwnerAccount(request, expectedHash) {
  const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  if (!request.headers.get('oai-authenticated-user-id') || !email || !/^[a-f0-9]{64}$/.test(expectedHash || '')) {
    return false;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hash === expectedHash;
}

async function serveAsset(env, request, url) {
  if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
  if (['/','/box','/roll','/cutter','/layouts','/box/','/roll/','/cutter/','/layouts/'].includes(url.pathname)) {
    return env.ASSETS.fetch(new Request(new URL('/',url),request));
  }
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request,env,ctx) {
    const url=new URL(request.url);
    const cutterWork=url.pathname==='/api/printing-cutter/work';
    const cutterRoute=cutterWork || url.pathname==='/api/printing-cutter';
    const fbsFboRoute=url.pathname==='/api/printing-fbs-fbo';
    const officeDb=env.PRINTING_LOCAL_D1 ? officePrintingDatabase(env.PRINTING_LOCAL_D1) : null;
    if (url.pathname === databaseBackupPath) {
      const owner = await printingOwnerAccount(request, env.PRINTING_DB_BACKUP_OWNER_EMAIL_SHA256);
      return databaseBackup(request, officeDb ?? env.DB, 'printing', owner);
    }
    if (!url.pathname.startsWith('/api/')) return serveAsset(env,request,url);
    const db=officeDb ?? env.DB?.withSession?.('first-primary') ?? env.DB;
    if (!db) return json({message:'База печати подключается.'},503);
    try {
      if (url.pathname==='/api/printing-access') {
        const reply=await printingAccess(db,request,env);
        reply.headers.set('X-RITM-Box-Intake','1');
        return reply;
      }
      if (url.pathname==='/api/printing-import') return await importPrinting(db,request,env);
      if (url.pathname==='/api/reporting/printing-work') {
        return url.searchParams.get('report')==='fbs-fbo'
          ? await printingFbsFboReport(db,request,url,env.PRINTING_KPI_READ_KEY)
          : await printingWorkReport(db,request,env.PRINTING_KPI_READ_KEY);
      }
      if (!cutterRoute && !fbsFboRoute && !['/api/printing-workspace','/api/printing-write'].includes(url.pathname))
        return json({message:'Маршрут недоступен.'},404);
      const localSheetAccounting=validPrintingReportKey(env.PRINTING_KPI_READ_KEY);
      if (fbsFboRoute && !localSheetAccounting) return json({message:'Маршрут недоступен.'},404);
      const session=await activeSession(db,request);
      if (!session) return json({message:'Войдите в свой участок по PIN.'},401);
      if (fbsFboRoute) {
        if (session.department!=='box') return json({message:'Откройте рабочее место Бокса.'},403);
        return await printingFbsFboSheets(db,request,url);
      }
      if (cutterRoute) {
        if (session.department!=='cutter') return json({rejected:true,message:'Войдите в рабочее место резчика по PIN.'},403);
        const cutter=cutterPinRecord(env);
        if (!cutter) return json({rejected:true,message:'PIN резчика ещё не настроен.'},503);
        if (!cutterWork && request.method==='GET') await refreshCatalog(db,env.PRINTING_CATALOG_READ_TOKEN,false,ctx).catch(()=>{});
        const employee = session.role === 'reviewer' ? 'Константин Быков' : cutter.employee;
        return await printingCutter(db,request,employee,cutterWork);
      }
      if (session.department==='cutter') return json({rejected:true,message:'Откройте рабочее место резчика.'},403);
      const boxRecovery=session.department==='box' ? printingBoxRecovery(env.PRINTING_BOX_RECOVERY) : undefined;
      if (url.pathname==='/api/printing-workspace') {
        if (request.method!=='GET') return json({message:'Метод недоступен.'},405);
        if (session.department!==url.searchParams.get('department')) return json({message:'Войдите в свой участок по PIN.'},401);
        const id=url.searchParams.get('supply');
        if (id!=null && !validSupplyId(id)) return json({message:'Некорректная поставка.'},400);
        if (url.searchParams.get('journal')==='intake') {
          if (session.department!=='box') return json({message:'Откройте рабочее место Бокса.'},403);
          return await boxIntakeEmployees(db,id,url.searchParams.get('row'));
        }
        if (!id && url.searchParams.get('journal')==='page') return await printingJournalPage(db,session.department,url.searchParams);
        const layoutRegistry=session.department==='roll' ? printingLayoutRegistry(env.PRINTING_LAYOUT_REGISTRY) : null;
        const search=url.searchParams.get('search');
        if (search!=null) {
          const boxStage=session.department==='box' && (url.searchParams.get('boxStage') ||
            (url.searchParams.get('completed')==='1' ? 'completed' : undefined));
          const boxOperation=session.department==='box' && url.searchParams.get('boxOperation');
          if (boxStage && !['take','work','completed'].includes(boxStage)) return json({message:'Неизвестный этап бокса.'},400);
          if (boxOperation && (boxStage!=='work' || !['print','cut'].includes(boxOperation)))
            return json({message:'Неизвестная операция бокса.'},400);
          const result=await searchPrintingPositions(db,session.department,id,search,{boxStage,boxOperation,layoutRegistry,boxRecovery});
          return json(result.value,result.status);
        }
        const preview=url.searchParams.get('preview')==='1';
        const result=await printingFeed(db,session.department,{
          id,preview,layoutRegistry,boxRecovery,journal:!id&&url.searchParams.get('journal')==='1',
        });
        if (result.status===200 && result.value.supplies && session.department==='box' && localSheetAccounting) {
          result.value.fbsFboSheets=true;
          result.value.fboSupplySheets=true;
        }
        if (id && !preview && result.status===200) {
          result.value.catalog=await refreshCatalog(db,env.PRINTING_CATALOG_READ_TOKEN,url.searchParams.get('fresh')==='1',ctx)
            .catch(()=>({refreshing:false}));
        }
        return json(result.value,result.status);
      }
      if (request.method!=='POST') return json({message:'Метод недоступен.'},405);
      if (!sameOriginJson(request)) return json({rejected:true,message:'Откройте форму печати РИТМ.'},403);
      const input=await readJson(request,260_000);
      if (!input) return json({rejected:true,message:'Проверьте параметры записи.'},400);
      if (session.department!==input.department) return json({rejected:true,message:'Войдите в свой участок по PIN.'},401);
      const result=await printingWrite(db,input,boxRecovery);
      return json(result.value,result.status);
    } catch (error) {
      console.error('Printing request failed',url.pathname,error.name);
      if (fbsFboRoute && request.method==='POST')
        return json({uncertain:true,message:'Сохранение не подтверждено. Повторите запись с теми же значениями.'},503);
      if (fbsFboRoute && request.method==='DELETE')
        return json({uncertain:true,message:'Удаление не подтверждено. Повторите удаление той же записи.'},503);
      if (url.pathname==='/api/printing-write' || (cutterRoute && request.method==='POST')) {
        return json({uncertain:true,message:'Журнал не подтвердил запись. Повторите тот же запрос.'},503);
      }
      return json({message:'Не удалось прочитать базу печати. Повторите попытку.'},503);
    }
  },
};
