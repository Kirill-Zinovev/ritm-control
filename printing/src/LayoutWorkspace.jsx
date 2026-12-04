import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ProductPhoto } from './BatchWork.jsx';
import { PrintingHeader, SearchField } from './PrintingChrome.jsx';
import { layoutRequest, layoutTaskLabels } from './layout-status.mjs';
import './layout-workspace.css';

const taskTabs = [
  ['all','Все задачи'],
  ['designer','У дизайнера'],
  ['review','На проверке'],
  ['approved','Готово'],
];
const PAGE_SIZE = 60;
const departmentLabel = {box:'Бокс',roll:'Рулонная печать'};
const empty = [];
const searchable = value => String(value ?? '').normalize('NFC').trim().toLocaleLowerCase('ru');
const sources = row => (row.sources || []).map(source => source.name).filter(Boolean).join(' · ');
const displayExtension = row => row.extension || row.catalogExtension || '';
const caption = row => [departmentLabel[row.department] || row.department,
  displayExtension(row) || (row.source === 'manual' ? 'Расширение не указано' : '')].filter(Boolean).join(' · ');
const keyFor = row => row.id || JSON.stringify([row.article,row.extension]);
const sourceMatches = (row, group) => row.sources?.some(source => source.kind === group.kind && source.id === group.id);
const validFilePart = value => /^[\p{L}\p{N}._() -]+$/u.test(value) && !value.includes('..');
const layoutDate = new Intl.DateTimeFormat('ru-RU', {
  day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit',
  hourCycle:'h23', timeZone:'Europe/Moscow',
});

function standaloneRows(value) {
  const rows = [];
  let first = true;
  value.split(/\r\n?|\n/u).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let fields;
    if (line.includes('\t')) {
      fields = line.split('\t').map(field => field.trim());
    } else {
      const suffix = trimmed.match(/^(.+?)\s*\(([^()]+)\)$/u);
      const pair = suffix && !/^OZ$/iu.test(suffix[2]) ? suffix : trimmed.match(/^(\S+)\s+(\S+)$/u);
      fields = pair?.slice(1) || [trimmed];
    }
    const [article = '', extension = '', ...extra] = fields.map(field => field.trim());
    const header = first && searchable(article) === 'артикул' &&
      ['', 'расширение','расширение печати'].includes(searchable(extension)) && !extra.some(Boolean);
    first = false;
    if (header) return;
    if (!article || extra.some(Boolean))
      throw new Error(`Строка ${index + 1}. Укажите артикул. Расширение можно добавить второй колонкой.`);
    if (article.length > 140 || !validFilePart(article) || (extension && (extension.length > 48 || !validFilePart(extension))))
      throw new Error(`Строка ${index + 1}. Проверьте написание артикула и указанного расширения.`);
    rows.push({article, extension});
  });
  if (!rows.length) throw new Error('Вставьте хотя бы один артикул.');
  return rows;
}

function standaloneSummary(created, taskCount, approvedCount, skippedCount) {
  const alreadyRequested = Math.max(0, taskCount - created);
  return [
    created > 0 && `Создано заданий ${created}`,
    alreadyRequested > 0 && `Уже в работе ${alreadyRequested}`,
    approvedCount > 0 && `Уже подтверждено ${approvedCount}`,
    skippedCount > 0 && `Пропущено ${skippedCount}`,
  ].filter(Boolean).join(' · ');
}

function mainEntrance() {
  const url = new URL('/',window.location.href);
  url.port = '8671';
  return url.href;
}

function LayoutState({status}) {
  return <span className={'layout-state '+(layoutTaskLabels[status] ? status : '')}>{layoutTaskLabels[status] || 'Не проверено'}</span>;
}

function CopyLayoutArticle({article}) {
  const [copyState,setCopyState] = useState('');
  const copied = copyState === 'copied';
  async function copy() {
    setCopyState('');
    try {
      await navigator.clipboard.writeText(article);
      setCopyState('copied');
    } catch { setCopyState('failed'); }
  }
  return <>
    <button className="layout-copy-article" type="button" data-copied={copied}
      aria-label={'Скопировать артикул '+article} title={copied ? 'Артикул скопирован' : 'Скопировать артикул'} onClick={copy}>
      {copied && <span aria-hidden="true">✓</span>}
    </button>
    {copied && <span className="sr-only" role="status">Артикул скопирован</span>}
    {copyState === 'failed' && <small className="error" role="alert">Выделите артикул и нажмите Ctrl+C.</small>}
  </>;
}

