import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Box, Download, ExternalLink, FileSpreadsheet, Flame, ImageOff, Layers3, PackagePlus, Printer, Trash2 } from 'lucide-react';
import { Button, Notice } from './ui';
import { createSupplyTemplate, formatSupplyLines, readSupplyFile, saveSupplyWorkbook, supplyColumnForHeader, type SupplyImportLine } from './supplySpreadsheet';
import { runStockRequest } from './stockRecovery';
import StockTaskHistory from './StockTaskHistory';
import StockRoutingPreview, { type RoundingDirection, type StockChange as Change } from './StockRoutingPreview';
import { useCloudAuth } from './CloudAuth';
import { localPrintingDepartmentUrls } from './localRitmLinks';
import { LayoutWorkflowCard, type LayoutCheck } from './LayoutWorkflow';
import { catalogRoutes, type CatalogRoute, type CatalogRouteChange } from './MissingCatalogRoute';
import { countWord } from './machineWorkloadData';
import './stockWorkspace.css';

type Destination = 'warehouse' | 'urgent';
type Preview = { fingerprint: string; changes: Change[]; layoutCheck?: LayoutCheck };
type StockLine = SupplyImportLine & { urgent?: boolean };
type StockInput = { destination:Destination; lines:StockLine[]; manualRoutes?:CatalogRoute[] };
type PriorityChange = { articles: string[]; urgent: boolean };
type Pending = { operationId:string; input:StockInput & { rounding?:{article:string;direction:RoundingDirection}[] }; expectedFingerprint:string };
type RecoveryStep = {department:'roll'|'box';status:string;plan?:{entries?:SupplyImportLine[]}};
type RecoveryOperation = {status:string;message?:string;steps?:RecoveryStep[];batchName?:string};
type RecoveryResult = {operation?:RecoveryOperation;notSaved?:boolean;message?:string};

const CATALOG_NAME = '«RITM СБОРКА»';
const destinations = [['warehouse', 'На склад'], ['urgent', 'Срочно · 2 этаж']] as const;
const number = new Intl.NumberFormat('ru-RU');
const displayStockMessage = (message: string) => message.replace(/«RITM Сборка»|\bAssembly\b/g, CATALOG_NAME);
const articleKey = (value: string) => value.trim().normalize('NFC').toUpperCase().replace(/\(OZ\)$/u, '').trim();
const draftArticle = (line: string) => line.split(/[;\t,]+/, 1)[0].trim();

function parseLines(text: string): SupplyImportLine[] {
  const rows = text.split(/\r?\n/).filter(row => row.trim());
  const header = rows[0]?.split(/[;\t]/);
  const hasHeader = header?.length === 2 &&
    supplyColumnForHeader(header[0]) === 'article' &&
    supplyColumnForHeader(header[1]) === 'quantity';
  const lines = hasHeader ? rows.slice(1) : rows;
  if (!lines.length || lines.length > 500) throw new Error('Укажите от 1 до 500 строк с артикулом и количеством.');
  return lines.map((line, index) => {
    const parts = line.trim().split(/[;\t,]+/).map(part => part.trim());
    const quantity = Number(parts[1]);
    if (parts.length !== 2 || !parts[0] || !Number.isSafeInteger(quantity) || quantity <= 0) {
      const row = index + (hasHeader ? 2 : 1);
      throw new Error(`Проверьте строку ${row}: укажите артикул и целое положительное количество.`);
    }
    return { article: parts[0], quantity };
  });
}
async function request<T>(path:string,body:unknown):Promise<T>{
  const response=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json() as T & {ok?:boolean;message?:string};
  if(!response.ok||data.ok===false)throw new Error(data.message||'Не удалось выполнить операцию.');
  return data;
}

