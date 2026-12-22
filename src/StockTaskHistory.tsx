import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, ClipboardCheck, ImageOff, RefreshCw, Search } from 'lucide-react';
import { Button, Modal, Notice } from './ui';
import { runStockRequest } from './stockRecovery';
import { stockCloseBatchSize } from '../shared/stockCloseBatch.js';

type Source = { department: 'roll' | 'box'; destination: 'warehouse' | 'urgent'; batchName?: string };
type Task = Source & { id: string; article: string; quantity: number; photoUrl?: string; productName?: string };
type CloseTask = Task & { operationId: string };
type Stage = 'done' | 'partial' | 'not_started' | 'unknown';
type WorkTask = Task & { print: Stage; cut: Stage };
type History = WorkTask & { date: string; manager: string | null; event?: 'close'; closedAt?: string; readyId?: string; currentPlan?: number | null };
type StockTasks = { entries: History[]; active?: WorkTask[]; completed?: History[]; ready: Task[]; checking: CloseTask[]; unavailable: Source[] };
type CloseBatch = { tasks: CloseTask[]; next: number; issues: { id: string; article: string; batchName?: string; message: string }[] };
type CloseReceipt = { id: string; status: 'verified' | 'not_saved' | 'uncertain' | 'writing'; message?: string };

const labels: Record<Stage, string> = {done:'Готово',partial:'Частично',not_started:'Не начато',unknown:'Нет данных'};
const views = [['active', 'В работе'], ['completed', 'Завершённые']] as const;
const readinessOptions = [['all', 'Все'], ['not_started', 'Не начаты'], ['in_progress', 'В процессе'], ['ready', 'Готовы к завершению']] as const;
type View = typeof views[number][0];
type Readiness = typeof readinessOptions[number][0];
const dateFormat = new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Moscow'});
const sourceLabel = ({department,destination,batchName}: Source) => {
  const name = batchName || (destination === 'warehouse' ? 'Запасы склад' : 'Срочные 2 этаж');
  return `${name} · ${department === 'roll' ? 'Рулонная печать' : 'Бокс'}`;
};
const pieces = (number: number) => `${number.toLocaleString('ru-RU')} шт.`;
const pendingKey = 'ritm:stock-close-batch';
const isClosed = (entry: History) => Boolean(entry.closedAt || entry.event === 'close');

function showActiveTask(task: WorkTask, readiness: Readiness) {
  if (readiness === 'all') return true;
  if (readiness === 'not_started') return task.print === 'not_started' && task.cut === 'not_started';
  if (readiness !== 'in_progress' || (task.print === 'done' && task.cut === 'done')) return false;
  return task.print === 'partial' || task.print === 'done' || task.cut === 'partial' || task.cut === 'done';
}

function StageBadge({ stage }: { stage: Stage }) {
  return <span className={`stock-history-status stock-history-status--${stage}`}>{labels[stage]}</span>;
}

function StockArticle({ article, photoUrl, productName }: Pick<Task, 'article' | 'photoUrl' | 'productName'>) {
  const [failedUrl, setFailedUrl] = useState('');
  return <div className="stock-task-article">
    <span className="stock-photo">
      {photoUrl && photoUrl !== failedUrl
        ? <img src={photoUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedUrl(photoUrl)} />
        : <ImageOff size={16} aria-hidden="true" />}
    </span>
    <span className="stock-task-product">
      <strong>{article}</strong>
      {productName && productName !== article && <span title={productName}>{productName}</span>}
    </span>
  </div>;
}

function readCloseBatch(): CloseBatch | null {
  try {
    const batch = JSON.parse(sessionStorage.getItem(pendingKey) || 'null') as CloseBatch | null;
    if (!batch || !Array.isArray(batch.tasks) || !Array.isArray(batch.issues) ||
        !Number.isSafeInteger(batch.next) || batch.next < 0 || batch.next >= batch.tasks.length ||
        batch.tasks.some(task => typeof task.id !== 'string' || typeof task.operationId !== 'string' || typeof task.article !== 'string')) return null;
    return batch;
  } catch { return null; }
}