function LayoutRegistry({rows, selected, onSelect, catalog, photoRevision}) {
  return <table className="layout-registry">
    <thead><tr>
      <th scope="col">Артикул</th>
      <th scope="col">{catalog ? 'Рулонная печать' : 'Поставка или запасы'}</th>
      <th scope="col">{catalog ? 'Xerox' : 'Статус'}</th>
    </tr></thead>
    <tbody>{rows.map(row => {
      const key = keyFor(row);
      return <tr key={key} className={selected === key ? 'active' : undefined}>
        <td><div className="layout-article-actions">
          <button className="layout-product" type="button" onClick={() => onSelect(key)}
            aria-pressed={selected === key} aria-controls="layout-detail">
            <ProductPhoto key={row.photoUrl || ''} url={row.photoUrl} retryRevision={photoRevision}/>
            <span><strong>{row.article}</strong>{caption(row) && <small>{caption(row)}</small>}</span>
          </button>
          <CopyLayoutArticle article={row.article}/>
        </div></td>
        <td>{catalog ? row.rollMultiple ?? '—' : sources(row) || '—'}</td>
        <td>{catalog ? row.xeroxMultiple ?? '—' : <LayoutState status={row.status}/>}</td>
      </tr>;
    })}</tbody>
  </table>;
}

function LayoutDate({value}) {
  const date = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? <time dateTime={value}>{layoutDate.format(date)} МСК</time> : null;
}

function LayoutProgress({row}) {
  if (row.source === 'import') return null;
  return <ol className="layout-progress" aria-label="Этапы макета">
    {row.createdAt && <li data-state="done">
      <strong>Задание создано</strong>
      <LayoutDate value={row.createdAt}/>
    </li>}
    <li data-state={row.status === 'designer' ? 'current' : 'done'}>
      <strong>Кирилл Хохлов</strong>
      <small>{row.status === 'designer' ? 'Готовит макет' : 'Передал на проверку'}</small>
      {row.handedOffAt && (row.status === 'designer'
        ? <small>Предыдущая передача · <LayoutDate value={row.handedOffAt}/></small>
        : <LayoutDate value={row.handedOffAt}/>)}
    </li>
    {row.status !== 'designer' && <li data-state={row.status === 'review' ? 'current' : 'done'}>
      <strong>Константин Быков</strong>
      <small>{row.status === 'review' ? 'Проверяет макет' : 'Подтвердил макет'}</small>
      <LayoutDate value={row.approvedAt}/>
    </li>}
  </ol>;
}

function LayoutMultipleFields({roll, xerox, setRoll, setXerox, max = 100000, focusRoll = false}) {
  return <div className="layout-multiples">
    <label>Рулонная печать<input type="number" step="1" min="1" max={max} value={roll} autoFocus={focusRoll}
      onChange={event => setRoll(event.target.value)} placeholder="—"/></label>
    <label>Xerox<input type="number" step="1" min="1" max={max} value={xerox}
      onChange={event => setXerox(event.target.value)} placeholder="—"/></label>
  </div>;
}

function ApprovedLayoutMultiples({row, editable, onUpdate}) {
  const [draft,setDraft] = useState(null);

  async function save(event) {
    event.preventDefault();
    const number = value => value === '' ? null : Number(value);
    const result = await onUpdate(row,'edit-approved',{
      expectedRevision:draft.revision,rollMultiple:number(draft.roll),xeroxMultiple:number(draft.xerox),
    });
    if (result === 'saved' || result === 'conflict') setDraft(null);
  }

  if (editable && draft) return <form className="layout-approved-edit" onSubmit={save} aria-label="Редактирование кратности">
    <LayoutMultipleFields roll={draft.roll} xerox={draft.xerox} max={10000000} focusRoll
      setRoll={roll => setDraft(value => ({...value,roll}))}
      setXerox={xerox => setDraft(value => ({...value,xerox}))}/>
    {((row.rollMultiple != null && draft.roll === '') || (row.xeroxMultiple != null && draft.xerox === '')) &&
      <small className="quiet">После очистки справочник использует собственную кратность, если она задана.</small>}
    <div className="layout-create-actions">
      <button className="primary" type="submit">Сохранить</button>
      <button className="outline" type="button" onClick={() => setDraft(null)}>Отмена</button>
    </div>
  </form>;

  return <>
    <dl className="layout-multiples layout-approved">
      <div><dt>Кратность · Рулонная печать</dt><dd>{row.rollMultiple ?? '—'}</dd></div>
      <div><dt>Кратность · Xerox</dt><dd>{row.xeroxMultiple ?? '—'}</dd></div>
    </dl>
    {editable && <button className="outline layout-edit-approved-button" type="button" onClick={() => setDraft({
      revision:row.revision,roll:row.rollMultiple ?? '',xerox:row.xeroxMultiple ?? '',
    })}>Редактировать кратность</button>}
  </>;
}

