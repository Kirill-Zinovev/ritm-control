import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BoxBatchDock, CopyBoxSelection, PrintExtension, ProductPhoto, RollAllocation, RollBatchWork, SelectionBar, TakeFields, showAmount } from './BatchWork.jsx';
import { BoxIntakeForm, BoxIntakeEmployees } from './BoxIntake.jsx';
import { FbsFboSheets } from './FbsFboSheets.jsx';
import { FboSupplyPlan } from './FboSupplyPlan.jsx';
import { InlineWork } from './InlineWork.jsx';
import { PrintingJournal } from './PrintingJournal.jsx';
import { JobSourceTabs, PrintingHeader, SearchField } from './PrintingChrome.jsx';
import { ArticleSummary, JobFilters, JobQueue, OtherShipmentMatches, RollJobFilters, ShipmentDeadline, ShipmentPicker, supplyLabel } from './WorkspaceViews.jsx';
import { buildJobFilterIndex, filterJobRows, selectedJobRows, sortJobRowsByArticle } from './job-filters.mjs';
import { layoutBlockReason, layoutLabel, visibleBoxRow, withQueueLayout } from './layout-status.mjs';
import { useCatalogRevision } from './useCatalogRevision.js';
import { useLayoutQueueStatuses } from './useLayoutQueueStatuses.js';
import { printingDepartments } from './printing-departments.mjs';
import { linkedPrintingPosition } from './printing-job-link.mjs';
import { submitBoxBatch } from './submit-box-batch.mjs';
import { BOX_GATEWAY_BATCH } from './workspace-write.mjs';
import { printingListStatus, rollCutAvailable, summarizeShipment } from './shipment-progress.mjs';
import { rollChoiceMatches, rollQueueCounts, rollQueueStage, rollSearchStage, rollWorkChoice } from './roll-batch-work.mjs';
import { MAX_ROLLS, boxPrintCount, boxPrintUsesIntake, boxQueueStage, boxQueueWorkMatches, boxStockScope, boxTakeBlockReason, boxTakeCount, boxWorkComplete, boxWorkEntry, boxWorkRemaining, hasUrgentStockRows, isXerox, matchesArticle, matchesRoll, newRolls, normalize, operationNames, printMachineLabel, prioritizeUrgentStockRows, prioritizeUrgentSupplies, rollCanDelete, rollDraft, rollEmployee, rollGroupKey, rollSizeLabel, takeEntry, takeRemaining, unitFactor, workRemaining } from './printing-workflow.mjs';

const unknown = 'Не указано';
const readiness = row => row.printed == null ? 'Не подтверждена' : row.printed >= row.plan ? 'Готово' : row.printed ? 'В работе' : 'Не начата';
const materialGroup = ['material','Материал',row => row.material || unknown];
const readinessGroup = ['readiness','Готовность печати',readiness];
const extensionLabel = row => row.extension || unknown;
const boxExtensionGroups = [
  ['extension','Расширение печати',row => String(row.extension ?? '').trim() || unknown],
];
const boxOtherGroups = [
  materialGroup,
  ['layout','Макет',layoutLabel],
  readinessGroup,
];
const boxGroups = [...boxExtensionGroups,...boxOtherGroups];
const rollGroups = [
  ['size','Размеры',row => rollSizeLabel(row.size)],
  ['machine','Станок',row => printMachineLabel(row.machine) || unknown],
  ['layout','Макет',layoutLabel],
  ['extension','Расширение',extensionLabel],
  materialGroup,
  readinessGroup,
];
const workKey = 'ritm-printing-local-work-v1';
const rollKey = 'ritm-printing-local-rolls-v1';
const boxArticleOrderKey = 'ritm-printing-box-article-order';
const previousPendingKey = 'ritm-printing-pending-v1';
const empty = [];
const rollQueues = [
  ['to-print','К печати'],
  ['printing','На печати'],
  ['completed','Завершено'],
];
const rollQueueEmpty = {
  'to-print':'Нет артикулов, которым нужно назначить рулоны.',
  printing:'Нет назначенных рулонов с остатком печати.',
  completed:'Нет артикулов с завершённой печатью.',
};
function pendingOperation(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

function readLocal(key) {
  const value = JSON.parse(localStorage.getItem(key) || '[]');
  if (!Array.isArray(value)) throw new Error('Локальный журнал повреждён.');
  return value;
}

function initialLocal(key) {
  try { return readLocal(key); } catch { return []; }
}

function savedBoxArticleOrder() {
  try { return localStorage.getItem(boxArticleOrderKey) === 'article' ? 'article' : 'default'; }
  catch { return 'default'; }
}

async function api(department,id,signal,{summary = false,fresh = false,preview = false,search = '',boxStage,boxOperation} = {}) {
  const params = new URLSearchParams({department});
  if (id) params.set('supply',id);
  if (summary) params.set('summary','1');
  if (fresh) params.set('fresh','1');
  if (preview) params.set('preview','1');
  if (search) params.set('search',search);
  if (boxStage) params.set('boxStage',boxStage);
  if (boxOperation) params.set('boxOperation',boxOperation);
  const response = await fetch('/api/printing-workspace?'+params, {signal:AbortSignal.any([...(signal ? [signal] : []),AbortSignal.timeout(22000)])});
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || 'Источник недоступен'),{status:response.status});
  return data;
}

function mergeRolls(row, saved, supplyId) {
  if (!Array.isArray(row.rolls)) return row;
  return {...row, rolls:[...row.rolls, ...saved.filter(roll => roll.supplyId === supplyId && roll.rowId === row.id)]};
}

function rowRecords(work, id, rowId) {
  return work.filter(entry => entry.supplyId === id && entry.rowId === rowId);
}

function boxQueueChoice(row, records, action, working, scope) {
  if (row.stockArchived) return {error:'Задание в архиве.'};
  return action === 'take' ? {error:boxTakeBlockReason(row,records,working)} : boxWorkEntry(row,records,action,working,scope);
}

function boxQueueVisible(row, records, action, working, scope, choice) {
  if (action !== 'take') return boxQueueWorkMatches(row,records,action,working,scope);
  return boxQueueStage(row,records,scope) === 'take' &&
    visibleBoxRow(row,action,choice ?? boxQueueChoice(row,records,action,working,scope));
}

function QueueCount({count}) {
  return count == null ? null : <span className="tab-count">{count.toLocaleString('ru-RU')}</span>;
}