async function closeTask({ id, operationId }: CloseTask) {
  const response = await fetch('/api/stocks/close', {
    method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},
    body:JSON.stringify({entryId:id,operationId}),signal:AbortSignal.timeout(125_000),
  });
  const data = await response.json() as { ok: boolean; operation?: CloseReceipt; message?: string };
  if(!response.ok || !data.ok || data.operation?.id !== operationId)
    throw new Error(data.message || 'Сервер не подтвердил завершение.');
  return {operation:data.operation};
}

async function closeTasks(tasks: CloseTask[]) {
  if(tasks.length===1) {
    const result=await closeTask(tasks[0]);
    return {...result,results:[result.operation]};
  }
  const response=await fetch('/api/stocks/close/batch',{
    method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},
    body:JSON.stringify({items:tasks.map(task=>({entryId:task.id,operationId:task.operationId}))}),
    signal:AbortSignal.timeout(125_000),
  });
  const data=await response.json() as {ok:boolean;results?:CloseReceipt[];message?:string};
  if(!response.ok || !data.ok || !Array.isArray(data.results) || data.results.length!==tasks.length ||
     data.results.some((receipt,index)=>receipt?.id!==tasks[index].operationId))
    throw new Error(data.message||'Сервер не подтвердил завершение пакета.');
  const pending=data.results.find(item=>item.status!=='verified' && item.status!=='not_saved');
  return {operation:pending||{status:'verified'},results:data.results};
}