function LayoutDetail({row, role, canEditApproved, onUpdate, photoRevision}) {
  const [roll,setRoll] = useState(row.rollMultiple ?? '');
  const [xerox,setXerox] = useState(row.xeroxMultiple ?? '');
  const [comment,setComment] = useState('');
  const [copied,setCopied] = useState('');
  const [fileExtension,setFileExtension] = useState('');
  const designer = role === 'designer' && row.status === 'designer';
  const reviewer = role === 'reviewer' && row.status === 'review';
  const multiple = (value) => value === '' ? undefined : Number(value);
  const file = row.fileName || row.filePath?.split(/[\\/]/).at(-1);

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(row.filePath);
      setCopied('Путь скопирован.');
    } catch { setCopied('Скопируйте путь из поля.'); }
  }

  function review(event) {
    event.preventDefault();
    void onUpdate(row,'approve',{
      rollMultiple:multiple(roll),xeroxMultiple:multiple(xerox),
    });
  }

  return <>
    <div className="layout-detail-heading">
      <ProductPhoto key={row.photoUrl || ''} url={row.photoUrl} loading="eager" retryRevision={photoRevision}/>
      <div>
        <div className="layout-article-actions"><h2>{row.article}</h2><CopyLayoutArticle article={row.article}/></div>
        {caption(row) && <p className="quiet">{caption(row)}</p>}
        <LayoutState status={row.status}/>
      </div>
    </div>
    {file && <div className="layout-file">
      <strong>{file}</strong>
      {row.filePath && <button className="link" type="button" onClick={copyPath}>Копировать путь</button>}
      {copied && <small role="status">{copied}</small>}
      {copied.startsWith('Скопируйте') && <input readOnly aria-label="Путь к файлу" value={row.filePath} onFocus={event => event.currentTarget.select()}/>}
    </div>}
    <LayoutProgress row={row}/>
    {row.comment && <div className="layout-remark">
      <strong>Доработка{row.commentBy ? ' · '+row.commentBy : ''}</strong>
      <p>{row.comment}</p>
    </div>}
    {designer && (row.extension
      ? <button type="button" className="primary layout-handoff"
        onClick={() => void onUpdate(row,'handoff')}>Передать на проверку</button>
      : <form className="layout-handoff-fields" onSubmit={event => {
        event.preventDefault();
        const extension = fileExtension.trim();
        void onUpdate(row,'handoff',extension ? {fileExtension:extension} : {});
      }}>
        <label>Расширение макета
          <input value={fileExtension} onChange={event => setFileExtension(event.target.value)} maxLength={48}
            autoComplete="off" spellCheck={false} placeholder="Укажите, если файлов несколько"/>
        </label>
        <button type="submit" className="primary layout-handoff">Передать на проверку</button>
      </form>)}
    {reviewer && <form className="layout-review" onSubmit={review}>
      <fieldset>
        <legend>Кратность</legend>
        <LayoutMultipleFields roll={roll} xerox={xerox} setRoll={setRoll} setXerox={setXerox}/>
      </fieldset>
      <label>Комментарий для Кирилла<textarea rows="3" maxLength="1000" value={comment}
        placeholder="Что нужно исправить?" onChange={event => setComment(event.target.value)}/></label>
      <button className="outline" type="button" disabled={!comment.trim()}
        onClick={() => void onUpdate(row,'return',{comment:comment.trim()})}>Вернуть на доработку</button>
      <button className="primary" type="submit">Подтвердить макет</button>
    </form>}
    {row.status === 'approved' && <ApprovedLayoutMultiples row={row} editable={canEditApproved} onUpdate={onUpdate}/>}
  </>;
}