export function App({department, onSessionExpired, onLogout, loggingOut, switchingArea, accessError, themeControl, areaControl,
  initialStock = false, initialJobLink = null}) {
  const pendingKey = previousPendingKey+':'+department;
  const [metadata, setMetadata] = useState(null);
  const [stock, setStock] = useState(initialStock);
  const [jobLink, setJobLink] = useState(initialJobLink);
  const [chosenSupplies, setChosenSupplies] = useState({});
  const [shipmentsOpen, setShipmentsOpen] = useState(true);
  const [queueOpen, setQueueOpen] = useState(true);
  const [detailOpen, setDetailOpen] = useState(false);
  const [loaded, setLoaded] = useState(null);
  const [selectedPreview, setSelectedPreview] = useState(null);
  // Cached rows can only serve as a preview. Editing requires a fresh detail response.
  const recentSupplies = useRef(new Map());
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [reload, setReload] = useState(0);
  const [summaryReload, setSummaryReload] = useState(0);
  const [layoutReload,setLayoutReload] = useState(0);
  const [catalogReload, setCatalogReload] = useState(0);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [articleId, setArticleId] = useState('');
  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [rollQuery, setRollQuery] = useState('');
  const [machine, setMachine] = useState('');
  const [filters, setFilters] = useState({});
  const [work, setWork] = useState(() => initialLocal(workKey));
  const [localRolls, setLocalRolls] = useState(() => initialLocal(rollKey));
  const [page, setPage] = useState('jobs');
  const [savingSheets, setSavingSheets] = useState(false);
  const [checked, setChecked] = useState(() => new Set());
  const [drafts, setDrafts] = useState({});
  const [employee, setEmployee] = useState('');
  const [boxMode, setBoxMode] = useState('take');
  const [boxOperation, setBoxOperation] = useState('print');
  const [boxArticleOrder, setBoxArticleOrder] = useState(savedBoxArticleOrder);
  const [batchView, setBatchView] = useState(true);
  const [allocate, setAllocate] = useState(false);
  const [rollMode, setRollMode] = useState('individual');
  const [selectedRollStage, setRollStage] = useState(null);
  const [rollSearchStageChosen, setRollSearchStageChosen] = useState(false);
  const [sharedName, setSharedName] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [currentPending, setPendingWork] = useState(() => pendingOperation(pendingKey));
  const [previousPending, setPreviousPending] = useState(() => pendingOperation(previousPendingKey));
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  useEffect(() => { if (busy) recentSupplies.current.clear(); }, [busy]);
  const workGeneration = useRef(0);
  const lastListRefresh = useRef(0);
  const lastDetailRefresh = useRef(0);
  const articlePane = useRef(null);
  const queuePane = useRef(null);
  const shipmentButton = useRef(null);
  const detailButton = useRef(null);
  const keyword = normalize(query);
  const supportsSummary = !!metadata?.supportsSupplyPreview;
  const canLoadSummary = supportsSummary && page === 'jobs';
  const lastSummary = useRef(null);
  useCatalogRevision('/api/printing-workspace?' + new URLSearchParams({department,catalogRevision:'1'}),
    page === 'jobs' && metadata?.working === true, ({workspace,layouts}) => {
      if (writing.current) return false;
      if (layouts) setLayoutReload(value => value + 1);
      if (workspace || layouts) setCatalogReload(value => value + 1);
    });

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    // When the preview API is active, the summary already contains the updated list.
    const fresh = lastListRefresh.current !== reload;
    lastListRefresh.current = reload;
    api(department,'',controller.signal,{fresh}).then(value => {
      if (controller.signal.aborted) return;
      setMetadata(current => current?.summaryLoaded && current.at === value.at
        ? {...value,supplies:current.supplies,summaryLoaded:true}
        : value);
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure.status === 401) onSessionExpired();
      else setError(failure.message);
    });
    return () => controller.abort();
  }, [department,onSessionExpired,reload,supportsSummary ? 0 : summaryReload,catalogReload]);

  useEffect(() => {
    if (page !== 'jobs' || metadata?.working !== true) return;
    let last = Date.now();
    let resumeTimer;
    const refreshList = () => {
      if (document.visibilityState === 'visible' && !writing.current && Date.now() - last >= 45000) {
        last = Date.now();
        setSummaryReload(value => value + 1);
      }
    };
    const visibility = () => {
      clearTimeout(resumeTimer);
      if (!document.hidden) resumeTimer = setTimeout(refreshList,1000);
    };
    const timer = setInterval(refreshList,45_000);
    document.addEventListener('visibilitychange',visibility);
    return () => {
      clearInterval(timer);
      clearTimeout(resumeTimer);
      document.removeEventListener('visibilitychange',visibility);
    };
  },[page,metadata?.working]);

  useEffect(() => {
    if (!canLoadSummary) {
      setSummaryLoading(false);
      return;
    }
    const summaryKey = JSON.stringify([department,reload,summaryReload,catalogReload]);
    if (lastSummary.current?.key === summaryKey && Date.now() - lastSummary.current.at < 45000) return;
    const controller = new AbortController();
    setSummaryLoading(true);
    api(department,'',controller.signal,{summary:true}).then(value=>{
      if (!controller.signal.aborted) {
        lastSummary.current = {key:summaryKey,at:Date.now()};
        setMetadata(current=>({...current,...value,summaryLoaded:true}));
      }
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure.status === 401) onSessionExpired();
      else setError(failure.message);
    }).finally(() => { if (!controller.signal.aborted) setSummaryLoading(false); });
    return () => controller.abort();
  }, [department,onSessionExpired,canLoadSummary,reload,summaryReload,catalogReload]);

  useEffect(() => {
    function sync(event) {
      if (event.key === workKey || event.key == null) setWork(initialLocal(workKey));
      if (event.key === rollKey || event.key == null) setLocalRolls(initialLocal(rollKey));
      if (event.key === pendingKey || event.key == null) setPendingWork(pendingOperation(pendingKey));
      if (event.key === previousPendingKey || event.key == null) setPreviousPending(pendingOperation(previousPendingKey));
    }
    window.addEventListener('storage',sync);
    return () => window.removeEventListener('storage',sync);
  }, [pendingKey]);

  const allSupplies = metadata?.supplies || empty;
  const supplies = useMemo(() => {
    return prioritizeUrgentSupplies(allSupplies.filter(item => (item.kind === 'stock') === stock));
  },[allSupplies,stock]);
  const supplyIds = useMemo(() => new Set(allSupplies.map(item => item.id)),[allSupplies]);
  const pendingWork = currentPending || (supplyIds.has(previousPending?.supplyId) ? previousPending : null);
  const linkedSupply = jobLink ? supplies.find(item => item.id === jobLink.supplyId) : null;
  const supply = linkedSupply || supplies.find(item => item.id === chosenSupplies[stock]) ||
    (stock && supplies.find(item => item.status === 'open' && item.progress?.[department === 'box' ? 'toTake' : 'toPrint'] > 0)) ||
    supplies.find(item => printingListStatus(item) === 'open') || supplies[0];
  const id = supply?.id;
  const stockPositionCount = stock ? supply?.count : undefined;
  useEffect(() => {
    if (id) setChosenSupplies(current => current[stock] === id ? current : {...current,[stock]:id});
  }, [id,stock]);
  const remembered = recentSupplies.current.get(JSON.stringify([department,id]));
  const recent = remembered && Date.now() - remembered.at < 30000 && remembered.revision === catalogReload &&
    remembered.reload === reload ? remembered.preview : null;
  const needsPreview = !!metadata?.supportsSupplyPreview && !!id && metadata.preview?.id !== id;

  useEffect(() => {
    if (!needsPreview || recent) return;
    const controller = new AbortController();
    api(department,id,controller.signal,{preview:true}).then(data => {
      if (!controller.signal.aborted && data.id === id && data.partial && Array.isArray(data.rows)) {
        setSelectedPreview(data);
      }
    }).catch(() => {
      // The full request can still provide the rows and report any error.
    });
    return () => controller.abort();
  }, [department,id,needsPreview,catalogReload]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const revision = workGeneration.current;
    const fresh = lastDetailRefresh.current !== reload;
    lastDetailRefresh.current = reload;
    let next;
    let pendingRetry;
    setDetailError('');
    function scheduleRetry(attempt,checkFresh,delay) {
      clearTimeout(next);
      pendingRetry = {attempt,checkFresh};
      if (!document.hidden) next = setTimeout(resumeRetry,delay);
    }
    function resumeRetry() {
      if (!pendingRetry || document.hidden || controller.signal.aborted) return;
      clearTimeout(next);
      const {attempt,checkFresh} = pendingRetry;
      pendingRetry = undefined;
      load(attempt,checkFresh);
    }
    function load(attempt,checkFresh) {
      if (document.hidden) { scheduleRetry(attempt,checkFresh,0); return; }
      api(department,id,controller.signal,{fresh:checkFresh}).then(data => {
        if (controller.signal.aborted || revision !== workGeneration.current) return;
        if (Array.isArray(data.rows) && !data.partial && !data.retryAfterMs) {
          const key = JSON.stringify([department,id]), cache = recentSupplies.current;
          cache.delete(key);
          cache.set(key,{at:Date.now(),revision:catalogReload,reload,
            preview:{id,rows:data.rows,partial:true,writeReady:false}});
          if (cache.size > 5) cache.delete(cache.keys().next().value);
        }
        setLoaded({id,...data});
        if (data.retryAfterMs > 0) {
          if (attempt < 12) scheduleRetry(attempt+1,data.retryFresh !== false,data.retryAfterMs);
          else setDetailError('РИТМ ещё обновляет поставку. Повторите обновление.');
        } else if (data.catalog?.refreshing && attempt < 30) {
          const delay = Math.max(4000,Math.min(30_000,data.catalog.retryAfterMs || 0));
          scheduleRetry(attempt+1,false,delay);
        }
      }).catch(failure => {
        if (controller.signal.aborted) return;
        if (failure.status === 401) onSessionExpired();
        else if (document.hidden) scheduleRetry(attempt,checkFresh,0);
        else setDetailError(failure.message);
      });
    }
    const visibility = () => {
      if (document.hidden) clearTimeout(next);
      else resumeRetry();
    };
    document.addEventListener('visibilitychange',visibility);
    load(0,fresh);
    return () => { controller.abort();clearTimeout(next);document.removeEventListener('visibilitychange',visibility); };
  }, [department,id,onSessionExpired,reload,stockPositionCount,catalogReload]);

  const loadedDetails = loaded?.id === id ? loaded : null;
  const preview = recent || (selectedPreview?.id === id ? selectedPreview : metadata?.preview?.id === id ? metadata.preview : null);
  const details = loadedDetails || preview;
  const sourceRows = details?.rows;
  const working = !!metadata?.working;
  const readOnly = !!metadata?.readOnly;
  const employees = working ? details?.employees || empty : undefined;
  const draftRolls = working || readOnly ? empty : localRolls;
  const draftWork = working || readOnly ? empty : work;
  const queueLayouts = useLayoutQueueStatuses(department,id,working && !!id && page === 'jobs',reload,layoutReload);
  const layoutStatuses = queueLayouts.index;
  const previousLayoutStatuses = useRef(null);
  useEffect(() => {
    const previous = previousLayoutStatuses.current;
    previousLayoutStatuses.current = {id, statuses:layoutStatuses};
    if (!previous || previous.id !== id) return;
    for (const [key, task] of previous.statuses) {
      if (task.status !== 'approved' && layoutStatuses.get(key)?.status === 'approved') {
        setReload(value => value + 1);
        break;
      }
    }
  },[id,layoutStatuses]);
  const stockClosed = supply?.stockClosed === true;
  const rows = useMemo(() => (sourceRows || []).filter(row => !stock || stockClosed || !row.stockArchived)
    .map(row => withQueueLayout(mergeRolls(row,draftRolls,id),queueLayouts)),
    [sourceRows,stock,stockClosed,draftRolls,id,queueLayouts]);
  const isRoll = department === 'roll';
  const boxScope = !isRoll && boxStockScope(supply);
  const pickerSupplies = useMemo(() => {
    if (!loadedDetails?.confirmedWrite) return supplies;
    const currentProgress = summarizeShipment(rows.map(row => ({
      ...row,...(isRoll ? {cutAvailable:rollCutAvailable(row.rolls,row.printed,row.cut)} : {}),
    })));
    if (boxScope) {
      currentProgress.toTake = boxTakeCount(rows,working);
      currentProgress.toPrint = boxPrintCount(rows,boxScope);
    }
    return prioritizeUrgentSupplies(supplies.map(item => item.id === id && item.count === rows.length ? {
      ...item, progress:currentProgress,
      ...(item.kind === 'stock' && {hasUrgentStockRows:hasUrgentStockRows(rows,item.stockDestination)}),
    } : item));
  },[loadedDetails?.confirmedWrite,supplies,rows,boxScope,isRoll,working,id]);
  const pickerSupply = pickerSupplies.find(item => item.id === id);
  const deadlineNow = Date.now();
  const stockTakeCount = isRoll || !working ? 0 : (stock ? pickerSupplies : allSupplies)
    .reduce((count, item) => item.kind === 'stock' ? count + (item.progress?.toTake || 0) : count, 0);
  const editable = supply?.status === 'open' && !readOnly && !!loadedDetails && loadedDetails.writeReady !== false;
  const canCorrect = working && !readOnly && loadedDetails?.correctionReady === true;
  const canDeleteRoll = isRoll && editable && canCorrect;
  const showRollDeletion = isRoll && canCorrect && (editable || stock);
  const canBrowseBoxWork = !isRoll && (editable || (canCorrect && rows.some(row => !boxWorkComplete(row))));
  const activeBoxMode = canBrowseBoxWork ? (boxMode === 'work' && !editable ? 'take' : boxMode) : 'correct';
  const showTake = editable && activeBoxMode === 'take';
  const showBoxWork = editable && activeBoxMode === 'work';
  const waitsForBoxLayout = showTake || (showBoxWork && boxOperation === 'print');
  const completedBoxOnly = !isRoll && activeBoxMode === 'correct' && (canCorrect || boxMode === 'correct');
  const boxCorrections = completedBoxOnly && canCorrect;
  const browseIncompleteBox = !editable && activeBoxMode === 'take';
  const boxSearchStage = !isRoll && (completedBoxOnly ? 'completed' : editable ? activeBoxMode : undefined);
  const boxSearchOperation = boxSearchStage === 'work' ? boxOperation : undefined;
  const searchKey = keyword && id ? JSON.stringify([id,keyword,reload,summaryReload,catalogReload,boxSearchStage,boxSearchOperation]) : '';

  useEffect(() => {
    if (page !== 'jobs' || !queueOpen || !searchKey) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api(department,id,controller.signal,{search:keyword,boxStage:boxSearchStage,boxOperation:boxSearchOperation}).then(result => {
        if (controller.signal.aborted) return;
        const hits = result.hits.filter(hit => supplies.some(item => item.id === hit.supplyId));
        setSearchResults({key:searchKey,...result,hits,total:hits.length === result.hits.length ? result.total : hits.length});
      }).catch(failure => {
        if (controller.signal.aborted) return;
        if (failure.status === 401) onSessionExpired();
        else setSearchResults({key:searchKey,error:failure.message});
      });
    },220);
    return () => { clearTimeout(timer);controller.abort(); };
  }, [department,id,keyword,onSessionExpired,page,queueOpen,searchKey,supplies,boxSearchStage,boxSearchOperation]);

  const boxAction = showTake ? 'take' : boxOperation;
  const boxSubmitLabel = showTake ? 'Взять в работу' : boxOperation === 'cut' ? 'Записать порезку' : 'Записать печать';
  const groups = isRoll ? rollGroups : boxGroups;
  const queueSourceRows = useMemo(() => completedBoxOnly || browseIncompleteBox
    ? rows.filter(row => boxWorkComplete(row,rowRecords(draftWork,id,row.id)) === completedBoxOnly) : rows,
    [completedBoxOnly,browseIncompleteBox,rows,draftWork,id]);
  const filterIndex = useMemo(() => buildJobFilterIndex(rows,groups),[rows,groups]);
  const allMatchingRows = useMemo(() => filterJobRows(filterIndex,filters,row => {
    if (machine && printMachineLabel(row.machine) !== machine) return false;
    if (keyword && !matchesArticle(row,keyword)) return false;
    return !isRoll || !rollQuery.trim() || row.rolls?.some(roll => matchesRoll(roll,rollQuery));
  }),[filterIndex,filters,machine,keyword,isRoll,rollQuery]);
  const matchingRows = useMemo(() => {
    if (queueSourceRows === rows) return allMatchingRows;
    const scopedIds = new Set(queueSourceRows.map(row => row.id));
    return allMatchingRows.filter(row => scopedIds.has(row.id));
  },[allMatchingRows,queueSourceRows,rows]);
  const machines = useMemo(() => isRoll ? empty : [...new Set(queueSourceRows.map(row => printMachineLabel(row.machine)).filter(Boolean))]
    .sort((a,b) => a.localeCompare(b,'ru')),[isRoll,queueSourceRows]);

  const boxChoices = useMemo(() => showTake || showBoxWork ? new Map(matchingRows.map(row => [row.id,
    boxQueueChoice(row,rowRecords(draftWork,id,row.id),boxAction,working,boxScope),
  ])) : null,[showTake,showBoxWork,matchingRows,draftWork,id,working,boxAction,boxScope]);
  const boxCounts = useMemo(() => {
    if (isRoll || !loadedDetails || loadedDetails.partial) return null;
    const counts = {take:0, work:0, correct:0, print:0, cut:0};
    for (const row of allMatchingRows) {
      const records = rowRecords(draftWork,id,row.id);
      const complete = boxWorkComplete(row,records);
      if (complete) counts.correct++;
      if (!editable) {
        if (!complete) counts.take++;
        continue;
      }
      const appears = action => boxQueueVisible(row,records,action,working,boxScope);
      const print = appears('print');
      const cut = appears('cut');
      if (appears('take')) counts.take++;
      if (print) counts.print++;
      if (cut) counts.cut++;
      if (print || cut) counts.work++;
    }
    return counts;
  },[isRoll,loadedDetails,allMatchingRows,draftWork,id,editable,working,boxScope]);
  const rollChoices = useMemo(() => editable && isRoll
    ? new Map(rows.map(row => {
      const choice = rollWorkChoice(row,rollQuery,working,{includeCut:false});
      return [row.id,layoutBlockReason(row) ? {...choice,unassigned:0,needsAssignment:false} : choice];
    })) : null,
    [editable,isRoll,rows,rollQuery,working]);
  const rollStages = useMemo(() => isRoll
    ? new Map(rows.map(row => [row.id,row.stockArchived ? 'completed' : rollQueueStage(row,rowRecords(draftWork,id,row.id))])) : null,
    [isRoll,rows,draftWork,id]);
  const searchingRoll = isRoll && Boolean(keyword || rollQuery.trim());
  const rollStageCounts = useMemo(() => {
    if (!rollStages || !loadedDetails || loadedDetails.partial) return null;
    return rollQueueCounts(rollStages,matchingRows);
  }, [rollStages,loadedDetails,matchingRows]);
  // Follow the open article when its actual work stage changes, including hits from another supply.
  const articleRollStage = !batchView ? rollStages?.get(articleId) : undefined;
  const preferredRollStage = selectedRollStage ??
    (printingListStatus(pickerSupply) === 'completed' ? 'completed' : 'to-print');
  const rollStage = articleRollStage ?? (searchingRoll && !rollSearchStageChosen
    ? rollSearchStage(preferredRollStage,rollStageCounts) : preferredRollStage);
  const sortBoxArticles = !isRoll && boxArticleOrder === 'article';
  const queueRows = useMemo(() => {
    const ordered = rollStages ? matchingRows.filter(row => rollStages.get(row.id) === rollStage)
      : sortBoxArticles ? sortJobRowsByArticle(matchingRows) : matchingRows;
    return prioritizeUrgentStockRows(ordered);
  },[rollStages,rollStage,matchingRows,sortBoxArticles,stock]);
  const selectable = !!(boxChoices || (rollChoices && rollStage !== 'completed'));
  const eligible = useMemo(() => new Set((selectable ? queueRows : [])
    .filter(row => {
      if (isRoll) {
        const stage = rollStages.get(row.id);
        return stage !== 'completed' && !(stage === 'to-print' && layoutBlockReason(row)) &&
          rollChoiceMatches(rollChoices.get(row.id),'print');
      }
      return !boxChoices.get(row.id).error && !(waitsForBoxLayout && layoutBlockReason(row));
    })
    .map(row => row.id)),[selectable,queueRows,isRoll,rollStages,rollChoices,boxChoices,waitsForBoxLayout]);
  const queueOperation = showBoxWork ? boxOperation : '';
  const visible = boxChoices ? queueRows.filter(row =>
    boxQueueVisible(row,rowRecords(draftWork,id,row.id),boxAction,working,boxScope,boxChoices.get(row.id))) : queueRows;
  const needsBoxIntake = showBoxWork && boxOperation === 'print' && !visible.length &&
    matchingRows.some(row => boxPrintUsesIntake(row,boxScope) && !row.stockArchived &&
      !layoutBlockReason(row) && !boxTakeBlockReason(row,rowRecords(draftWork,id,row.id),working));
  const needsBoxLayout = showBoxWork && boxOperation === 'print' && !visible.length &&
    matchingRows.some(row => !row.stockArchived && layoutBlockReason(row));
  const filteringRoll = searchingRoll || isRoll && Object.values(filters).some(values => values.length);
  const otherRollMatches = filteringRoll && !visible.length && rollStageCounts
    ? rollQueues.filter(([stage]) => stage !== rollStage && rollStageCounts[stage] > 0).map(([stage,label]) => `«${label}» (${rollStageCounts[stage]})`)
    : [];
  const rollEmptyMessage = filteringRoll && rollStageCounts
    ? (otherRollMatches.length ? `Совпадения в других вкладках: ${otherRollMatches.join(', ')}.` : 'В этом списке совпадений нет.')
    : rollQueueEmpty[rollStage];
  const emptyQueue = showTake ? 'Нет доступных артикулов для взятия в работу.' : showBoxWork
    ? (boxOperation === 'cut' ? 'Нет доступного остатка для порезки.' :
      needsBoxIntake ? 'Сначала возьмите артикулы во вкладке «В работу».' :
      needsBoxLayout ? 'Артикулы, которые ждут макета, видны во вкладке «В работу».' : 'Нет доступного остатка для печати.')
    : isRoll ? rollEmptyMessage : completedBoxOnly && !queueSourceRows.length
      ? 'Пока нет полностью напечатанных и порезанных позиций.' : undefined;
  const selected = selectedJobRows(visible,checked,eligible);
  const activeRow = queueSourceRows.find(row => row.id === articleId);
  const recordsForRow = rowId => rowRecords(draftWork,id,rowId);
  const blocked = !!pendingWork || busy;
  const canTakeArticle = activeRow && (showTake || showBoxWork) && !activeRow.stockArchived &&
    !boxTakeBlockReason(activeRow,recordsForRow(activeRow.id),working) && !layoutBlockReason(activeRow);
  const boxBatch = !!boxChoices && selected.length > 0 && batchView;
  const rollSelection = rollChoices ? selected.map(row => rollChoices.get(row.id)) : empty;
  const rollWorkSelection = rollSelection.filter(choice => rollChoiceMatches(choice,'print'));
  const assignmentRows = rollSelection.filter(choice => choice.unassigned > 0).map(choice => choice.row);
  const allocationOpen = allocate && assignmentRows.length > 0;
  const rollBatch = working && rollSelection.length > 0 && batchView && !allocationOpen;
  const batchDetails = boxBatch || rollBatch || allocationOpen;
  const hasDetail = !!((completedBoxOnly ? activeRow : articleId) || batchDetails || feedback);
  const detailVisible = detailOpen && hasDetail;
  const detailArticle = batchDetails ? undefined : activeRow;

  function clearSelection() {
    if (isRoll) setRollStage(rollStage);
    setChecked(new Set());
    setDrafts({});
    setBatchView(true);
    setAllocate(false);
    setFeedback(null);
  }

  function changeBoxArticleOrder(order) {
    setBoxArticleOrder(order);
    try { localStorage.setItem(boxArticleOrderKey,order); }
    catch { /* The preference remains available in the current tab. */ }
    queuePane.current?.scrollTo(0,0);
  }

  function chooseBoxMode(mode) {
    if (boxMode === mode) return;
    setJobLink(null);
    clearSelection();
    if (boxScope || mode === 'correct') {
      setArticleId('');
      setDetailOpen(false);
    }
    setEmployee('');
    if (mode === 'work') setBoxOperation('print');
    setBoxMode(mode);
    queuePane.current?.scrollTo(0,0);
  }

  function chooseRollStage(stage) {
    setRollSearchStageChosen(true);
    if (rollStage === stage) {
      setRollStage(stage);
      return;
    }
    setJobLink(null);
    clearSelection();
    setArticleId('');
    setDetailOpen(false);
    setRollStage(stage);
    queuePane.current?.scrollTo(0,0);
  }

  function resetScope(keepQuery) {
    clearSelection();
    setRollStage(null);
    setRollSearchStageChosen(false);
    setArticleId('');
    setDetailOpen(false);
    setMachine('');
    setFilters({});
    if (!keepQuery) setQuery('');
    setRollQuery('');
    setSharedName('');
  }

  function closeShipments() {
    setShipmentsOpen(false);
    shipmentButton.current?.focus({preventScroll:true});
  }

  function showStockIntake() {
    setBoxMode('take');
  }

  function chooseJobSource(nextStock) {
    if (blocked || savingSheets) return;
    if (page === 'sheets') setPage('jobs');
    if (nextStock === stock) return;
    setJobLink(null);
    resetScope(false);
    setEmployee('');
    if (nextStock) {
      showStockIntake();
      setChosenSupplies(previous => ({...previous,true:undefined}));
    }
    setStock(nextStock);
    setQueueOpen(true);
    queuePane.current?.scrollTo(0,0);
  }

  function rememberSupply(supplyId) {
    setChosenSupplies(previous => ({...previous,[stock]:supplyId}));
  }

  function chooseSupply(item, keepQuery = false) {
    if (busy) return;
    setJobLink(null);
    if (item.id !== id) {
      resetScope(keepQuery);
      if (stock) showStockIntake();
      queuePane.current?.scrollTo(0,0);
    }
    rememberSupply(item.id);
    setQueueOpen(true);
  }

  const focusArticlePane = useCallback(() => {
    if (window.matchMedia('(max-width: 900px)').matches) {
      requestAnimationFrame(() => articlePane.current?.scrollIntoView({block:'start'}));
    }
  },[]);

  const openArticle = useCallback(rowId => {
    setJobLink(null);
    setArticleId(rowId);
    setDetailOpen(true);
    setAllocate(false);
    setBatchView(false);
    articlePane.current?.scrollTo(0,0);
    focusArticlePane();
  },[focusArticlePane]);

  useEffect(() => {
    if (!jobLink || busy || page !== 'jobs') return;
    if (!linkedSupply) {
      if (metadata && (!metadata.supportsSupplyPreview || metadata.summaryLoaded)) setJobLink(null);
      return;
    }
    if (!loadedDetails || loadedDetails.partial || loadedDetails.retryAfterMs > 0) return;
    const row = linkedPrintingPosition(rows,loadedDetails.delivery?.market ?? linkedSupply.market,jobLink);
    if (!row) {
      setJobLink(null);
      return;
    }
    setQuery(row.article);
    if (!isRoll) {
      const records = rowRecords(draftWork,id,row.id);
      const stage = boxQueueStage(row,records,boxScope);
      if (stage === 'completed') setBoxMode('correct');
      else if (editable && stage === 'work') {
        setBoxMode('work');
        setBoxOperation(boxWorkRemaining(row,records,'cut',boxScope) > 0 ? 'cut' : 'print');
      } else if (stage === 'take') setBoxMode('take');
    }
    openArticle(row.id);
  },[jobLink,busy,page,linkedSupply,metadata,loadedDetails,rows,isRoll,draftWork,id,editable,working,boxScope,openArticle]);

  function openSearchMatch(match) {
    if (busy) return;
    const item = supplies.find(supply => supply.id === match.supplyId);
    if (!item) {
      setSummaryReload(value => value+1);
      return;
    }
    chooseSupply(item,true);
    if (completedBoxOnly) setBoxMode('correct');
    else if (!isRoll && boxSearchStage === 'work') {
      setBoxMode('work');
      const scope = boxStockScope(item);
      setBoxOperation(boxWorkRemaining(match,[],'print',scope) > 0 || !(match.cutAvailable > 0) ? 'print' : 'cut');
    }
    openArticle(match.rowId);
  }

  function closeDetail() {
    setDetailOpen(false);
    detailButton.current?.focus({preventScroll:true});
  }

  function openRollAllocation() {
    setAllocate(true);
    setDetailOpen(true);
    setFeedback(null);
    focusArticlePane();
  }

  function toggleCheck(rowId) {
    if (busy || !eligible.has(rowId)) return;
    if (isRoll) setRollStage(rollStage);
    setFeedback(null);
    setBatchView(true);
    setDetailOpen(true);
    setChecked(previous => {
      const next = new Set(previous);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }

  function selectQueue() {
    if (isRoll) setRollStage(rollStage);
    setChecked(new Set(eligible));
    setBatchView(true);
    setDetailOpen(true);
    setFeedback(null);
  }

  function resetJobFilters(key) {
    if (busy) return;
    clearSelection();
    setFilters(previous => key ? {...previous,[key]:[]} : {});
    queuePane.current?.scrollTo(0,0);
  }

  function toggleFilter(key,value) {
    if (busy) return;
    clearSelection();
    queuePane.current?.scrollTo(0,0);
    setFilters(previous => {
      const options = previous[key] || [];
      return {...previous,[key]:options.includes(value) ? options.filter(option => option !== value) : [...options,value]};
    });
  }

  function changeDraft(rowId,patch) {
    setFeedback(null);
    setDrafts(previous => ({...previous,[rowId]:{...previous[rowId],...patch}}));
  }

  function commit(key, value, update) {
    localStorage.setItem(key,JSON.stringify(value));
    update(value);
  }

  async function sendWork(request, retry = false) {
    const legacy = pendingOperation(previousPendingKey);
    const hasLegacy = supplyIds.has(legacy?.supplyId);
    if (writing.current || (!retry && (pendingOperation(pendingKey) || hasLegacy))) {
      throw new Error('Сначала проверьте предыдущую запись.');
    }
    writing.current = true;
    setBusy(true);
    function saveCheckpoint(value) {
      localStorage.setItem(pendingKey,JSON.stringify(value));
      setPendingWork(value);
    }
    async function send(payload) {
      const response = await fetch('/api/printing-write',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...payload,department,checking:retry})});
      if (response.status === 401) {
        onSessionExpired();
        throw new Error('Сеанс завершён. Войдите и повторите тот же запрос.');
      }
      const result = await response.json();
      if (result.uncertain || (!response.ok && !result.rejected)) {
        throw new Error(result.message || 'Журнал не подтвердил результат. Повторите тот же запрос.');
      }
      return result;
    }
    try {
      saveCheckpoint(request);
      const reply = department === 'box' && request.items?.length > BOX_GATEWAY_BATCH
        ? await submitBoxBatch(request,send,saveCheckpoint) : await send(request);
      localStorage.removeItem(pendingKey);
      setPendingWork(null);
      if (hasLegacy && JSON.stringify(legacy) === JSON.stringify(request)) {
        localStorage.removeItem(previousPendingKey);
        setPreviousPending(null);
      }
      if (reply.rejected) {
        setReload(value => value+1);
        const failure = new Error(reply.message || 'Журнал отклонил запись.');
        if (isRoll && request.operation === 'print' && failure.message === 'Проверьте листы на изделие, ширину и высоту.' &&
            window.location.hostname.toLowerCase() === 'zzz') {
          const rowIds = new Set(request.items.map(item => item.rowId));
          const [row] = rowIds;
          if (rowIds.size === 1 && row) {
            const params = new URLSearchParams({page:'printing-parameters',supply:request.supplyId,row});
            failure.repairUrl = `https://zzz:8671/?${params}`;
          }
        }
        throw failure;
      }
      workGeneration.current++;
      if (isRoll && request.supplyId === id) rememberSupply(id);
      setLoaded(current => {
        if (current?.id !== request.supplyId) return current;
        const patches = new Map((reply.patches || []).map(patch => [patch.id,patch]));
        for (const result of reply.results || []) {
          if (!result.ok) continue;
          const row = current.rows.find(item => item.id === result.rowId);
          if (!row) continue;
          const factor = isXerox(row) ? unitFactor(row,'sheets') : 1;
          if (factor) {
            const pieces = value => value == null ? null : value * factor;
            patches.set(row.id,{taken:pieces(result.totals.taken),printed:pieces(result.totals.printed),
              cut:pieces(result.totals.cut),workRevision:result.workRevision ?? row.workRevision});
          }
        }
        return {...current,confirmedWrite:patches.size > 0,rows:current.rows.map(row => ({...row,...patches.get(row.id)}))};
      });
      setSummaryReload(value => value+1);
      if (retry || request.command === 'correct' || request.command === 'delete-roll') setReload(value => value+1);
      return reply;
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  async function saveCorrection(item) {
    if (blocked || !canCorrect || !id || !activeRow || activeRow.stockArchived) throw new Error('Откройте актуальный артикул перед исправлением.');
    if (boxCorrections) setBoxMode('correct');
    const reply = await sendWork({supplyId:id,command:'correct',requestId:crypto.randomUUID(),items:[item]});
    const patch = reply.patches?.find(row => row.id === activeRow.id);
    if (boxCorrections && patch && !boxWorkComplete({...activeRow,...patch})) {
      setArticleId('');
      setFeedback({value:reply.message || 'Исправление сохранено.'});
    }
    return reply.message;
  }

  function getRollDeletion(roll) {
    const warehouseStock = supply.kind === 'stock' && supply.stockDestination === 'warehouse';
    const key = rollGroupKey(roll,warehouseStock);
    if (!key) return null;
    const parts = rows.filter(row => !row.stockArchived).flatMap(row => (row.rolls ?? [])
      .filter(part => rollGroupKey(part,warehouseStock) === key)
      .map(part => ({row,part})));
    if (!parts.length) return null;
    const articles = new Map();
    for (const {row,part} of parts) {
      if (!articles.has(row.id)) articles.set(row.id,{rowId:row.id,article:row.article,quantity:0,items:[],error:''});
      const article = articles.get(row.id);
      article.quantity += part.quantity;
      article.items.push({rowId:row.id,revision:row.workRevision,rollId:part.id});
      if (part.legacyOnly) article.error = 'Архивная запись';
      else if (part.printed > 0 || part.cut > 0) article.error ||= 'Уже есть печать или порезка';
      else if (!rollCanDelete(part) || !Number.isSafeInteger(row.workRevision)) article.error ||= 'Обновите поставку';
    }
    return {
      articles:[...articles.values()],
      cutterStarted:parts.some(({part}) => part.cutterStart),
    };
  }

  async function saveRollDeletion(items, selection) {
    if (blocked || !canDeleteRoll || !id) throw new Error(stock
      ? 'Откройте актуальный список запасов перед удалением рулона.'
      : 'Откройте актуальную поставку перед удалением рулона.');
    const reply = await sendWork({supplyId:id,command:'delete-roll',requestId:crypto.randomUUID(),items,selection});
    const updatedArticle = reply.patches?.find(row => row.id === articleId);
    if (updatedArticle && rollQuery.trim() && !updatedArticle.rolls?.some(roll => matchesRoll(roll,rollQuery))) {
      setRollQuery('');
    }
    return reply.message || (selection ? 'Артикулы убраны из рулона.' : 'Рулон удалён.');
  }

  const batchSummary = results => {
    const failures = results.filter(result => !result.ok);
    const count = results.length - failures.length;
    return {error:!!failures.length,value:'Записано в журнал бокса: '+count+' поз.'+
      (failures.length ? ' '+failures.map(result => (result.article || rows.find(row => row.id === result.rowId)?.article || 'Позиция')+
        ' — '+result.error).join(' ') : '')};
  };

  async function retryWork() {
    setDetailOpen(true);
    try {
      const reply = await sendWork(pendingWork,true);
      clearSelection();
      setFeedback(reply.results ? batchSummary(reply.results) : {value:reply.message || 'Журнал подтвердил запись.'});
    } catch (failure) { setFeedback({error:true,value:failure.message}); }
  }

  async function handleBoxBatch() {
    if (blocked || !boxBatch || !employee.trim() || (employees && !employees.some(item => item.id === employee))) return;
    try {
      const previous = working ? empty : readLocal(workKey);
      const at = new Date().toISOString();
      const entries = selected.flatMap(row => {
        const layoutIssue = waitsForBoxLayout && layoutBlockReason(row);
        if (layoutIssue) throw new Error(row.article + ' — ' + layoutIssue);
        const records = rowRecords(previous,id,row.id);
        const result = showTake ? takeEntry(row,records,drafts[row.id]) : boxWorkEntry(row,records,boxOperation,working,boxScope);
        if (result.error) throw new Error(row.article + ' — ' + result.error);
        return result.skip ? [] : [{
          ...result,id:crypto.randomUUID(),supplyId:id,rowId:row.id,article:row.article,
          operation:boxAction,employee:employee.trim(),rollId:'',rollName:'',at,
        }];
      });
      if (!entries.length) throw new Error('Выбранные позиции уже взяты в работу на весь план.');
      if (working) {
        const positions = new Map(selected.map(row => [row.id,row]));
        const result = await sendWork({supplyId:id, command:'work', items:entries.map(entry => ({
          rowId:entry.rowId,requestId:entry.id,action:entry.operation,employeeId:entry.employee,
          fingerprint:positions.get(entry.rowId).fingerprint, unit:entry.unit, quantity:entry.quantity,
        }))});
        clearSelection();
        setFeedback(batchSummary(result.results));
        if (result.results.some(item => !item.ok)) setReload(value => value+1);
        return;
      }
      commit(workKey,[...entries,...previous],setWork);
      clearSelection();
      setFeedback({value:(showTake ? 'Локально взято в работу: ' : 'Записано в локальный журнал: ')+entries.length+' поз.'});
    } catch (failure) { setFeedback({error:true,value:failure.message || 'Не удалось записать работу.'}); }
  }

  async function handleCreate(requests, shared) {
    if (!editable || !isRoll || !id || !requests.length) throw new Error('Выберите артикулы открытой поставки.');
    const previous = working ? empty : readLocal(rollKey);
    const indexed = new Map((sourceRows || []).map(row => [row.id,row]));
    const used = new Set();
    const batches = requests.map(({rowId,draft}) => {
      const source = indexed.get(rowId);
      if (!source || source.stockArchived || used.has(rowId)) throw new Error('Обновите список выбранных артикулов.');
      used.add(rowId);
      const row = mergeRolls(source,previous,id);
      const issue = layoutBlockReason(withQueueLayout(row,queueLayouts));
      if (issue) throw new Error(row.article + ' — ' + issue);
      const valid = rollDraft(row,draft,shared);
      if (valid.error) throw new Error(row.article + ' — ' + valid.error);
      return {row,valid};
    });
    if (batches.reduce((sum,batch) => sum + batch.valid.count,0) > MAX_ROLLS) throw new Error('За один раз можно создать до 500 рулонов.');
    if (working) {
      const result = await sendWork({supplyId:id, command:'create',requestId:crypto.randomUUID(),
        items:batches.map(({row,valid}) => ({rowId:row.id,...valid,expectedPlan:row.plan,
          expectedAllocated:row.rolls.reduce((sum,roll) => sum+roll.quantity,0)}))});
      const previousIds = new Set(batches.flatMap(({row}) => row.rolls.map(roll => roll.id)));
      const created = (result.patches || []).flatMap(patch => patch.rolls.filter(roll => !previousIds.has(roll.id)));
      if (created.length) setRollStage('printing');
      return created;
    }
    const created = batches.flatMap(({row,valid}) => newRolls(row,valid,id));
    commit(rollKey,[...previous,...created],setLocalRolls);
    if (created.length) setRollStage('printing');
    return created;
  }

  async function saveSelectedRolls() {
    if (!allocationOpen || blocked) return;
    try {
      const result = await handleCreate(assignmentRows.map(row => ({rowId:row.id,draft:drafts[row.id]})),rollMode === 'shared' ? sharedName : undefined);
      setAllocate(false);
      setDrafts({});
      setSharedName('');
      setBatchView(true);
      setFeedback({value:(working ? 'Создано рулонов: ' : 'Локально создано рулонов: ')+result.length+'. Артикулов: '+assignmentRows.length+'.'});
    } catch (failure) { setFeedback({error:true,value:failure.message || 'Не удалось создать рулоны.'}); }
  }

  async function saveRollBatch(entries) {
    if (!rollBatch || blocked || !entries.length || entries.length > MAX_ROLLS) return;
    const items = entries.map(({rowId,rollId,quantity,expectedQuantity,expectedActual}) =>
      ({rowId,rollId,quantity,expectedQuantity,expectedActual}));
    try {
      const result = await sendWork({
        supplyId:id,command:'work-many',requestId:crypto.randomUUID(),operation:'print',items,
      });
      const total = items.reduce((sum,item) => sum + item.quantity,0);
      clearSelection();
      setFeedback({value:'Печать записана · '+showAmount(total)+' шт. · позиций '+result.confirmed});
    } catch (failure) {
      setFeedback({error:true,value:failure.message || 'Не удалось записать работу по выбранным рулонам.',repairUrl:failure.repairUrl});
    }
  }

  async function saveWork(entry) {
    const source = sourceRows?.find(row => row.id === entry.rowId);
    if (!source || source.stockArchived || !editable || entry.supplyId !== id) throw new Error('Откройте артикул заново.');
    if (isRoll && entry.operation !== 'print') throw new Error('Порезку рулонов записывает резчик.');
    const layoutIssue = !isRoll && entry.operation !== 'cut' &&
      layoutBlockReason(withQueueLayout(source,queueLayouts));
    if (layoutIssue) throw new Error(layoutIssue);
    const previous = working ? empty : readLocal(workKey);
    const records = rowRecords(previous,id,entry.rowId);
    const row = mergeRolls(source,working ? empty : readLocal(rollKey),id);
    if (!isRoll && entry.operation !== 'take' && boxQueueStage(row,records,boxScope) !== 'work')
      throw new Error('Сначала возьмите артикул в работу.');
    const roll = row.rolls?.find(item => item.id === entry.rollId);
    if (isRoll && (!roll || rollEmployee(roll,row,entry.operation) !== entry.employee)) {
      throw new Error('Рулон или сотрудник изменился. Откройте артикул заново.');
    }
    const target = roll || row;
    const current = operation => {
      const value = operation === 'print' ? target.printed : target.cut;
      return value == null ? null : value + records.filter(r => r.rollId === entry.rollId && r.operation === operation)
        .reduce((sum,r)=>sum+r.pieces,0);
    };
    const printed = current('print');
    const cut = current('cut');
    const remaining = isRoll ? workRemaining(entry.operation,roll.quantity,printed,cut) :
      entry.operation === 'take' ? takeRemaining(row,records) : boxWorkRemaining(row,records,entry.operation,boxScope);
    if (remaining == null || entry.pieces - remaining > 1e-8) throw new Error('Доступное количество изменилось. Проверьте остаток.');
    if (working) {
      const item = {rowId:entry.rowId,quantity:entry.quantity};
      const reply = await sendWork(isRoll ? {
        supplyId:id,command:'work',requestId:entry.id,operation:entry.operation,
        items:[{...item,rollId:roll.id,expectedQuantity:roll.quantity,expectedActual:entry.operation === 'print' ? printed : cut}],
      } : {supplyId:id, command:'work',items:[{...item,requestId:entry.id,action:entry.operation,
        employeeId:entry.employee,unit:entry.unit,fingerprint:row.fingerprint}]});
      if (reply.results && !reply.results[0]?.ok) throw new Error(reply.results[0]?.error || 'Запись отклонена журналом бокса.');
      return reply.skipped ? 'Операция уже завершена.' : 'РИТМ подтвердил запись.';
    }
    commit(workKey,[entry,...previous],setWork);
    return 'Работа записана в локальный журнал.';
  }

  async function takeActiveArticle(draft) {
    if (blocked || !canTakeArticle || !employee.trim()) return;
    try {
      const entry = takeEntry(activeRow,recordsForRow(activeRow.id),draft);
      if (entry.error) throw new Error(entry.error);
      if (entry.skip) return;
      const requestId = crypto.randomUUID();
      const message = await saveWork({ ...entry,id:requestId,supplyId:id,rowId:activeRow.id,article:activeRow.article,
        operation:'take',employee:employee.trim(),rollId:'',rollName:'',at:new Date().toISOString() });
      setDrafts({});
      setEmployee('');
      if (showTake) {
        setBoxMode('work');
        setBoxOperation('print');
      }
      setFeedback(message === 'Операция уже завершена.' ? {value:message} : {
        value:showAmount(entry.pieces)+' шт. взято в работу',intake:true,key:requestId,
      });
    } catch (failure) { setFeedback({error:true,value:failure.message}); }
  }

  const openSheets = department === 'box' && metadata?.fbsFboSheets === true ? () => setPage('sheets') : undefined;
  const deskClass = page === 'jobs' ? (isRoll ? 'roll-desk' : 'box-desk') : '';

  return <>
    <PrintingHeader title={printingDepartments[department]} className={deskClass ? deskClass+'-header' : ''}>
      {themeControl}
      {!readOnly && <button className="link" type="button" aria-pressed={page === 'journal'} disabled={savingSheets}
        onClick={() => setPage(page === 'journal' ? 'jobs' : 'journal')}>
        {page === 'journal' ? 'К заданиям' : 'Журнал печати'}
      </button>}
      {areaControl?.(busy || savingSheets || loggingOut)}
      <button className="link" type="button" disabled={busy || savingSheets || loggingOut || switchingArea} onClick={onLogout}>{loggingOut ? 'Выходим…' : 'Выйти'}</button>
    </PrintingHeader>
    <main className={'print-main'+(deskClass ? ' '+deskClass : '')} data-department={department}>
      {accessError && <p className="notice error" role="alert">{accessError}</p>}
      {pendingWork && <p className="notice" role="status">{busy ? 'Ждём подтверждение из журнала.' : 'Нужно проверить результат предыдущей записи.'}{' '}
        <button className="outline" disabled={busy || !working} onClick={retryWork}>Повторить тот же запрос</button></p>}
      {(!readOnly || page === 'journal') && <div hidden={page !== 'journal'}>
        <PrintingJournal department={department} onSessionExpired={onSessionExpired}
          active={page === 'journal'} prefetch={!!loadedDetails && working && !busy} refreshVersion={reload}/>
      </div>}
      {page === 'journal' ? null : page === 'sheets' ?
        <div className="fbs-workspace">
          <JobSourceTabs stock={stock} sheets stockTakeCount={stockTakeCount} onChange={chooseJobSource}
            onOpenSheets={openSheets} disabled={blocked || savingSheets}/>
          <FbsFboSheets onSessionExpired={onSessionExpired} saving={savingSheets} onSavingChange={setSavingSheets}/>
        </div> : <>
        {!loadedDetails && recent && <span className="quiet" role="status">Обновляем состав поставки…</span>}
        {(metadata?.stale || !loadedDetails && preview?.stale) && <p className="notice">РИТМ отдаёт предыдущий снимок. Часть данных может быть устаревшей.</p>}
        <div className="workspace-toolbar">
          <button className="outline supply-current" type="button" ref={shipmentButton} aria-expanded={shipmentsOpen}
              disabled={!metadata || busy} aria-controls="shipment-picker"
              onClick={() => setShipmentsOpen(open => !open)}>
            <span className="quiet">{stock ? 'Список запасов' : 'Поставка'}</span>
            <strong>{supplyLabel(supply) || '—'}</strong>
            <span className="supply-chevron" aria-hidden="true"/>
          </button>
          <button className="outline pane-toggle" type="button" aria-expanded={queueOpen} aria-controls="article-queue"
            onClick={() => setQueueOpen(open => !open)}>Список артикулов</button>
          {hasDetail && <button className="outline pane-toggle" type="button" ref={detailButton}
            aria-expanded={detailVisible} aria-controls="article-details" disabled={busy}
            onClick={() => {
              setDetailOpen(open => !open);
              if (!detailVisible) focusArticlePane();
            }}>{detailArticle?.article || 'Рабочая панель'}</button>}
        </div>
        <div className="printing-workspace" data-shipments-open={shipmentsOpen} data-queue-open={queueOpen} data-detail-open={detailVisible}>
          <aside className="shipment-sidebar" id="shipment-picker" aria-label={stock ? 'Запасы' : 'Поставки'} hidden={!shipmentsOpen}
            onKeyDown={event => { if (event.key === 'Escape') closeShipments(); }}>
            {metadata && <ShipmentPicker key={department+':'+stock} supplies={pickerSupplies} current={pickerSupply}
              loading={summaryLoading} stale={metadata.stale || !!error} busy={busy} onPick={chooseSupply}
              isRoll={isRoll} stock={stock} stockTakeCount={stockTakeCount}
              onChangeSource={chooseJobSource} sourceDisabled={blocked} onOpenSheets={openSheets} deadlineNow={deadlineNow}/>}
          </aside>
          <section className="queue-pane" id="article-queue" aria-labelledby="queue-title" ref={queuePane} hidden={!queueOpen}>
              <div className="queue-toolbar">
                <div className="queue-heading">
                  <h1 id="queue-title">{stock ? supplyLabel(supply) || 'Запасы' : 'Задания на печать'}</h1>
                  <div className="queue-heading-actions">
                    {!stock && <ShipmentDeadline supply={pickerSupplies.find(item => item.id === id)} now={deadlineNow} detailed/>}
                    <button className="link refresh" type="button" disabled={busy}
                      onClick={() => { clearSelection();setReload(value => value+1); }}>Обновить</button>
                  </div>
                </div>
                {openSheets && metadata?.fboSupplySheets === true && !stock && id && <FboSupplyPlan key={id} supplyId={id} canEdit={supply.status === 'open' && !readOnly}
                  refreshVersion={reload} onSessionExpired={onSessionExpired}/>}
                {id && <div className="queue-search">
                    {isRoll && <SearchField label="Поиск по рулонам"
                      value={rollQuery} onChange={event => {
                        clearSelection();setRollSearchStageChosen(false);setRollQuery(event.target.value);
                      }}/>}
                    <SearchField label="Артикул или название" value={query}
                      maxLength={160} onChange={event => {
                        clearSelection();
                        if (isRoll) setRollSearchStageChosen(false);
                        setQuery(event.target.value);
                        queuePane.current?.scrollTo(0,0);
                      }}/>
                    {details && (isRoll ?
                      <RollJobFilters key={id} groups={groups} options={filterIndex.options} filters={filters}
                        onToggle={toggleFilter} onReset={resetJobFilters} disabled={busy} catalog={loadedDetails?.catalog}/> :
                      <div className="queue-filters">
                        <select aria-label="Станок" value={machine} disabled={busy}
                          onChange={event => { clearSelection();setMachine(event.target.value); }}>
                          <option value="">Все станки</option>
                          {machines.map(option => <option key={option}>{option}</option>)}
                        </select>
                        <JobFilters title="Расширение печати" groups={boxExtensionGroups} options={filterIndex.options}
                          filters={filters} onToggle={toggleFilter} onReset={() => resetJobFilters('extension')}
                          resetLabel="Снять выбор" disabled={busy}/>
                        <select aria-label="Сортировка артикулов" value={boxArticleOrder} disabled={busy}
                          onChange={event => changeBoxArticleOrder(event.target.value)}>
                          <option value="default">Порядок задания</option>
                          <option value="article">По артикулу</option>
                        </select>
                        <JobFilters groups={boxOtherGroups} options={filterIndex.options} filters={filters} onToggle={toggleFilter}
                          onReset={resetJobFilters} disabled={busy}/>
                      </div>)}
                </div>}
                   {isRoll && details && <div className="queue-mode-controls">
                    <div className="segments roll-queue-tabs" role="group" aria-label="Режим списка рулонной печати">
                      {rollQueues.map(([stage,label]) =>
                        <button key={stage} type="button" aria-pressed={rollStage === stage} disabled={busy}
                          onClick={() => chooseRollStage(stage)}>
                          {label}
                          <QueueCount count={rollStageCounts?.[stage]}/>
                        </button>)}
                    </div>
                  </div>}
                  {!isRoll && (editable || canCorrect) && <div className="queue-mode-controls">
                    <div className="segments box-queue-tabs" role="group" aria-label="Режим бокса">
                      <button type="button" disabled={busy || !canBrowseBoxWork} aria-pressed={activeBoxMode === 'take'}
                        onClick={() => chooseBoxMode('take')}>В работу<QueueCount count={boxCounts?.take}/></button>
                      <button type="button" disabled={busy || !editable} aria-pressed={showBoxWork}
                        onClick={() => chooseBoxMode('work')}>Печать и порезка<QueueCount count={boxCounts?.work}/></button>
                      {canCorrect && <button type="button" disabled={busy} aria-pressed={boxCorrections}
                        onClick={() => chooseBoxMode('correct')}>Завершено<QueueCount count={boxCounts?.correct}/></button>}
                    </div>
                    {showBoxWork && <div className="segments box-queue-tabs" role="group" aria-label="Массовая операция">
                      {['print','cut'].map(operation => <button type="button" key={operation} disabled={busy}
                        aria-pressed={boxOperation === operation} onClick={() => {
                          if (boxOperation !== operation) {
                            clearSelection();
                            if (boxScope) {
                              setArticleId('');
                              setDetailOpen(false);
                            }
                            setEmployee('');setBoxOperation(operation);
                            queuePane.current?.scrollTo(0,0);
                          }
                        }}>{operationNames[operation]}<QueueCount count={boxCounts?.[operation]}/></button>)}
                    </div>}
                  </div>}
              </div>
                {error && <p className="notice error" role="alert">{error}</p>}
                {!metadata && !error && <p className="notice" role="status">Загружаем поставки РИТМ…</p>}
                {metadata && !supply && <p className="notice">{stock ? 'Заданий по запасам пока нет.' : 'В этом разделе нет поставок.'}</p>}
                {id && (!loadedDetails || loadedDetails.partial) && !detailError && <p className="notice" role="status">
                  {details ? (isRoll ? 'Подгружаем рулоны и журнал…' : 'Подгружаем рабочий журнал…') :
                    stock ? 'Загружаем артикулы запасов…' : 'Загружаем артикулы поставки…'}</p>}
                {detailError && <p className="notice error" role="alert">{detailError}</p>}
                {searchKey && <OtherShipmentMatches result={searchResults?.key === searchKey ? searchResults : null}
                  busy={busy} onOpen={openSearchMatch} isRoll={isRoll} stock={stock} sortByArticle={sortBoxArticles}/>}
                {details && <>
                  {!details.partial && !details.detailsAvailable && <p className="notice">Дополнительные поля из таблицы пока недоступны.</p>}
                  {details.writeMessage && <p className="notice error" role="alert">{details.writeMessage}</p>}
                  {keyword && <h2 className="search-section-title">{stock ? 'В текущем списке запасов' : 'В текущей поставке'}</h2>}
                  <div className="queue-tools">
                    {selectable && <SelectionBar eligible={eligible.size} count={selected.length} disabled={busy}
                      onSelectAll={selectQueue} onClear={clearSelection}>
                      {!isRoll && selected.length > 0 && <CopyBoxSelection rows={selected} disabled={busy}
                        entryForRow={row => showTake ? takeEntry(row,recordsForRow(row.id),drafts[row.id]) : boxChoices.get(row.id)}/>}
                      {assignmentRows.length > 0 && <button className="link" type="button" disabled={allocationOpen || blocked}
                        onClick={() => openRollAllocation()}>Назначить рулоны</button>}
                      {selected.length > 0 && (!isRoll || working) && <button className="link" type="button" disabled={busy}
                        onClick={() => { setAllocate(false);setBatchView(true);setDetailOpen(true);focusArticlePane(); }}>К выбранным</button>}
                    </SelectionBar>}
                    <span className="queue-count">{visible.length}{visible.length !== queueSourceRows.length && ' из '+queueSourceRows.length} поз.</span>
                  </div>
                  <JobQueue rows={visible} showChecks={selectable} selectionDisabled={busy} chosen={checked} eligible={eligible} emptyMessage={emptyQueue}
                    activeId={detailVisible ? detailArticle?.id : undefined} onOpen={openArticle} onChoose={toggleCheck} recordsForRow={recordsForRow}
                    rollQuery={rollQuery} rollStages={rollStages} rollChoices={rollChoices} boxChoices={boxChoices}
                    showTake={showTake} isBox={!isRoll} boxScope={boxScope} waitsForBoxLayout={waitsForBoxLayout} showRemaining={stock || !!keyword}/>
                </>}
          </section>
          <section className={'detail-pane'+(allocationOpen ? ' allocation-open' : boxBatch || rollBatch ? ' box-batch-open' : activeRow ? ' article-open' : '')}
            id="article-details" aria-label="Рабочая панель" ref={articlePane} hidden={!detailVisible}>
            <button className="link detail-close" type="button" disabled={busy} onClick={closeDetail}>Свернуть панель</button>
            {feedback && <p key={feedback.key} className={'notice '+(feedback.error ? 'error' : 'success')+(feedback.intake ? ' box-intake-success' : '')}
              role={feedback.error ? 'alert' : 'status'}>{feedback.value}{feedback.repairUrl && <> <a href={feedback.repairUrl}
                target="_blank" rel="noopener noreferrer">Исправить в справочнике</a></>}</p>}
            {allocationOpen ? <RollAllocation rows={assignmentRows} drafts={drafts} changeDraft={changeDraft}
              mode={rollMode} setMode={setRollMode} sharedName={sharedName} setSharedName={setSharedName}
              onSave={saveSelectedRolls} onBack={() => setAllocate(false)} blocked={blocked}/> : rollBatch ?
              <RollBatchWork selection={rollWorkSelection}
                onAssign={openRollAllocation} onOpen={openArticle} onSave={saveRollBatch} blocked={blocked}/> :
              boxBatch ? <>
                <h2 className="panel-title">{showTake ? 'Взять в работу' : operationNames[boxOperation]+' по выбранным'}</h2>
                <ul className="box-selection">{selected.map(row => {
                  const entry = boxChoices.get(row.id);
                  return <li key={row.id}>
                    <button className="product" type="button" onClick={() => openArticle(row.id)}>
                      <ProductPhoto key={row.photo} url={row.photo}/>
                      <span className="product-copy"><span className="product-heading"><strong>{row.article}</strong><PrintExtension value={row.extension}/></span><small className="product-name" title={row.name}>{row.name}</small></span>
                    </button>
                    {showTake ? <TakeFields row={row} records={recordsForRow(row.id)} draft={drafts[row.id]}
                      checked={!blocked} onChange={patch => changeDraft(row.id,patch)}/> :
                      <strong className="box-batch-quantity">{showAmount(entry.quantity)} {entry.unit === 'sheets' ? 'л.' : 'шт.'}</strong>}
                  </li>;
                })}</ul>
                <BoxBatchDock count={selected.length} employee={employee} setEmployee={setEmployee}
                  action={handleBoxBatch} employees={employees} blocked={blocked} label={boxSubmitLabel}
                  note={showTake ? 'Пустое количество — весь доступный остаток.' : undefined}/>
              </> : activeRow ? <>
                <ArticleSummary row={activeRow} records={recordsForRow(activeRow.id)} isRoll={isRoll}/>
                <div className="article-scroller" key={JSON.stringify([id,activeRow.id,normalize(rollQuery),!isRoll && activeBoxMode,queueOperation])}>
                  {canTakeArticle && <BoxIntakeForm row={activeRow} records={recordsForRow(activeRow.id)} draft={drafts[activeRow.id]}
                    employee={employee} employees={employees} onEmployee={setEmployee}
                    onChange={patch => changeDraft(activeRow.id,patch)} onSubmit={entry => void takeActiveArticle(entry)} blocked={blocked}/>}
                  {!isRoll && <BoxIntakeEmployees row={activeRow} supply={supply} records={recordsForRow(activeRow.id)}
                    working={working} onSessionExpired={onSessionExpired}/>}
                  <InlineWork row={activeRow} supply={supply} isRoll={isRoll} records={recordsForRow(activeRow.id)} onSave={saveWork} onCreate={handleCreate}
                    rollQuery={rollQuery} working={working} employees={employees} blocked={blocked} boxScope={boxScope}
                    layoutIssue={layoutBlockReason(activeRow)}
                    readOnly={!editable || boxCorrections || activeRow.stockArchived || (!isRoll && !showBoxWork)}
                    onCorrect={canCorrect && !activeRow.stockArchived ? saveCorrection : undefined} correctionsOnly={boxCorrections}
                    getRollDeletion={showRollDeletion && !activeRow.stockArchived ? getRollDeletion : undefined} onDeleteRoll={saveRollDeletion}
                    defaultOperation={queueOperation || undefined}/>
                </div>
              </> : articleId && !feedback && <p className="notice" role="status">
                {detailError || (details ? 'Артикул отсутствует в поставке.' : 'Загружаем артикул…')}</p>}
          </section>
        </div>
      </>}
    </main>
  </>;
}
