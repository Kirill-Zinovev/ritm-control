import React, { useEffect, useMemo, useState } from 'react';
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
const caption = row => [departmentLabel[row.department] || row.department,row.extension].filter(Boolean).join(' · ');
const keyFor = row => row.id || JSON.stringify([row.article,row.extension]);

function mainEntrance() {
  const url = new URL('/',window.location.href);
  url.port = '8671';
  return url.href;
}

function LayoutState({status}) {
  return <span className={'layout-state '+(layoutTaskLabels[status] ? status : '')}>{layoutTaskLabels[status] || 'Не проверено'}</span>;
}

function LayoutRegistry({rows, selected, onSelect, catalog}) {
  return <table className="layout-registry">
    <thead><tr>
      <th scope="col">Артикул</th>
      <th scope="col">{catalog ? 'Рулонная печать' : 'Поставка или запасы'}</th>
      <th scope="col">{catalog ? 'Xerox' : 'Статус'}</th>
    </tr></thead>
    <tbody>{rows.map(row => {
      const key = keyFor(row);
      return <tr key={key} className={selected === key ? 'active' : undefined}>
        <td><button className="layout-product" type="button" onClick={() => onSelect(key)}
          aria-pressed={selected === key} aria-controls="layout-detail">
          <ProductPhoto key={row.photoUrl || ''} url={row.photoUrl}/>
          <span><strong>{row.article}</strong>{caption(row) && <small>{caption(row)}</small>}</span>
        </button></td>
        <td>{catalog ? row.rollMultiple ?? '—' : sources(row) || '—'}</td>
        <td>{catalog ? row.xeroxMultiple ?? '—' : <LayoutState status={row.status}/>}</td>
      </tr>;
    })}</tbody>
  </table>;
}

function LayoutProgress({row}) {
  if (row.source === 'import') return null;
  return <ol className="layout-progress" aria-label="Этапы макета">
    <li data-state={row.status === 'designer' ? 'current' : 'done'}>
      <strong>Кирилл Хохлов</strong>
      <small>{row.status === 'designer' ? 'Готовит макет' : 'Передал на проверку'}</small>
    </li>
    {row.status !== 'designer' && <li data-state={row.status === 'review' ? 'current' : 'done'}>
      <strong>Константин Быков</strong>
      <small>{row.status === 'review' ? 'Проверяет макет' : 'Подтвердил макет'}</small>
    </li>}
  </ol>;
}