function MainSignInLink() {
  return <a className="outline" href={mainEntrance()} target="_blank" rel="noopener noreferrer">Войти в главный РИТМ</a>;
}

function LayoutSignIn({boxSignIn,onRefresh}) {
  return <main className="layout-sign-in">
    <h1>Макеты</h1>
    <p>Введите PIN Бокса, чтобы посмотреть макеты и их статусы.</p>
    {boxSignIn}
    <p>Для работы с задачами войдите в главный РИТМ.</p>
    <div>
      <MainSignInLink/>
      <button className="outline" type="button" onClick={onRefresh}>Проверить вход</button>
    </div>
  </main>;
}

const standaloneSkipReasons = {
  disallowed:'Для этого расширения задание дизайнеру не требуется.',
  extension_unresolved:'Укажите расширение во второй колонке.',
  extension_required:'Для нового артикула добавьте расширение во второй колонке или в скобках.',
};

function StandaloneLayoutResult({result,onEdit}) {
  const {created,tasks,approved,skipped = empty} = result;
  const summary = standaloneSummary(created, tasks.length, approved.length, skipped.length);
  const editable = [...new Set(skipped.filter(({reason}) => reason === 'extension_required' || reason === 'extension_unresolved')
    .map(({article}) => article))];
  if (!summary) return null;
  return <div className="notice layout-create-result">
    <p role="status">{summary}.{created > 0 && ' Уведомление Аркадия в очереди.'}</p>
    {skipped.length > 0 && <details open={tasks.length === 0}>
      <summary>Пропущенные позиции</summary>
      <ul>{skipped.map(({article,extension,reason}) => <li key={JSON.stringify([article,extension,reason])}>
        <strong>{article}</strong>{extension && ` · ${extension}`} · {standaloneSkipReasons[reason] || 'Позиция пропущена.'}
      </li>)}</ul>
      {editable.length > 0 && <button className="outline" type="button" onClick={() => onEdit(editable.join('\n'))}>
        Добавить расширения
      </button>}
    </details>}
  </div>;
}

function StandaloneLayoutForm({onResult,onCancel,initialArticles}) {
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    onResult(null);
    try {
      const rows = standaloneRows(String(form.get('articles')));
      const result = await layoutRequest({body:{action:'create-standalone',rows}});
      onResult(result);
    } catch (failure) {
      setError(failure.message);
    } finally { setBusy(false); }
  }
  return <form className="layout-create" id="layout-create" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>Задание без поставки</legend>
      <div className="layout-create-field">
        <label htmlFor="layout-articles">Артикулы</label>
        <small id="layout-create-help" className="quiet">По одному артикулу на строку. Для новых артикулов укажите расширение во второй колонке Excel или в скобках после артикула.</small>
        <textarea id="layout-articles" name="articles" rows={4} placeholder={'GI0001.A0018\nGI0001.A0019'} required
          autoComplete="off" spellCheck={false} autoFocus aria-describedby="layout-create-help" defaultValue={initialArticles}
          onChange={() => setError('')}/>
      </div>
      <div className="layout-create-actions">
        <button type="submit" className="primary">{busy ? 'Создаём…' : 'Передать дизайнеру'}</button>
        <button type="button" className="outline" onClick={onCancel}>Отмена</button>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
    </fieldset>
  </form>;
}