export default function StockWorkspace(){
  const { localProduction } = useCloudAuth();
  const [destination,setDestination]=useState<Destination>('warehouse'),[text,setText]=useState(''),[preview,setPreview]=useState<Preview|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const [downloading, setDownloading] = useState(false);
  const [pendingState]=useState(()=>{try{const raw=sessionStorage.getItem('ritm:stock-pending');if(!raw)return {value:null,invalid:false};const value=JSON.parse(raw) as Pending;if(!value||typeof value.operationId!=='string'||typeof value.expectedFingerprint!=='string'||!Array.isArray(value.input?.lines)||!['warehouse','urgent'].includes(value.input.destination))return {value:null,invalid:true};return {value,invalid:false};}catch{return {value:null,invalid:true};}});
  const [pending,setPending]=useState<Pending|null>(pendingState.value);
  const [recovery,setRecovery]=useState<RecoveryOperation|null>(null);
  const recoveryStarted=useRef(false);
  const [historyRevision,setHistoryRevision]=useState(0);
  useEffect(() => {
    const changed = () => setHistoryRevision(value => value + 1);
    window.addEventListener("ritm:catalog-changed", changed);
    return () => window.removeEventListener("ritm:catalog-changed", changed);
  }, []);
  const [savedLayoutSource,setSavedLayoutSource]=useState<string | null>(null);
  const [checkedInput,setCheckedInput]=useState<StockInput|null>(null);
  const [priorityOverrides, setPriorityOverrides] = useState(() => new Map<string, boolean>());
  const [previewVersion, setPreviewVersion] = useState(0);
  const [rounding, setRounding] = useState(() => new Map<string, RoundingDirection>());
  const [checkIssue, setCheckIssue] = useState('');
  const routeStage = useRef<HTMLDivElement>(null);
  const routeForm = useRef<HTMLDivElement>(null);
  const articleInput = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const formId = useId();
  const inputDisabled = busy || !!pending || pendingState.invalid;
  const draftTotals = useMemo(() => {
    try {
      const lines = parseLines(text);
      const articles = new Set(lines.map(({ article }) => articleKey(article)));
      const pieces = lines.reduce((total, { quantity }) => total + quantity, 0);
      return !articles.has('') && Number.isSafeInteger(pieces) ? { articles: articles.size, pieces } : null;
    } catch {
      return null;
    }
  }, [text]);
  const needsRounding = preview?.changes.filter(row => row.action !== 'skip' && row.rounding) || [];
  const choiceFor = (row: Change) => row.rounding?.choices.find(choice => choice.direction === rounding.get(row.article));
  function chooseRounding(article: string, direction: RoundingDirection) {
    setRounding(previous => new Map(previous).set(article, direction));
  }
  const roundingPending = needsRounding.some(row => !choiceFor(row));
  const routingPending = preview?.changes.some(row => row.catalogMissing && !row.department);
  const additions = (preview?.changes || []).reduce((total, row) => total + (row.action === 'skip' ? 0 :
    row.rounding ? choiceFor(row)?.quantity ?? 0 : row.quantity), 0);
  function clearPreview() {
    setPreview(null);
    setCheckedInput(null);
    setRounding(new Map());
    setCheckIssue('');
  }
  const changeInput=(value:string)=>{setText(value);clearPreview();setMessage('');};
  async function downloadTemplate() {
    setDownloading(true);
    setMessage('');
    try {
      const bytes = await createSupplyTemplate('Артикулы и количество для запасов');
      saveSupplyWorkbook(bytes, 'Шаблон_запасов_RITM');
    } catch {
      setMessage('Не удалось скачать шаблон. Попробуйте ещё раз.');
    } finally {
      setDownloading(false);
    }
  }
  async function importFile(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      changeInput(formatSupplyLines(await readSupplyFile(file)));
      setPriorityOverrides(new Map());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Не удалось прочитать файл.');
    } finally {
      setBusy(false);
    }
  }
  async function check({ catalogRoute, priority }: {
    catalogRoute?: CatalogRouteChange;
    priority?: PriorityChange;
  } = {}) {
    const update = catalogRoute || priority;
    setBusy(true);
    setMessage('');
    if (update) setCheckIssue('');
    else clearPreview();
    try {
      const nextPriorities = new Map(priorityOverrides);
      if (priority) {
        const useDefaultPriority = priority.urgent === (destination === 'urgent');
        for (const article of priority.articles) {
          const key = articleKey(article);
          if (useDefaultPriority) nextPriorities.delete(key);
          else nextPriorities.set(key, priority.urgent);
        }
      }
      const lines = parseLines(text).map(line => {
        const urgent = localProduction ? nextPriorities.get(articleKey(line.article)) : undefined;
        return urgent === undefined ? line : { ...line, urgent };
      });
      const input: StockInput = { destination, lines,
        ...(localProduction && catalogRoutes(preview?.changes ?? [], catalogRoute)) };
      const result = await request<{preview:Preview}>('/api/stocks/preview', input);
      setCheckedInput(input);
      setPreview(result.preview);
      if (priority) setPriorityOverrides(nextPriorities);
      else setPreviewVersion(value => value + 1);
      if (update && preview) {
        const previous = new Map(preview.changes.map(row => [row.article, row]));
        setRounding(prior => new Map(result.preview.changes.flatMap(row => {
          const direction = prior.get(row.article), original = previous.get(row.article);
          return direction && row.rounding && row.department === original?.department && row.machine === original.machine &&
              JSON.stringify(row.rounding.choices) === JSON.stringify(original.rounding?.choices)
            ? [[row.article, direction] as const] : [];
        })));
      }
    } catch (error) {
      setCheckIssue(error instanceof Error ? error.message : 'Не удалось проверить список. Повторите проверку.');
    } finally {
      setBusy(false);
    }
  }
  function editDraft(article: string, field: 'article' | 'quantity' = 'article') {
    const input = articleInput.current;
    if (!input || input.disabled) return;
    const key = articleKey(article);
    let offset = 0;
    input.focus();
    for (const line of input.value.split('\n')) {
      const draft = draftArticle(line);
      if (articleKey(draft) === key) {
        const token = field === 'article' ? draft : line.trim().split(/[;\t,]+/)[1]?.trim();
        if (token) {
          const start = field === 'article' ? line.indexOf(token) : line.lastIndexOf(token);
          input.setSelectionRange(offset + start, offset + start + token.length);
        }
        break;
      }
      offset += line.length + 1;
    }
  }
  function removeDraft(article:string){
    if(pending||busy)return;
    const key = localProduction ? articleKey(article) : article.trim().toUpperCase();
    setPriorityOverrides(previous => {
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
    changeInput(text.split(/\r?\n/).filter(line => {
      const draft = draftArticle(line);
      return (localProduction ? articleKey(draft) : draft.toUpperCase()) !== key;
    }).join('\n'));
    setCheckIssue('Позиция убрана из списка. Проверьте оставшиеся артикулы ещё раз.');
  }
  async function save(){
    if(!pending&&(!preview||!checkedInput||roundingPending||routingPending||!additions))return;
    const decisions = needsRounding.flatMap(row => {
      const choice = choiceFor(row);
      return choice ? [{article:row.article,direction:choice.direction}] : [];
    });
    const payload=pending||{operationId:crypto.randomUUID(),input:{...checkedInput!,...(decisions.length > 0 && {rounding:decisions})},expectedFingerprint:preview!.fingerprint};
    setPending(payload);
    try{sessionStorage.setItem('ritm:stock-pending',JSON.stringify(payload));}
    catch{setMessage('Браузер не сохранил защиту от повтора. Запись остановлена.');setPending(null);return;}
    setBusy(true);setMessage('');
    try{
      const result=await runStockRequest((data:Pending)=>request<RecoveryResult>('/api/stocks',data),payload,{
        onRetry:()=>setMessage(localProduction ? 'Проверяем, создана ли заявка…' : 'Сверяем сохранение с таблицей…'),
        onResult:(response:RecoveryResult)=>setRecovery(response.operation||null),
      });
      if(result.notSaved||result.operation?.status==='not_saved'){
        setPending(null);setRecovery(null);sessionStorage.removeItem('ritm:stock-pending');setPreview(null);
        setMessage(result.message||result.operation?.message||'Запись не отправлена. Проверьте список заново.');
      }else if(result.operation?.status==='verified'){
        setPending(null);setRecovery(null);sessionStorage.removeItem('ritm:stock-pending');setPreview(null);setText('');
        setPriorityOverrides(new Map());
        if (localProduction) setSavedLayoutSource(payload.operationId);
        setMessage(result.operation.batchName
          ? `«${result.operation.batchName}» создана.`
          : 'Запасы добавлены и проверены.');
        setHistoryRevision(value=>value+1);
      }
    }catch(error){setMessage((error instanceof Error?error.message:'Ответ не получен.')+' Сохранённый запрос требует проверки; не создавайте новый.');}
    finally{setBusy(false);}
  }
  useEffect(()=>{if(pending && !pendingState.invalid && !recoveryStarted.current){recoveryStarted.current=true;void save();}},[]);
  return <section className="panel stock-workspace"><div className="stock-header">
    {!localProduction && <div className="stock-header-icon"><PackagePlus size={24} aria-hidden="true"/></div>}
    <div><h2>Запасы для производства</h2>{!localProduction && <p className="stock-workspace-intro">Добавьте товары на склад или на срочный второй этаж. Артикулы распределятся между боксом и рулонной печатью.</p>}</div>
  </div>
    {pendingState.invalid&&<Notice tone="warning">Не удалось прочитать состояние предыдущего запроса. Добавление заблокировано до проверки результата.</Notice>}
    <div ref={routeStage} className={`stock-layout${localProduction ? ' stock-layout--local' : ''}${localProduction && preview ? ' stock-layout--routed' : ''}`}>
    <div className="stock-form" ref={routeForm}>
      <div className="stock-form-heading">
        <div className="stock-form-title"><span className="stock-heading-icon"><Box size={21} aria-hidden="true"/></span>
          <h3>{localProduction ? 'Новая заявка' : 'Подготовка задания'}</h3>
        </div>
        <fieldset className="stock-destination" disabled={inputDisabled}>
          <legend className="stock-sr-only">Назначение</legend>
          <span aria-hidden="true">Назначение</span>
          <div className="stock-destination-options">
            {destinations.map(([value, label]) => <label key={value}>
              <input className="stock-sr-only" type="radio" name={`${formId}-destination`} value={value}
                checked={destination === value} onChange={() => {setDestination(value);clearPreview();}} />
              <span>{localProduction
                ? value === 'urgent'
                  ? <><Flame size={15} aria-hidden="true" /> Срочные запасы · 2 этаж</>
                  : 'Обычные запасы'
                : label}</span>
            </label>)}
          </div>
        </fieldset>
      </div>
      <div className="stock-article-heading">
        <label htmlFor={`${formId}-articles`}>Артикулы и количество</label>
        <div className="stock-excel-actions">
          <Button type="button" className="stock-excel-action" disabled={inputDisabled || downloading} onClick={() => void downloadTemplate()}>
            <Download size={16} aria-hidden="true"/> {downloading ? 'Готовим шаблон…' : 'Скачать шаблон'}
          </Button>
          <Button type="button" className="stock-excel-action" disabled={inputDisabled} onClick={() => fileInput.current?.click()}>
            <FileSpreadsheet size={16} aria-hidden="true"/> Загрузить Excel
          </Button>
        </div>
        <input ref={fileInput} type="file" accept=".xlsx" hidden disabled={inputDisabled} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          void importFile(file);
        }} />
      </div>
      <textarea id={`${formId}-articles`} aria-describedby={`${formId}-hint`} ref={articleInput} rows={3}
        value={text} disabled={inputDisabled} onChange={event => changeInput(event.target.value)}
        placeholder="Артикул; количество" />
      <p className="stock-input-hint" id={`${formId}-hint`}>Вставьте две колонки из Excel. При ручном вводе разделяйте артикул и количество точкой с запятой.</p>
      <div className="stock-form-actions">
        <div className="stock-draft-total" aria-live="polite">
          {draftTotals && <strong>{number.format(draftTotals.articles)} {countWord(draftTotals.articles, 'артикул', 'артикула', 'артикулов')} · {number.format(draftTotals.pieces)} шт.</strong>}
        </div>
        <div className="stock-form-buttons">
          {localProduction && preview && <Button type="button" disabled={inputDisabled} onClick={clearPreview}>Свернуть проверку</Button>}
          <Button type="button" kind="primary" disabled={inputDisabled} onClick={() => void check()}>
            {busy ? 'Проверяем…' : 'Проверить и распределить'} <ArrowRight size={16} aria-hidden="true"/>
          </Button>
        </div>
      </div>
      {checkIssue && <div className="stock-check-feedback" role="status"><Notice tone="warning">{displayStockMessage(checkIssue)}</Notice></div>}
    </div>
    {localProduction ? preview && <StockRoutingPreview key={previewVersion} changes={preview.changes} layoutCheck={preview.layoutCheck} stage={routeStage} form={routeForm}
      defaultUrgent={destination === 'urgent'}
      onPriority={(article, urgent) => void check({ priority: { articles: [article], urgent } })}
      onMarkAllUrgent={() => void check({ priority: { articles: preview.changes.map(row => row.article), urgent: true } })}
      onCatalogRoute={choice => void check({ catalogRoute: choice })}
      choiceFor={choiceFor} onChoose={chooseRounding} onEdit={editDraft} onRemove={removeDraft} onSave={()=>void save()} busy={busy} pending={!!pending} />
    : <aside className="stock-guide" aria-label="Работа с запасами"><div className="stock-guide-top"><span className="stock-guide-icon"><Layers3 size={22}/></span><h3>Как распределяются товары</h3><p>RITM определит участок по станку из справочника {CATALOG_NAME} и покажет результат перед добавлением.</p></div><div className="stock-route"><div><span className="stock-route-icon stock-route-icon--box"><Box size={18}/></span><span><strong>Бокс</strong><small>Задания для бокса</small></span></div><div><span className="stock-route-icon"><Printer size={18}/></span><span><strong>Рулонная печать</strong><small>Задания для рулонной печати</small></span></div></div><p className="stock-guide-note">Если артикул уже есть в выбранном списке запасов, количество прибавится к плану.</p>
      <div className="stock-workspace-links">
        <a href="https://docs.google.com/spreadsheets/d/1VWIy6t3cIJzTMHgtwkiZKUbzjHf1TBSDNV1TJSrUMaI/edit" target="_blank" rel="noreferrer">
          Таблица бокса <ExternalLink size={15}/>
        </a>
        <a href="https://docs.google.com/spreadsheets/d/1vzLLRe7oi4IlvzIaWZd08dte7byCkqeXVAL4iSFqhOg/edit" target="_blank" rel="noreferrer">
          Таблица рулонной печати <ExternalLink size={15}/>
        </a>
      </div>
    </aside>}
    </div>
    {localProduction && <nav className="stock-local-links" aria-label="Участки печати">
      <a href={localPrintingDepartmentUrls.box} target="_blank" rel="noreferrer">Открыть Бокс <ExternalLink size={14} /></a>
      <a href={localPrintingDepartmentUrls.roll} target="_blank" rel="noreferrer">Открыть Рулонную печать <ExternalLink size={14} /></a>
    </nav>}
    {!localProduction&&preview&&<div className="stock-preview">
      <div className="stock-preview-heading">
        <div><h3>Проверка перед добавлением</h3>
          <p>{needsRounding.length
            ? `Выберите, как округлить итоговый план по кратности из справочника ${CATALOG_NAME}.`
            : 'Проверьте товары и участки. Удалить из этого списка можно до сохранения.'}</p>
        </div><span>{preview.changes.length} поз.</span>
      </div>
      <div className="stock-table-wrap"><table>
        <thead><tr><th>Товар</th><th>Участок</th><th>Добавить</th><th>Новый план</th><th>Результат</th><th><span className="stock-sr-only">Действие</span></th></tr></thead>
        <tbody>{preview.changes.map((row,index) => {
          const chosen = choiceFor(row);
          const planned = chosen?.newQuantity ?? row.newQuantity;
          const rule = row.quantityRule;
          return <tr key={`${row.article}-${index}`}>
            <td><div className="stock-product"><div className="stock-photo">{row.photoUrl?<img src={row.photoUrl} alt="" referrerPolicy="no-referrer"/>:<ImageOff size={18} aria-label="Нет фото"/>}</div>
              <div><strong>{row.article}</strong>{row.stockDetails?.name&&<small className="stock-catalog-detail">{row.stockDetails.name}</small>}</div>
            </div></td>
            <td><span className={`stock-department stock-department--${row.department||'unknown'}`}>{row.department==='box'?'Бокс':row.department==='roll'?'Рулонная печать':'Не определён'}</span>
              {row.machine&&<small className="stock-catalog-detail">{row.machine}</small>}
            </td>
            <td>
              {chosen && chosen.quantity !== row.quantity
                ? <><s>{row.quantity.toLocaleString('ru-RU')}</s> <strong>{chosen.quantity.toLocaleString('ru-RU')} шт.</strong></>
                : `${row.quantity.toLocaleString('ru-RU')} шт.`}
            </td>
            <td>
              {planned==null?'—':`${planned.toLocaleString('ru-RU')} шт.`}
              {row.rounding&&!chosen&&<small className="stock-plan-warning">К округлению</small>}
            </td>
            <td>
              {rule&&<small className="stock-quantity-rule">
                {rule.kind==='xerox'
                  ? `Кратность Xerox ${rule.multiplicity.toLocaleString('ru-RU')} · шаг плана ${rule.step.toLocaleString('ru-RU')} шт.`
                  : `Кратность ${rule.step.toLocaleString('ru-RU')} шт.`}
              </small>}
              {row.rounding ? (row.rounding.choices.length ? (
                <div className="stock-rounding-options" role="group" aria-label={`Округление ${row.article}`}>
                  {row.rounding.choices.map(choice => (
                    <button type="button" className="stock-rounding-choice" key={choice.direction}
                      aria-pressed={chosen?.direction===choice.direction} disabled={busy||!!pending}
                      onClick={() => setRounding(previous => {
                        const next = new Map(previous);
                        if (next.get(row.article) === choice.direction) next.delete(row.article);
                        else next.set(row.article, choice.direction);
                        return next;
                      })}>
                      <strong>{choice.direction==='down'?'Вниз':'Вверх'} до {choice.newQuantity.toLocaleString('ru-RU')} шт.</strong>
                      <small>
                        {choice.quantity===0?'Без добавления':`Добавить ${choice.quantity.toLocaleString('ru-RU')} шт.`}
                        {choice.sheets!==undefined&&` · ${choice.sheets.toLocaleString('ru-RU')} лист.`}
                      </small>
                    </button>
                  ))}
                </div>
              ) : <small className="stock-plan-warning">Укажите другое количество</small>) : <>
                {displayStockMessage(row.issue || (row.action==='increase'?'Прибавить к плану':'Новый артикул'))}
                {rule&&<small className="stock-plan-aligned">
                  План по кратности{rule.sheets!=null&&` · ${rule.sheets.toLocaleString('ru-RU')} лист.`}
                </small>}
              </>}
            </td>
            <td><button type="button" className="stock-remove" disabled={busy||!!pending} aria-label={`Убрать ${row.article} из списка`} title="Убрать из списка" onClick={()=>removeDraft(row.article)}><Trash2 size={17}/></button></td>
          </tr>;
        })}</tbody>
      </table></div>
      <div className="stock-preview-actions">
        <Button kind="primary" disabled={busy||(!pending&&(roundingPending||!additions))} onClick={()=>void save()}>
          {busy?'Сохраняем…':pending?'Проверить сохранение':needsRounding.length?'Подтвердить и добавить':'Добавить в запасы'}
        </Button>
        {needsRounding.length > 0 && !pending && <span className="stock-rounding-summary" aria-live="polite">
          {roundingPending?'Выберите округление для всех отмеченных строк.':additions?`Добавится ${additions.toLocaleString('ru-RU')} шт.`:'По выбранным значениям добавлять нечего.'}
        </span>}
      </div>
    </div>}
    {pending&&<div className="stock-recovery" aria-live="polite"><Notice tone="warning">{busy?'Проверяем сохранение предыдущего запроса…':'Предыдущий список ещё сверяется. Не добавляйте его повторно.'}</Notice>
      <p><strong>{pending.input.destination==='warehouse'?'Запасы склад':'Срочные 2 этаж'}</strong> · {pending.input.lines.length} поз. · {pending.input.lines.reduce((sum,line)=>sum+line.quantity,0).toLocaleString('ru-RU')} шт.</p>
      {recovery?.steps?.map(step=><p key={step.department}><strong>{step.department==='roll'?'Рулонная печать':'Бокс'}:</strong> {step.status==='verified'?'сохранено и подтверждено':step.status==='prepared'?'ещё не отправлено':'требует сверки'} · {step.plan?.entries?.length||0} поз.</p>)}
      <details><summary>Показать исходный список</summary><ul>{pending.input.lines.map((line,index)=><li key={`${line.article}-${index}`}>{line.article} · {line.quantity} шт.</li>)}</ul></details>
      {!busy&&!preview&&<Button onClick={()=>void save()}>Проверить сохранение</Button>}
    </div>}
    {message&&<Notice tone="warning">{displayStockMessage(message)}</Notice>}
    {localProduction && savedLayoutSource && <LayoutWorkflowCard key={savedLayoutSource} sourceKind="stock" sourceId={savedLayoutSource} />}
    <StockTaskHistory blocked={busy} setBusy={setBusy} revision={historyRevision} localProduction={localProduction} />
  </section>;
}