function LayoutDetail({row, role, onUpdate}) {
  const [roll,setRoll] = useState(row.rollMultiple ?? '');
  const [xerox,setXerox] = useState(row.xeroxMultiple ?? '');
  const [comment,setComment] = useState('');
  const [copied,setCopied] = useState('');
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
      <ProductPhoto key={row.photoUrl || ''} url={row.photoUrl} loading="eager"/>
      <div>
        <h2>{row.article}</h2>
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
    {designer && <button type="button" className="primary layout-handoff"
      onClick={() => void onUpdate(row,'handoff')}>Передать на проверку</button>}
    {reviewer && <form className="layout-review" onSubmit={review}>
      <fieldset>
        <legend>Кратность</legend>
        <div className="layout-multiples">
          <label>Рулонная печать<input type="number" step="1" min="1" max="100000" value={roll}
            onChange={event => setRoll(event.target.value)} placeholder="—"/></label>
          <label>Xerox<input type="number" step="1" min="1" max="100000" value={xerox}
            onChange={event => setXerox(event.target.value)} placeholder="—"/></label>
        </div>
      </fieldset>
      <label>Комментарий для Кирилла<textarea rows="3" maxLength="1000" value={comment}
        placeholder="Что нужно исправить?" onChange={event => setComment(event.target.value)}/></label>
      <button className="outline" type="button" disabled={!comment.trim()}
        onClick={() => void onUpdate(row,'return',{comment:comment.trim()})}>Вернуть на доработку</button>
      <button className="primary" type="submit">Подтвердить макет</button>
    </form>}
    {!reviewer && row.status === 'approved' && <dl className="layout-multiples layout-approved">
      <div><dt>Кратность · Рулонная печать</dt><dd>{row.rollMultiple ?? '—'}</dd></div>
      <div><dt>Кратность · Xerox</dt><dd>{row.xeroxMultiple ?? '—'}</dd></div>
    </dl>}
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

function StandaloneLayoutForm({onCreate,onCancel}) {
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const result = await layoutRequest({body:{
        action:'create-standalone',article:String(form.get('article')).trim(),extension:String(form.get('extension')).trim(),
      }});
      onCreate(result);
    } catch (failure) {
      setError(failure.message);
    } finally { setBusy(false); }
  }
  return <form className="layout-create" id="layout-create" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>Задание без поставки</legend>
      <div className="layout-create-fields">
        <label>Артикул<input name="article" placeholder="Например, MT0012.A0318" maxLength={140} required
          autoComplete="off" spellCheck={false} autoFocus/></label>
        <label>Расширение<input name="extension" placeholder="Например, CBI" maxLength={48} required
          autoComplete="off" spellCheck={false}/></label>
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
  const [tab,setTab] = useState('all');
  const [search,setSearch] = useState(() => params.get('article') || '');
  const [selected,setSelected] = useState(() => params.get('task') || '');
  const [limit,setLimit] = useState(PAGE_SIZE);
  const [snapshot,setSnapshot] = useState(null);
  const [reload,setReload] = useState(0);
  const [error,setError] = useState(null);
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState(null);
  const [creating,setCreating] = useState(false);
  const view = tab === 'catalog' ? 'catalog' : 'tasks';
  const refresh = () => setReload(value => value + 1);
  useEffect(() => {
    let active;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      active?.abort();
      const request = new AbortController();
      active = request;
      layoutRequest({view,signal:request.signal}).then(data => {
        if (request.signal.aborted) return;
        setSnapshot({view,data});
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
      (!query || searchable([row.article,row.extension,sources(row)].join(' ')).includes(query)));
  },[rows,search,tab]);
  const visible = matching.slice(0,limit);
  const current = matching.find(row => keyFor(row) === selected) || visible[0];
  const login = error?.status === 401;

  function showCreated({task,created}) {
    setCreating(false);
    setTab('all');
    setSearch(task.article);
    setSelected(keyFor(task));
    setLimit(PAGE_SIZE);
    setFeedback({message:created ? 'Задание создано. Уведомление Аркадия в очереди.' : 'Задание уже есть. Открыли текущую карточку.'});
    refresh();
  }

  async function update(row, action, changes = {}) {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await layoutRequest({body:{action,article:row.article,extension:row.extension || '',expectedRevision:row.revision,...changes}});
      const notices = {handoff:'Макет передан на проверку.',return:'Макет возвращён Кириллу.',approve:'Макет подтверждён.'};
      setFeedback({message:notices[action]});
      refresh();
    } catch (failure) {
      setFeedback({error:true,message:failure.message});
      if (failure.status === 401) setError(failure);
      if (failure.status === 409) refresh();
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
            aria-controls="layout-create" disabled={creating || busy} onClick={() => setCreating(true)}>Создать задание</button>}
        </div>
        {creating && data?.canCreate === true && <StandaloneLayoutForm onCreate={showCreated} onCancel={() => setCreating(false)}/>}
        <SearchField label="Артикул или поставка" maxLength={160} value={search}
          onChange={event => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}/>
        <div className="layout-tabs" role="group" aria-label="Список макетов">
          {taskTabs.map(([key,label]) => <button key={key} type="button" className="outline"
            aria-pressed={tab === key} onClick={() => switchTab(key)} disabled={busy}>{label}</button>)}
          <button type="button" className="outline layout-catalog-tab" aria-pressed={tab === 'catalog'}
            onClick={() => switchTab('catalog')} disabled={busy}>Все макеты</button>
        </div>
        {error && <p className="notice error" role="alert">{error.message} <button type="button" className="link" onClick={refresh}>Повторить</button></p>}
        {!error && !data && <p className="notice" role="status">Загружаем макеты…</p>}
        {data && !matching.length && <p className="notice">{search ? 'По этому запросу макетов нет.' : 'В этом списке пока нет макетов.'}</p>}
        {visible.length > 0 && <LayoutRegistry rows={visible} selected={current && keyFor(current)} catalog={view === 'catalog'}
          onSelect={key => { setSelected(key); setFeedback(null); }}/>}
        {matching.length > visible.length && <button type="button" className="outline layout-more"
          onClick={() => setLimit(value => value + PAGE_SIZE)}>Показать ещё</button>}
      </section>
      <section className="layout-detail" id="layout-detail" aria-label="Карточка макета">
        {feedback && <p className={'notice ' + (feedback.error ? 'error' : 'success')}
          role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
        {current && <fieldset className="layout-detail-fields" disabled={busy || Boolean(error)}>
          <LayoutDetail key={keyFor(current)+':'+current.status} row={current} role={data.role} onUpdate={update}/>
        </fieldset>}
      </section>
    </main>}
  </div>;
}