export default function StockTaskHistory({ blocked, setBusy, revision, localProduction }: {
  blocked:boolean; setBusy:(busy:boolean)=>void; revision:number; localProduction:boolean;
}) {
  const [tasks,setTasks] = useState<StockTasks>({entries:[],ready:[],checking:[],unavailable:[]});
  const [view, setView] = useState<View>('active');
  const [readiness, setReadiness] = useState<Readiness>('all');
  const [articleSearch, setArticleSearch] = useState('');
  const viewId = useId();
  const [loading,setLoading] = useState(true);
  const [loadError,setLoadError] = useState('');
  const [closeError,setCloseError] = useState('');
  const [confirmation,setConfirmation] = useState<{ tasks:Task[]; all:boolean } | null>(null);
  const [batch,setBatch] = useState(readCloseBatch);
  const [result,setResult] = useState<CloseBatch | null>(null);
  const [confirmedInBatch,setConfirmedInBatch] = useState(0);
  const runningRef = useRef(false);
  const reloadRef = useRef(0);
  const [running,setRunning] = useState(false);

  async function reload(refreshCatalog = false) {
    const requestNumber=++reloadRef.current;
    setLoading(true);
    setLoadError('');
    if (refreshCatalog) void fetch('/api/stocks/history', { method:'POST', credentials:'same-origin',
      headers:{'content-type':'application/json'}, body:'{}', signal:AbortSignal.timeout(45_000) })
      .then(async response => {
        if (!response.ok) {
          const result = await response.json() as { message?:string };
          throw new Error(result.message || 'Не удалось обновить справочник запасов.');
        }
      }).catch(error => {
        if (requestNumber === reloadRef.current)
          setLoadError(error instanceof Error ? error.message : 'Не удалось обновить справочник запасов.');
      });
    try {
      const response=await fetch('/api/stocks/history',{credentials:'same-origin',signal:AbortSignal.timeout(35_000)});
      const data=await response.json() as StockTasks & {ok:boolean;message?:string};
      if(!response.ok || !data.ok || !Array.isArray(data.ready))
        throw new Error(data.message || (localProduction ? 'Не удалось проверить задания запасов.' : 'Не удалось проверить рабочие листы.'));
      if(requestNumber===reloadRef.current) setTasks(data);
    } catch(error) {
      if(requestNumber===reloadRef.current) setLoadError(error instanceof Error ? error.message : 'Не удалось обновить список.');
    } finally { if(requestNumber===reloadRef.current) setLoading(false); }
  }
  useEffect(() => { void reload(); }, [revision]);

  async function finish(start: CloseBatch) {
    if(blocked || runningRef.current) return;
    runningRef.current=true;
    setRunning(true);
    setBusy(true);
    setConfirmation(null);
    setCloseError('');
    setResult(null);
    setConfirmedInBatch(0);
    let current=start;
    try {
      while(current.next<current.tasks.length) {
        sessionStorage.setItem(pendingKey,JSON.stringify(current));
        setBatch(current);
        const group=current.tasks.slice(current.next,current.next+stockCloseBatchSize);
        const receipts=await runStockRequest(closeTasks,group,{
          attempts:2,
          onResult:(response:Awaited<ReturnType<typeof closeTasks>>)=>setConfirmedInBatch(
            response.results.filter(item=>item.status==='verified'||item.status==='not_saved').length),
        });
        const issues=receipts.results.flatMap((receipt:CloseReceipt,index:number)=>{
          const {id,article,batchName}=group[index];
          return receipt.status==='not_saved'?[{id,article,batchName,message:receipt.message||'Готовность больше не подтверждается.'}]:[];
        });
        current={...current,next:current.next+group.length,issues:[...current.issues,...issues]};
        setBatch(current);
        setConfirmedInBatch(0);
      }
      sessionStorage.removeItem(pendingKey);
      setBatch(null);
      setResult(current);
    } catch(error) {
      setCloseError(error instanceof Error ? error.message : 'Не удалось подтвердить завершение.');
    } finally {
      runningRef.current=false;
      setRunning(false);
      setBusy(false);
      void reload();
    }
  }

  function confirmCompletion() {
    if(!confirmation) return;
    void finish({tasks:confirmation.tasks.map(task=>({...task,operationId:crypto.randomUUID()})),next:0,issues:[]});
  }

  function stopBatch() {
    if(runningRef.current) return;
    try {
      sessionStorage.removeItem(pendingKey);
      setBatch(null);
      setCloseError('');
      setConfirmedInBatch(0);
      void reload();
    } catch {
      setCloseError('Браузер не подтвердил остановку списка.');
    }
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, current: View) {
    const key = event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
    event.preventDefault();
    const next = key === 'Home' ? 'active' : key === 'End' ? 'completed' : current === 'active' ? 'completed' : 'active';
    setView(next);
    event.currentTarget.ownerDocument.getElementById(`${viewId}-${next}-tab`)?.focus();
  }

  const disabled=blocked || loading || !!loadError;
  const readyById=new Map(tasks.ready.map(task=>[task.id,task]));
  const query = articleSearch.trim().normalize('NFC').toUpperCase().replace(/\(OZ\)$/u, '').trim();
  const matches = ({ article, productName }: Task) =>
    [article, productName].some(value => value?.normalize('NFC').toUpperCase().includes(query));
  const ready = readiness === 'all' || readiness === 'ready' ? tasks.ready.filter(matches) : [];
  const checking = readiness === 'all' ? tasks.checking.filter(matches) : [];
  const active = (tasks.active ?? tasks.entries.flatMap(entry => !isClosed(entry) && !entry.readyId ?
    [{ ...entry, quantity: entry.currentPlan ?? entry.quantity }] : []))
    .filter(task => matches(task) && showActiveTask(task, readiness));
  const completed = (tasks.completed ?? tasks.entries).filter(entry => isClosed(entry) && matches(entry));
  const entries = tasks.entries.filter(matches);
  const showActions = ready.length > 0 || checking.length > 0;
  const activeEmpty = loading ? localProduction ? 'Проверяем задания…' : 'Проверяем рабочие листы…'
    : query || readiness !== 'all' ? 'Нет позиций по выбранным условиям.' : 'Нет открытых заданий.';
  const sourceHeading = localProduction ? 'Заявка / участок' : 'Назначение / участок';
  return <>
    <section className="stock-history" aria-label="Задания запасов">
      <div className="stock-task-heading">
        <div className="stock-task-tabs" role="tablist" aria-label="Статус заданий">
          {views.map(([id, title]) => <button key={id} type="button" role="tab" id={`${viewId}-${id}-tab`}
            aria-selected={view === id} aria-controls={`${viewId}-${id}-panel`} tabIndex={view === id ? 0 : -1}
            onClick={() => setView(id)} onKeyDown={event => navigateTabs(event, id)}>{title}</button>)}
        </div>
        <Button type="button" disabled={loading || running} onClick={()=>void reload(true)}><RefreshCw size={15}/> {loading?'Обновляем…':'Обновить'}</Button>
      </div>
      {loadError && <Notice tone="warning">{loadError}</Notice>}
      {!!tasks.unavailable.length && !loadError && <Notice tone="warning">Не удалось проверить {tasks.unavailable.map(sourceLabel).join(', ')}. {!localProduction && 'Здесь показаны позиции из проверенных листов.'}</Notice>}
      {batch && <div className="stock-completion-feedback" aria-live="polite">
        <div><strong>{running?'Завершаем позиции':'Завершение приостановлено'}</strong>
          <p>Проверено {batch.next+confirmedInBatch} из {batch.tasks.length}</p></div>
        {!running && <div className="stock-history-actions">
          <Button disabled={blocked} onClick={stopBatch}>Остановить оставшиеся</Button>
          <Button disabled={blocked} onClick={()=>void finish(batch)}>Сверить и продолжить</Button>
        </div>}
      </div>}
      {closeError && <Notice tone="warning">{closeError}</Notice>}
      {result && <div className="stock-completion-feedback" role="status"><div>
        <strong>Завершено {result.tasks.length-result.issues.length} из {result.tasks.length}</strong>
        {!!result.issues.length && <ul>{result.issues.map(item=><li key={item.id}><strong>{item.article}</strong>{item.batchName && ` · ${item.batchName}`} · {item.message}</li>)}</ul>}
      </div></div>}
      <div className="stock-task-toolbar">
        <label className="stock-article-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Поиск по артикулу или названию в заданиях" placeholder="Поиск по артикулу или названию"
            value={articleSearch} onChange={event => setArticleSearch(event.target.value)} />
        </label>
        {view === 'active' && <>
          <div className="stock-task-readiness" role="group" aria-label="Готовность">
            <span>Готовность</span>
            {readinessOptions.map(([id, title]) => <Button key={id} type="button" aria-pressed={readiness === id}
              onClick={() => setReadiness(id)}>{title}</Button>)}
          </div>
          <Button type="button" kind="primary" className="stock-task-close" disabled={disabled || !!batch || !ready.length}
            onClick={()=>setConfirmation({tasks:ready,all:true})}>
            <ClipboardCheck size={16}/> {query ? 'Завершить найденные' : 'Завершить всё'}{ready.length > 0 ? ` · ${ready.length}` : ''}
          </Button>
        </>}
      </div>
      <div id={`${viewId}-active-panel`} role="tabpanel" aria-labelledby={`${viewId}-active-tab`} hidden={view !== 'active'}>
      {view === 'active' && (showActions || active.length > 0 ? <div className="stock-table-wrap stock-task-table"><table>
        <thead><tr><th scope="col">Артикул</th><th scope="col">{sourceHeading}</th><th scope="col">План</th>
          <th scope="col">Печать</th><th scope="col">Порезка</th>{showActions && <th scope="col">Действие</th>}</tr></thead>
        <tbody>
          {ready.map(task=><tr key={task.id}>
            <td className="stock-task-article-cell"><StockArticle {...task} /></td><td>{sourceLabel(task)}</td><td>{pieces(task.quantity)}</td>
            <td><StageBadge stage="done" /></td><td><StageBadge stage="done" /></td>
            <td><Button disabled={disabled || !!batch} onClick={()=>setConfirmation({tasks:[task],all:false})}>Завершить</Button></td>
          </tr>)}
          {checking.map(task=><tr key={task.operationId}>
            <td className="stock-task-article-cell"><StockArticle {...task} /></td><td>{sourceLabel(task)}</td><td>{pieces(task.quantity)}</td>
            <td><StageBadge stage="unknown" /></td><td><StageBadge stage="unknown" /></td>
            <td><Button disabled={disabled || !!batch} onClick={()=>void finish({tasks:[task],next:0,issues:[]})}>Проверить завершение</Button></td>
          </tr>)}
          {active.map(task => <tr key={task.id}>
            <td className="stock-task-article-cell"><StockArticle {...task} /></td><td>{sourceLabel(task)}</td><td>{pieces(task.quantity)}</td>
            <td><StageBadge stage={task.print} /></td><td><StageBadge stage={task.cut} /></td>{showActions && <td />}
          </tr>)}
        </tbody>
      </table></div> : !loadError && <p className="stock-history-note">{activeEmpty}</p>)}
      </div>
      <div id={`${viewId}-completed-panel`} role="tabpanel" aria-labelledby={`${viewId}-completed-tab`} hidden={view !== 'completed'}>
      {view === 'completed' && (completed.length ? <div className="stock-table-wrap stock-task-table"><table>
        <thead><tr><th scope="col">Артикул</th><th scope="col">{sourceHeading}</th><th scope="col">Количество</th>
          <th scope="col">Завершено</th><th scope="col">Менеджер</th></tr></thead>
        <tbody>{completed.map(task => <tr key={task.id}>
          <td className="stock-task-article-cell"><StockArticle {...task} /></td><td>{sourceLabel(task)}</td><td>{pieces(task.quantity)}</td>
          <td><time dateTime={task.closedAt || task.date}>{dateFormat.format(new Date(task.closedAt || task.date))}</time></td>
          <td>{task.manager || 'Не указан'}</td>
        </tr>)}</tbody>
      </table></div> : !loadError && <p className="stock-history-note">{loading ? 'Загружаем задания…' : query ?
        'Завершённых позиций по этому запросу нет.' : 'Нет завершённых заданий.'}</p>)}
      </div>
    </section>
    <details className="stock-task-history">
      <summary><ChevronRight size={16} aria-hidden="true" />История заданий <small>За последние 7 дней</small></summary>
      {entries.length ? <div className="stock-table-wrap stock-task-table"><table>
        <thead><tr><th>Дата</th><th>Менеджер</th><th>Артикул</th><th>{sourceHeading}</th><th>Количество</th><th>Печать</th><th>Порезка</th><th>Задание</th></tr></thead>
        <tbody>{entries.map(item=>{
          const task=item.readyId ? readyById.get(item.readyId) : undefined;
          return <tr key={item.id}>
            <td>{dateFormat.format(new Date(item.date))}</td><td>{item.manager||'Не указан'}</td>
            <td className="stock-task-article-cell"><StockArticle {...item} /></td>
            <td>{sourceLabel(item)}</td><td>{pieces(item.quantity)}{item.event==='close'?' · план':''}</td>
            <td><StageBadge stage={item.print} /></td>
            <td><StageBadge stage={item.cut} /></td>
            <td>{item.closedAt ? `Завершено ${dateFormat.format(new Date(item.closedAt))}` : task
              ? <Button disabled={disabled || !!batch} onClick={()=>setConfirmation({tasks:[task],all:false})}>Завершить</Button> : '—'}</td>
          </tr>;
        })}</tbody>
      </table></div> : !loadError && <p className="stock-history-note">{loading ? 'Загружаем историю…' : query ? 'Записей по этому запросу нет.' : 'За последние 7 дней записей нет.'}</p>}
    </details>
    {confirmation && <Modal open onClose={()=>setConfirmation(null)}
      title={confirmation.all ? query ? 'Завершить найденные позиции?' : 'Завершить все готовые позиции?' : `Завершить ${confirmation.tasks[0].article}?`}
      description={localProduction ? 'Позиции уйдут из списка заданий. Записи печати и порезки сохранятся в журналах.' : 'Позиции уйдут из рабочих листов запасов. Записи печати и порезки сохранятся в журналах.'}>
      <div className="stock-close-review">
        <p><strong>{confirmation.tasks.length} поз. · {pieces(confirmation.tasks.reduce((sum,task)=>sum+task.quantity,0))}</strong></p>
        <ul>{confirmation.tasks.map(task=><li key={task.id}>
          <span><strong>{task.article}</strong><small>{sourceLabel(task)}</small></span><strong>{pieces(task.quantity)}</strong>
        </li>)}</ul>
      </div>
      <div className="stock-history-actions stock-close-actions">
        <Button onClick={()=>setConfirmation(null)}>Отмена</Button>
        <Button kind="primary" disabled={disabled || !!batch} onClick={confirmCompletion}>{confirmation.all && !query ? 'Завершить всё' : 'Завершить'}</Button>
      </div>
    </Modal>}
  </>;
}