export function LayoutWorkspace({themeControl,accessRevision,boxSignIn}) {
  const params = new URLSearchParams(window.location.search);
  const [tab,setTab] = useState(() => params.get('view') === 'catalog' ? 'catalog' : 'all');
  const [search,setSearch] = useState(() => params.get('article') || '');
  const [selected,setSelected] = useState(() => params.get('task') || '');
  const [sourceFilter,setSourceFilter] = useState(() => {
    const kind = params.get('sourceKind');
    const id = params.get('sourceId');
    return kind && id ? {kind,id} : null;
  });
  const [limit,setLimit] = useState(PAGE_SIZE);
  const [snapshot,setSnapshot] = useState(null);
  const [reload,setReload] = useState(0);
  const [error,setError] = useState(null);
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState(null);
  const [standaloneDraft,setStandaloneDraft] = useState(null);
  const [standaloneResult,setStandaloneResult] = useState(null);
  const results = useRef(null);
  const view = tab === 'catalog' ? 'catalog' : 'tasks';
  const refresh = () => setReload(value => value + 1);
  useEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  },[search,tab,sourceFilter]);
  useEffect(() => {
    let active;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      active?.abort();
      const request = new AbortController();
      active = request;
      layoutRequest({view,signal:request.signal}).then(data => {
        if (request.signal.aborted) return;
        setSnapshot(previous => ({view,data,photoRevision:(previous?.photoRevision ?? 0) + 1}));
        setError(null);
      }).catch(failure => {
        if (!request.signal.aborted) setError(failure);
      });
    };
    load();
    const timer = setInterval(load,30_000);
    window.addEventListener('focus',load);
    return () => {
      active?.abort();
      clearInterval(timer);
      window.removeEventListener('focus',load);
    };
  },[view,reload,accessRevision]);

  const data = snapshot?.view === view ? snapshot.data : null;
  const rows = data?.rows || empty;
  const matching = useMemo(() => {
    const query = searchable(search);
    return rows.filter(row => (tab === 'catalog' || tab === 'all' || row.status === tab) &&
      (tab === 'catalog' || !sourceFilter || sourceMatches(row, sourceFilter)) &&
      (!query || searchable([row.article,displayExtension(row),sources(row)].join(' ')).includes(query)));
  },[rows,search,tab,sourceFilter]);
  const visible = matching.slice(0,limit);
  const current = matching.find(row => keyFor(row) === selected) || visible[0];
  const login = error?.status === 401;
  const creating = standaloneDraft !== null;

  function openStandalone(articles = '') {
    setStandaloneResult(null);
    setStandaloneDraft(draft => ({articles,revision:(draft?.revision ?? 0) + 1}));
  }

  function showStandaloneResult(result) {
    setStandaloneResult(result);
    if (!result?.tasks.length) return;
    const {tasks,source} = result;
    setStandaloneDraft(null);
    setTab('all');
    setSourceFilter(tasks.length > 1 ? source : null);
    setSearch(tasks.length === 1 ? tasks[0].article : '');
    setSelected(keyFor(tasks[0]));
    setLimit(PAGE_SIZE);
    refresh();
  }

  function clearSource() {
    setSourceFilter(null);
    setSearch('');
    switchTab('all');
    const url = new URL(window.location.href);
    for (const key of ['sourceKind', 'sourceId', 'article', 'task', 'view']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
  }

  async function update(row, action, changes = {}) {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const {task,reused} = await layoutRequest({body:{action,article:row.article,extension:row.extension || '',expectedRevision:row.revision,...changes}});
      if (task && (action === 'edit-approved' || action === 'handoff')) {
        const oldKey = keyFor(row), nextKey = keyFor(task);
        const catalogRecord = action === 'handoff' && task.source === 'import';
        setSelected(nextKey);
        if (catalogRecord) setTab('catalog');
        else if (action === 'handoff' && tab !== 'all' && tab !== task.status) setTab('all');
        if (sourceFilter && !sourceMatches(task, sourceFilter)) setSourceFilter(null);
        if (oldKey !== nextKey || catalogRecord) {
          setSearch(task.article);
          const url = new URL(window.location.href);
          url.searchParams.set('article',task.article);
          url.searchParams.set('task',nextKey);
          if (catalogRecord) url.searchParams.set('view','catalog');
          if (sourceFilter && !sourceMatches(task, sourceFilter)) {
            url.searchParams.delete('sourceKind');
            url.searchParams.delete('sourceId');
          }
          window.history.replaceState(window.history.state,'',url);
        }
        setSnapshot(value => {
          if (value?.view !== view) return value;
          const known = value.data.rows.some(entry => keyFor(entry) === nextKey);
          const rows = value.data.rows.flatMap(entry => {
            const key = keyFor(entry);
            if (key === nextKey) return [{...entry,...task}];
            if (key !== oldKey) return [entry];
            return known ? [] : [{...entry,...task}];
          });
          return {...value,data:{...value.data,rows}};
        });
      }
      const notices = {handoff:'Макет передан на проверку.',return:'Макет возвращён Кириллу.',approve:'Макет подтверждён.',
        'edit-approved':'Кратность сохранена.'};
      const existing = {review:'Макет уже на проверке.',approved:'Макет уже подтверждён.'};
      setFeedback({message:(action === 'handoff' && reused && existing[task?.status]) || notices[action]});
      refresh();
      return 'saved';
    } catch (failure) {
      setFeedback({error:true,message:failure.message});
      if (failure.status === 401) setError(failure);
      if (failure.status === 409) {
        refresh();
        return 'conflict';
      }
    } finally { setBusy(false); }
  }

  function switchTab(next) {
    setTab(next);
    setSelected('');
    setLimit(PAGE_SIZE);
    setFeedback(null);
    setError(null);
  }

  return <div className="print-main layout-workspace">
    <PrintingHeader title="Макеты">{themeControl}{data?.access === 'box' && !login && <MainSignInLink/>}
      <a className="outline" href="/">Сменить участок</a>
    </PrintingHeader>
    {login ? <LayoutSignIn boxSignIn={boxSignIn} onRefresh={refresh}/> : <main className="layout-workspace-main">
      <section className="layout-list" aria-labelledby="layout-title">
        <div className="layout-list-heading">
          <h1 id="layout-title">Макеты</h1>
          {data?.canCreate === true && <button className="primary" type="button" aria-expanded={creating}
            aria-controls="layout-create" disabled={creating || busy} onClick={() => openStandalone()}>Создать задание</button>}
        </div>
        {creating && data?.canCreate === true && <StandaloneLayoutForm key={standaloneDraft.revision} initialArticles={standaloneDraft.articles}
          onResult={showStandaloneResult} onCancel={() => {
          setStandaloneResult(null);
          setStandaloneDraft(null);
        }}/>}
        {standaloneResult && <StandaloneLayoutResult result={standaloneResult} onEdit={openStandalone}/>}
        <SearchField label="Артикул или поставка" maxLength={160} value={search}
          onChange={event => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}/>
        {sourceFilter && view !== 'catalog' && <div className="layout-source-filter">
          <span>{sourceFilter.name || 'Задания по ссылке'}</span>
          <button type="button" className="outline" onClick={clearSource}>Показать все задачи</button>
        </div>}
        <div className="layout-tabs" role="group" aria-label="Список макетов">
          {taskTabs.map(([key,label]) => <button key={key} type="button" className="outline"
            aria-pressed={tab === key} onClick={() => switchTab(key)} disabled={busy}>{label}</button>)}
          <button type="button" className="outline layout-catalog-tab" aria-pressed={tab === 'catalog'}
            onClick={() => switchTab('catalog')} disabled={busy}>Все макеты</button>
        </div>
        <div className="layout-results" ref={results} role="region" aria-label="Список артикулов"
          tabIndex={visible.length ? 0 : undefined}>
          {error && <p className="notice error" role="alert">{error.message} <button type="button" className="link" onClick={refresh}>Повторить</button></p>}
          {!error && !data && <p className="notice" role="status">Загружаем макеты…</p>}
          {data && !matching.length && <p className="notice">{search ? 'По этому запросу макетов нет.' : 'В этом списке пока нет макетов.'}</p>}
          {visible.length > 0 && <LayoutRegistry rows={visible} selected={current && keyFor(current)} catalog={view === 'catalog'}
            photoRevision={snapshot.photoRevision}
            onSelect={key => { setSelected(key); setFeedback(null); }}/>}
          {matching.length > visible.length && <button type="button" className="outline layout-more"
            onClick={() => setLimit(value => value + PAGE_SIZE)}>Показать ещё</button>}
        </div>
      </section>
      <section className="layout-detail" id="layout-detail" aria-label="Карточка макета">
        {feedback && <p className={'notice ' + (feedback.error ? 'error' : 'success')}
          role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
        {current && <fieldset className="layout-detail-fields" disabled={busy || Boolean(error)}>
          <LayoutDetail key={keyFor(current)+':'+current.status} row={current} role={data.role} onUpdate={update} photoRevision={snapshot.photoRevision}
            canEditApproved={data.canEditApproved === true}/>
        </fieldset>}
      </section>
    </main>}
  </div>;
}
