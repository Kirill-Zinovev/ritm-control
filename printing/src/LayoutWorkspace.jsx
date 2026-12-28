import { connected } from "./changeHints.js";
import { useCatalogRevision } from './useCatalogRevision.js';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ProductPhoto } from './BatchWork.jsx';
import { LayoutCatalogAvailability, LayoutCatalogState, defaultLayoutDisableReason } from './LayoutCatalogAvailability.jsx';
import { PrintingHeader, SearchField } from './PrintingChrome.jsx';
import { LayoutEmployeeAccess } from './LayoutEmployeeAccess.jsx';
import {
  LAYOUT_BATCH_SIZE, layoutMoscowDay, layoutRegistryDates, layoutSourceList, layoutSourceNames, layoutRequest, layoutTaskLabels,
  sortLayoutRegistryRows, submitLayoutBatch,
} from './layout-status.mjs';
import { RegisterApprovedLayout } from './RegisterApprovedLayout.jsx';
import './layout-workspace.css';

const layoutCacheAge = 30_000;

const symbols = {
  table: 'M3 5h18v14H3zM3 10h18M3 15h18M9 5v14',
  gallery:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  designer: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  review: 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  approved: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7',
  catalog: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  expand: 'M14 4h6v6M20 4l-6 6M4 14v6h6M4 20l6-6',
  plus: 'M12 4v16M4 12h16',
  edit: 'M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4',
  remove: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
};
function Icon({name}) {
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={symbols[name]}/></svg>;
}

function LayoutSources({row}) {
  const names = layoutSourceList(row);
  if (!names.length) return '—';
  return <span className="layout-sources">{names.map((name,index) => {
    const prefix = name.match(/^(WB|ВБ|OZON|ОЗОН)(?=\s|$)/iu)?.[0];
    const market = prefix && (/^(WB|ВБ)$/iu.test(prefix) ? 'WB' : 'OZON');
    return <span key={index}>{market && <b data-market={market}>{market}</b>}
      {prefix ? name.slice(prefix.length).trim() : name}</span>;
  })}</span>;
}

function LayoutPreview({row,photoRevision,iconOnly=false}) {
  const modal = useRef(null);
  const [failed,setFailed] = useState(false);
  useEffect(() => { setFailed(false); },[photoRevision]);
  if (!row.photoUrl || failed) return <p className="quiet">Нет фото</p>;
  const photo = <img loading="lazy" src={row.photoUrl} alt={row.article} referrerPolicy="no-referrer" onError={() => setFailed(true)}/>;
  const zoomLabel = 'Увеличить фото ' + row.article;
  const openPhoto = () => modal.current.showModal();
  return <>
    {iconOnly ? <div className="layout-preview">
      {photo}
      <button className="catalog-zoom-button" type="button" aria-label={zoomLabel} onClick={openPhoto}>
        <Icon name="expand"/>
      </button>
    </div> : <button className="layout-preview" type="button" aria-label={zoomLabel} onClick={openPhoto}>
      {photo}
      <span><Icon name="expand"/></span>
    </button>}
    <dialog className="layout-zoom" ref={modal} aria-label={'Фото ' + row.article}
      onClick={event => { if (event.target === event.currentTarget) modal.current.close(); }}>
      <button type="button" className="outline" aria-label="Закрыть фото" onClick={() => modal.current.close()}>×</button>
      <ProductPhoto url={row.photoUrl} retryRevision={photoRevision}/>
    </dialog>
  </>;
}

const taskTabs = [
  ['designer','У дизайнера'],
  ['review','На проверке'],
  ['approved','Готово'],
];
const PAGE_SIZE = 60;
const departmentLabel = {box:'Бокс',roll:'Рулонная печать'};
const layoutSourceKinds = {supply:'Поставки',stock:'Запасы',standalone:'Без поставки'};
const empty = [];
const searchable = value => String(value ?? '').normalize('NFC').trim().toLocaleLowerCase('ru');
const usesCatalogCode = row => !row.keepStandaloneCode && !row.extensionCorrectedByReviewer;
const displayExtension = row => (usesCatalogCode(row) && row.catalogExtension) || row.extension || '';
const extensionChoice = row => displayExtension(row) ? `code:${displayExtension(row)}` : 'unspecified';
const shortCode = row => usesCatalogCode(row) && row.catalogExtension && row.extension && row.catalogExtension !== row.extension
    ? `${row.extension} → ${row.catalogExtension}`
    : displayExtension(row);
const caption = row => [departmentLabel[row.department] || row.department, shortCode(row) || 'Расширение не указано'].filter(Boolean).join(' · ');
const keyFor = row => row.id || JSON.stringify([row.article,row.extension]);
const pairKey = row => JSON.stringify([row.article,row.extension || '']);
const revisionKey = row => JSON.stringify([keyFor(row),row.revision]);
const isNewTask = row => row.status === 'designer' && !row.designerStartedAt && !row.handedOffAt;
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

function LayoutState({row}) {
  const {status} = row;
  const isNew = isNewTask(row);
  return <span className={'layout-state '+(isNew ? 'new' : layoutTaskLabels[status] ? status : '')}>
    {isNew ? 'Новая задача' : layoutTaskLabels[status] || 'Не проверено'}
  </span>;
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

function downloadCatalogArticles(rows) {
  const articles = [...new Set(rows.map(row => row.article))].sort((a,b) => a.localeCompare(b,'ru',{numeric:true}));
  const url = URL.createObjectURL(new Blob([articles.join('\r\n') + '\r\n'], {type:'text/plain;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Макеты без расширения.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CatalogViewSwitch({mode,onChange}) {
  return <div className="catalog-switch" role="group" aria-label="Вид макетов">
    {Object.entries({table:'Таблица',gallery:'Галерея'}).map(([id,title]) =>
      <button key={id} type="button" className="outline" aria-pressed={mode === id}
        title={title} aria-label={title} onClick={() => onChange(id)}><Icon name={id}/></button>)}
  </div>;
}

const RegistryRow = React.memo(function RegistryRow({row,active,catalog,gallery,hasBatch,eligible,checked,disabled,actions,photoRevision}) {
  const key = keyFor(row);
  const onSelect = id => actions.current.onSelect(id);
  const checkbox = eligible && <input type="checkbox" checked={checked} disabled={disabled}
    aria-label={`Выбрать ${row.article}${displayExtension(row) ? ` · ${displayExtension(row)}` : ''}`}
    onChange={event => actions.current.onToggle(key,event.target.checked)}/>;
      if (catalog && gallery) return <article key={key} className={active ? 'active' : ''}
        onClick={event => {
          if (!event.target.closest('button, input, dialog')) onSelect(key);
        }}>
        {checkbox}
        <div className="catalog-image"><LayoutPreview iconOnly key={row.photoUrl} row={row} photoRevision={photoRevision}/></div>
        <button type="button" className="catalog-open" onClick={() => onSelect(key)}
          aria-pressed={active} aria-controls="layout-detail">
          <strong>{row.article}</strong><span className="layout-code" title={caption(row)}>{shortCode(row) || '—'}</span>
          <LayoutCatalogState row={row}/>
        </button>
        <CopyLayoutArticle article={row.article}/>
      </article>;
      return <tr key={key} className={active ? 'active' : undefined}
        onClick={event => {
          if (!event.target.closest('button, input')) onSelect(key);
        }}>
        {hasBatch && <td className="layout-select-cell">{checkbox}</td>}
        <td><div className="layout-article-actions">
          <button className="layout-product" type="button" onClick={() => onSelect(key)}
            aria-pressed={active} aria-controls="layout-detail">
            <ProductPhoto key={row.photoUrl || ''} url={row.photoUrl} retryRevision={photoRevision}/>
            <span><strong>{row.article}</strong>{!catalog && <small className="layout-code">{caption(row)}</small>}</span>
          </button>
          <CopyLayoutArticle article={row.article}/>
        </div></td>
        {catalog && <td><span className="layout-code" title={caption(row)}>{shortCode(row) || '—'}</span></td>}
        <td>{catalog ? row.rollMultiple ?? '—' : <LayoutSources row={row}/>}</td>
        <td>{catalog ? row.xeroxMultiple ?? '—' : <>
          <LayoutState row={row}/>
          <LayoutRegistryDates row={row}/>
        </>}</td>
        {catalog && <><td><LayoutCatalogState row={row}/></td>
          <td>{row.approvedAt ? <LayoutDate value={row.approvedAt}/> : '—'}</td></>}
      </tr>;

});

function reconcileRows(previous, rows) {
  if (!previous?.length || !rows?.length) return rows;
  const byKey = new Map(previous.map(row => [keyFor(row),row]));
  return rows.map(row => {
    const prior = byKey.get(keyFor(row));
    return prior && JSON.stringify(prior) === JSON.stringify(row) ? prior : row;
  });
}

function LayoutRegistry({gallery,rows, selected, onSelect, catalog, photoRevision, batch}) {
  const all = useRef(null);
  const eligibleCount = batch?.eligible.size ?? 0;
  const selectable = catalog ? eligibleCount : Math.min(eligibleCount,LAYOUT_BATCH_SIZE);
  const visibleNoun = catalog ? 'доступные макеты' : 'показанные задания';
  useEffect(() => {
    if (all.current) all.current.indeterminate = batch?.count > 0 && batch.count < selectable;
  },[batch?.count,selectable,gallery]);
  const selectAll = batch && (<input ref={all} type="checkbox" aria-label={eligibleCount > selectable
          ? `Выбрать до ${selectable} показанных заданий` : `Выбрать все ${visibleNoun}`}
          disabled={batch.disabled} checked={batch.count === selectable} onChange={event => batch.onSelectAll(event.target.checked)}/>
      );
  const actions = useRef({});
  React.useLayoutEffect(() => { actions.current = {onSelect,onToggle:batch?.onToggle}; });
  const renderRow = row => {
    const key = keyFor(row);
    const checked = !!batch?.keys.has(key);
    return <RegistryRow key={key} row={row} active={selected === key} catalog={catalog} gallery={gallery}
      hasBatch={!!batch} eligible={!!batch?.eligible.has(key)} checked={checked} actions={actions}
      disabled={!!batch && (batch.disabled || (!catalog && batch.count >= selectable && !checked))}
      photoRevision={photoRevision}/>;
  };
  if (catalog && gallery) return <>
    {batch && <label className="catalog-all">{selectAll} Выбрать все доступные ({eligibleCount})</label>}
    <div className="catalog-gallery">{rows.map(renderRow)}</div>
  </>;
  return <table className="layout-registry" data-catalog={catalog}>
    <thead><tr>
      {batch && <th scope="col" className="layout-select-cell">{selectAll}</th>}
      <th scope="col" className="layout-article-cell">Артикул</th>
      {catalog && <th scope="col">Расш.</th>}
      <th scope="col">{catalog ? 'Рулон' : 'Поставка или запасы'}</th>
      <th scope="col" className={catalog ? undefined : 'layout-status-cell'}>{catalog ? 'Xerox' : 'Статус'}</th>
      {catalog && <><th scope="col">Статус</th><th scope="col">Готово</th></>}
    </tr></thead>
    <tbody>{rows.map(renderRow)}</tbody>
  </table>;
}

function LayoutFilters({
  showSources,sourceKind,onSourceKind,extensions,extension,onExtension,availability,onAvailability,
  dateOrder,onDateOrder,onReset,disabled,
}) {
  return <div className="layout-filters" aria-label="Фильтры макетов" role="group">
    {showSources && <label>Источник<select aria-label="Источник" value={sourceKind} onChange={event => onSourceKind(event.target.value)} disabled={disabled}>
      <option value="">Все источники</option>
      {Object.entries(layoutSourceKinds).map(([kind,label]) => <option key={kind} value={kind}>{label}</option>)}
    </select></label>}
    <label>Расширение печати<select aria-label="Расширение печати" value={extension} onChange={event => onExtension(event.target.value)} disabled={disabled}>
      <option value="">Все расширения</option>
      {extensions.map(([value,label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    {!showSources && <label>Статус макета<select aria-label="Статус макета" value={availability} onChange={event => onAvailability(event.target.value)} disabled={disabled}>
      <option value="">Все статусы</option>
      <option value="enabled">Действующие</option>
      <option value="disabled">Отключённые</option>
    </select></label>}
    <label>Сортировка<select aria-label="Сортировка" value={dateOrder} onChange={event => onDateOrder(event.target.value)} disabled={disabled}>
      <option value="">{showSources ? 'По обновлению' : 'По артикулу'}</option>
      <option value="newest">Сначала новые</option>
      <option value="oldest">Сначала старые</option>
    </select></label>
    {(extension || (showSources ? sourceKind : availability)) &&
      <button className="outline" type="button" disabled={disabled} onClick={onReset}>Сбросить фильтры</button>}
  </div>;
}

function LayoutBatchResult({outcome,onOpen}) {
  if (!outcome) return null;
  if (outcome.error) return <p className="notice error layout-create-result" role="alert">{outcome.error}</p>;
  const {mode,done,reused,failures} = outcome;
  const summary = [done > 0 && (mode === 'disable' ? `Отключено макетов ${done}` : `Передано на проверку ${done}`),
    reused > 0 && `Уже обработано ${reused}`,
    failures.length > 0 && `Требуют внимания ${failures.length}`].filter(Boolean).join(' · ');
  return <div className="notice layout-create-result layout-batch-result">
    <p role="status">{summary}.</p>
    {failures.length > 0 && <details open={failures.length <= LAYOUT_BATCH_SIZE}>
      <summary>{mode === 'disable' ? 'Макеты, которые нужно проверить' : 'Задания, которые нужно проверить'}</summary>
      <ul>{failures.map(({row,message}) => <li key={keyFor(row)}>
        <button className="link" type="button" onClick={() => onOpen(keyFor(row))}>{row.article}</button>
        {displayExtension(row) && ` · ${displayExtension(row)}`} · {message}
      </li>)}</ul>
    </details>}
  </div>;
}

function LayoutDate({value}) {
  const date = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? <time dateTime={value}>{layoutDate.format(date)} МСК</time> : null;
}

function LayoutRegistryDates({row}) {
  const dates = layoutRegistryDates(row);
  return dates.length > 0 && <div className="layout-registry-dates">
    {dates.map(({field,label,value}) => <div key={field}>
      <span>{label}</span> <LayoutDate value={value}/>
    </div>)}
  </div>;
}

function LayoutProgress({row}) {
  if (row.registeredApproved === true) return <ol className="layout-progress" aria-label="Регистрация макета">
    <li data-state="done"><strong>Добавлено в Боксе</strong><LayoutDate value={row.approvedAt}/></li>
  </ol>;
  if (row.source === 'import') return null;
  const isNew = isNewTask(row);
  return <ol className="layout-progress" aria-label="Этапы макета">
    {row.createdAt && <li data-state="done">
      <strong>Задание создано</strong>
      <LayoutDate value={row.createdAt}/>
    </li>}
    <li data-state={isNew ? 'waiting' : row.status === 'designer' ? 'current' : 'done'}>
      <strong>Кирилл Хохлов</strong>
      <small>{isNew ? 'Ожидает начала работы' : row.status === 'designer' ? 'Готовит макет' : 'Передал на проверку'}</small>
      {row.designerStartedAt && row.designerStartedAt !== row.handedOffAt && row.status === 'designer' &&
        <LayoutDate value={row.designerStartedAt}/>}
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
    <h3>Кратность</h3>
    <dl className="layout-multiples layout-approved">
      <div><dt>Рулонная печать</dt><dd>{row.rollMultiple ?? '—'}</dd></div>
      <div><dt>Xerox</dt><dd>{row.xeroxMultiple ?? '—'}</dd></div>
    </dl>
    {editable && <button className="outline layout-edit-approved-button" type="button" onClick={() => setDraft({
      revision:row.revision,roll:row.rollMultiple ?? '',xerox:row.xeroxMultiple ?? '',
    })}><Icon name="edit"/>Изменить кратность</button>}
  </>;
}

function EditLayoutExtension({row,onUpdate}) {
  const [draft,setDraft] = useState(null);
  if (!draft) return <button type="button" className="outline layout-edit-approved-button"
    onClick={() => setDraft({extension:row.extension || '',revision:row.revision})}><Icon name="edit"/>Изменить расширение</button>;

  const nextExtension = draft.extension.trim().toUpperCase();
  const suggest = row.catalogExtension && row.catalogExtension !== nextExtension && row.catalogExtension !== row.extension;

  async function save(event) {
    event.preventDefault();
    const result = await onUpdate(row,'edit-extension',{expectedRevision:draft.revision,nextExtension});
    if (result === 'saved' || result === 'conflict') setDraft(null);
  }

  return <form className="layout-handoff-fields" onSubmit={save}>
    <label>Расширение печати
      <input value={draft.extension} required maxLength={40} autoFocus autoComplete="off" spellCheck={false}
        onChange={event => setDraft({...draft,extension:event.target.value})}/>
    </label>
    {row.status === 'review' && <small className="quiet">Дизайнер заново передаст файл с исправленным расширением на проверку.</small>}
    <div className="layout-create-actions">
      <button type="submit" className="primary" disabled={!nextExtension || nextExtension === row.extension}>Сохранить</button>
      <button type="button" className="outline" onClick={() => setDraft(null)}>Отмена</button>
      {suggest && <button type="button" className="outline"
        onClick={() => setDraft({...draft,extension:row.catalogExtension})}>Взять {row.catalogExtension} из справочника</button>}
    </div>
  </form>;
}

function DeleteLayout({row, onUpdate}) {
  const dialog = useRef(null);
  const target = useRef(null);
  const cancel = useRef(null);
  const titleId = useId();
  const descriptionId = useId();

  function open() {
    target.current = row;
    dialog.current.showModal();
    cancel.current?.focus();
  }

  function confirm() {
    const confirmed = target.current;
    dialog.current.close();
    if (confirmed) void onUpdate(confirmed,'delete-layout');
  }

  return <>
    <button className="outline layout-delete-action" type="button" onClick={open}><Icon name="remove"/>Удалить макет</button>
    <dialog className="layout-delete-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
      onClose={() => { target.current = null; }}>
      <h2 id={titleId}>Удалить запись о макете?</h2>
      <div id={descriptionId}>
        <p><strong>{row.article} · {row.extension || 'Без расширения'}</strong></p>
        <p>Запись исчезнет из списка макетов. Файл .cdr и журнал печати сохранятся.</p>
      </div>
      <div className="layout-create-actions">
        <button className="outline" type="button" ref={cancel} onClick={() => dialog.current.close()}>Отмена</button>
        <button className="outline layout-delete-action" type="button" onClick={confirm}>Удалить запись</button>
      </div>
    </dialog>
  </>;
}

function LayoutDetail({row, catalog, role, canEditApproved, canDeleteLayout, onUpdate, photoRevision, fileExtension, onFileExtension, batchActive}) {
  const [roll,setRoll] = useState(row.rollMultiple ?? '');
  const [xerox,setXerox] = useState(row.xeroxMultiple ?? '');
  const [comment,setComment] = useState('');
  const [copied,setCopied] = useState('');
  const designer = role === 'designer' && row.status === 'designer';
  const canTake = designer && isNewTask(row);
  const reviewer = role === 'reviewer' && row.status === 'review';
  const multiple = (value) => value === '' ? undefined : Number(value);
  const file = row.fileName || row.filePath?.split(/[\\/]/).at(-1);
  const catalogHandoffFile = designer && usesCatalogCode(row) && row.extension && row.catalogExtension && row.catalogExtension !== row.extension
    ? `${row.article}(${row.catalogExtension}).cdr` : '';
  const handoffLabel = batchActive ? 'Передать этот макет на проверку' : 'Передать на проверку';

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
      {!catalog && row.sources?.length > 0 && <LayoutSources row={row}/>}
      <div className="layout-article-actions">
        <h2>{row.article}</h2><CopyLayoutArticle article={row.article}/>
        <small className="layout-code">{caption(row)}</small>
        {catalog || (row.status === 'approved' && row.disabled === true) ? <LayoutCatalogState row={row}/> : <LayoutState row={row}/>}
      </div>
      {!usesCatalogCode(row) && row.catalogExtension && row.catalogExtension !== row.extension &&
        <p className="quiet">Код в справочнике · {row.catalogExtension}</p>}
    </div>
    <LayoutPreview key={row.photoUrl} row={row} photoRevision={photoRevision}/>
    {file && <div className="layout-file">
      <strong>{file}</strong>
      {row.filePath && <button className="link" type="button" onClick={copyPath}>Копировать путь</button>}
      {copied && <small role="status">{copied}</small>}
      {copied.startsWith('Скопируйте') && <input readOnly aria-label="Путь к файлу" value={row.filePath} onFocus={event => event.currentTarget.select()}/>}
    </div>}
    {(catalog || reviewer) && (row.source !== 'import' || row.registeredApproved)
      ? <details className="layout-history"><summary>История макета</summary><LayoutProgress row={row}/></details>
      : <LayoutProgress row={row}/>}
    {row.comment && <div className="layout-remark">
      <strong>Доработка{row.commentBy ? ' · '+row.commentBy : ''}</strong>
      <p>{row.comment}</p>
    </div>}
    {catalogHandoffFile && <div className="layout-file">
      <span className="quiet">Файл для проверки</span>
      <strong>{catalogHandoffFile}</strong>
    </div>}
    {designer && <div className="layout-designer-actions">
      {canTake && <button type="button" className="primary layout-handoff" onClick={() => void onUpdate(row,'take')}>Взять в работу</button>}
      {row.extension
        ? <button type="button" className={(canTake ? 'outline' : 'primary')+' layout-handoff'}
          onClick={() => void onUpdate(row,'handoff')}>{handoffLabel}</button>
        : <form className="layout-handoff-fields" onSubmit={event => {
          event.preventDefault();
          const extension = fileExtension.trim();
          void onUpdate(row,'handoff',extension ? {fileExtension:extension} : {});
        }}>
          <label>Расширение макета
            <input value={fileExtension} onChange={event => onFileExtension(event.target.value)} maxLength={48}
              autoComplete="off" spellCheck={false} placeholder="Укажите, если файлов несколько"/>
          </label>
          <button type="submit" className={(canTake ? 'outline' : 'primary')+' layout-handoff'}>{handoffLabel}</button>
        </form>}
    </div>}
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
    {row.status === 'approved' && <div className="layout-approved-panel">
      <ApprovedLayoutMultiples row={row} editable={canEditApproved} onUpdate={onUpdate}/>
      {(canEditApproved || row.disabled === true) && <LayoutCatalogAvailability
        key={row.availabilityRevision ?? 0} row={row} editable={canEditApproved} onUpdate={onUpdate}/>}
    </div>}
    <div className="layout-tools">
      {canEditApproved && row.source === 'manual' && (row.status === 'designer' || row.status === 'review') &&
        <EditLayoutExtension row={row} onUpdate={onUpdate}/>}
      {canDeleteLayout && Number.isSafeInteger(row.revision) && row.revision > 0 && <DeleteLayout row={row} onUpdate={onUpdate}/>}
    </div>
  </>;
}

function LayoutSignIn({boxSignIn,onRefresh,onChooseReviewer}) {
  const [entry,setEntry] = useState('');
  return <main className="layout-sign-in">
    <h1>Макеты</h1>
    <div className="layout-entry-options" role="group" aria-label="Вход в макеты">
      <button className="outline" type="button" aria-pressed={entry === 'designer'} onClick={() => setEntry('designer')}>Дизайнер</button>
      <button className="outline" type="button" aria-pressed={entry === 'reviewer'} onClick={() => {
        setEntry('reviewer');
        onChooseReviewer();
      }}>Проверяющий</button>
    </div>
    {entry === 'designer' && <LayoutEmployeeAccess onRefresh={onRefresh} inline onCancel={() => setEntry('')}/>}
    {entry === 'reviewer' && boxSignIn}
  </main>;
}

const standaloneSkipReasons = {
  disabled:'Макет отключён. Его можно включить во вкладке «Все макеты».',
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

export function LayoutWorkspace({themeControl,accessRevision,boxSignIn,areaControl,onLogout,loggingOut,switchingArea,accessError}) {
  const params = new URLSearchParams(window.location.search);
  const fromPrintingMenu = params.get('entry') === 'printing';
  const linkedTask = params.get('task');
  const [tabChoice,setTab] = useState(() => params.get('view') === 'catalog' ? 'catalog' : null);
  const [search,setSearch] = useState(() => params.get('article') || '');
  const [selected,setSelected] = useState(() => linkedTask || '');
  const [sourceFilter,setSourceFilter] = useState(() => {
    const kind = params.get('sourceKind');
    const id = params.get('sourceId');
    return kind && id ? {kind,id} : null;
  });
  const [sourceKind,setSourceKind] = useState('');
  const [extension,setExtension] = useState('');
  const [availability,setAvailability] = useState('');
  const [dateOrder,setDateOrder] = useState('');
  const [approvalDay,setApprovalDay] = useState(() => layoutMoscowDay(Date.now()));
  const [batchKeys,setBatchKeys] = useState(() => new Set());
  const [fileExtensions,setFileExtensions] = useState(() => new Map());
  const [batchOutcome,setBatchOutcome] = useState(null);
  const [batchDisableReason,setBatchDisableReason] = useState(null);
  const [limit,setLimit] = useState(PAGE_SIZE);
  const [snapshot,setSnapshot] = useState(null);
  const [reload,setReload] = useState(0);
  const [error,setError] = useState(null);
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState(null);
  const [standaloneDraft,setStandaloneDraft] = useState(null);
  const [standaloneResult,setStandaloneResult] = useState(null);
  const [registrationOptions,setRegistrationOptions] = useState(null);
  const results = useRef(null);
  const nextCatalogRows = useRef(null);
  const view = tabChoice === 'catalog' ? 'catalog' : 'tasks';
  // Keep the two datasets within this signed-in workspace only. Writes and
  // revision changes replace the cache, including outstanding requests.
  const cache = useMemo(() => ({
    entries:new Map(), requests:new Map(),
  }),[accessRevision,fromPrintingMenu,reload]);
  useEffect(() => () => {
    for (const request of cache.requests.values()) request.controller.abort();
    cache.requests.clear();
    cache.entries.clear();
  },[cache]);
  const cached = cache.entries.get(view);
  const activeSnapshot = snapshot?.accessRevision === accessRevision && snapshot?.view === view
    && snapshot?.fromPrintingMenu === fromPrintingMenu ? snapshot : null;
  const currentSnapshot = activeSnapshot ?? cached;
  const refreshing = !activeSnapshot && Boolean(cached && Date.now() - cached.loadedAt >= layoutCacheAge);
  const data = currentSnapshot?.data ?? null;
  const rows = data?.rows || empty;
  const tab = tabChoice ?? (linkedTask ? rows.find(row => keyFor(row) === linkedTask)?.status : undefined) ?? 'designer';
  const refresh = () => setReload(value => value + 1);
  useCatalogRevision('/api/printing-layouts?view=catalog-revision', error?.status !== 401, () => {
    if (busy) return false;
    if (snapshot) refresh();
  });
  useEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  },[search,tab,sourceFilter,sourceKind,extension,availability,dateOrder]);
  useEffect(() => {
    let disposed = false;
    let preload;
    function read(target) {
      const pending = cache.requests.get(target);
      if (pending) return pending.promise;
      const controller = new AbortController();
      const {signal} = controller;
      const promise = layoutRequest({view:target,signal}).then(async data => {
        let printingEntry = data.canRegisterApproved === true;
        if (fromPrintingMenu && !printingEntry && data.role === 'designer') {
          const employee = await layoutRequest({view:'employee-session',signal}).catch(() => null);
          printingEntry = employee?.role === 'designer';
        }
        signal.throwIfAborted();
        const loadedAt = Date.now();
        const previous = cache.entries.get(target) ?? (snapshot?.view === target && snapshot.accessRevision === accessRevision &&
          snapshot.fromPrintingMenu === fromPrintingMenu ? snapshot : null);
        const sameRole = previous && previous.data.role === data.role && previous.printingEntry === printingEntry;
        if (sameRole) data = {...data,rows:reconcileRows(previous.data.rows,data.rows)};
        const entry = {view:target,data,printingEntry,accessRevision,fromPrintingMenu,loadedAt,
          photoRevision:sameRole ? previous.photoRevision : loadedAt};
        const other = cache.entries.get(target === 'tasks' ? 'catalog' : 'tasks');
        if (other && (other.data.role !== data.role || other.printingEntry !== printingEntry)) {
          cache.entries.clear();
        }
        cache.entries.set(target,entry);
        return entry;
      }).finally(() => {
        if (cache.requests.get(target)?.controller === controller) cache.requests.delete(target);
      });
      cache.requests.set(target,{controller,promise});
      return promise;
    }
    const load = async (force = true) => {
      if (document.visibilityState === 'hidden') return;
      const today = layoutMoscowDay(Date.now());
      setApprovalDay(today);
      try {
        const saved = cache.entries.get(view);
        const entry = !force && saved && Date.now() - saved.loadedAt < layoutCacheAge ? saved : await read(view);
        if (disposed) return;
        if (view === 'tasks' && linkedTask) {
          const task = entry.data.rows?.find(row => keyFor(row) === linkedTask);
          if (task?.status === 'approved' && layoutMoscowDay(task.approvedAt) !== today)
            setTab(choice => choice ?? 'catalog');
        }
        setSnapshot(entry);
        setError(null);
        const other = view === 'tasks' ? 'catalog' : 'tasks';
        if (!cache.entries.has(other) && (!fromPrintingMenu || entry.printingEntry)) {
          clearTimeout(preload);
          preload = setTimeout(() => {
            if (document.visibilityState === 'visible') void read(other).catch(() => {
              // Selecting the tab retries a failed background read.
            });
          },250);
        }
      } catch (failure) {
        if (disposed || failure.name === 'AbortError') return;
        if (failure.status === 401 || failure.status === 403) {
          for (const request of cache.requests.values()) request.controller.abort();
          cache.entries.clear();
          setSnapshot(null);
        }
        setError(failure);
      }
    };
    void load(false);
    const timer = setInterval(() => {
      const last = cache.entries.get(view)?.loadedAt ?? 0;
      if (!connected() || Date.now() - last >= 90000) void load();
    },layoutCacheAge);
    const onFocus = () => void load(false);
    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(preload);
        for (const request of cache.requests.values()) request.controller.abort();
        cache.requests.clear();
      } else onFocus();
    };
    window.addEventListener('focus',onFocus);
    document.addEventListener('visibilitychange',onVisibility);
    return () => {
      disposed = true;
      clearTimeout(preload);
      clearInterval(timer);
      window.removeEventListener('focus',onFocus);
      document.removeEventListener('visibilitychange',onVisibility);
    };
  },[cache,view,accessRevision,fromPrintingMenu,linkedTask]);

  const taskCounts = useMemo(() => {
    if (!data || view === 'catalog') {
      const prior = snapshot?.accessRevision === accessRevision && snapshot?.fromPrintingMenu === fromPrintingMenu ? snapshot : null;
      const counts = data?.taskCounts ?? prior?.data?.taskCounts;
      return counts && {designer:counts.new + counts.designer,review:counts.review};
    }
    const counts = {designer:0,review:0};
    for (const {status} of rows) {
      if (status === 'designer' || status === 'review') counts[status]++;
    }
    return counts;
  },[data,rows,snapshot,view,accessRevision,fromPrintingMenu]);
  const extensions = useMemo(() => {
    const options = new Map(rows.map(row => [extensionChoice(row),displayExtension(row) || 'Расширение не указано']));
    if (extension && !options.has(extension)) options.set(extension,extension === 'unspecified' ? 'Расширение не указано' : extension.slice(5));
    return [...options].sort((a,b) => a[1].localeCompare(b[1],'ru',{numeric:true}));
  },[rows,extension]);
  const matching = useMemo(() => {
    const query = searchable(search);
    const filtered = rows.filter(row => (tab === 'catalog' || row.status === tab) &&
      (tab !== 'approved' || layoutMoscowDay(row.approvedAt) === approvalDay) &&
      (tab === 'catalog' || !sourceFilter || sourceMatches(row, sourceFilter)) &&
      (tab === 'catalog' || !sourceKind || row.sources?.some(source => source.kind === sourceKind)) &&
      (!extension || extensionChoice(row) === extension) &&
      (tab !== 'catalog' || !availability || (row.disabled === true) === (availability === 'disabled')) &&
      (!query || searchable([row.article,displayExtension(row),row.extension,layoutSourceNames(row)].join(' ')).includes(query)));
    return sortLayoutRegistryRows(filtered,tab,dateOrder);
  },[rows,search,tab,approvalDay,sourceFilter,sourceKind,extension,availability,dateOrder]);
  const visible = matching.slice(0,limit);
  const moreCatalogRows = view === 'catalog' && visible.length < matching.length;
  const autoLoadCatalog = typeof IntersectionObserver === 'function';
  useEffect(() => {
    const sentinel = nextCatalogRows.current;
    if (!moreCatalogRows || !autoLoadCatalog || !sentinel || !results.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setLimit(count => count + PAGE_SIZE);
      }
    }, { root:results.current, rootMargin:'0px 0px 320px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  },[moreCatalogRows,autoLoadCatalog,visible.length]);
  const detail = useRef(null);
  const current = matching.find(row => keyFor(row) === selected) || visible[0];
  const login = error?.status === 401 || Boolean(fromPrintingMenu && data && !currentSnapshot.printingEntry);
  const writesBlocked = busy || refreshing || Boolean(error);
  const creating = standaloneDraft !== null;
  const registering = registrationOptions !== null && data?.canRegisterApproved !== false;
  const detailKey = current && keyFor(current);
  useEffect(() => {
    if (detail.current) detail.current.scrollTop = 0;
  }, [detailKey, tab, registering]);
  const canRegister = data?.canRegisterApproved === true;
  const preference = 'ritm.layouts.view.' + (data?.role || 'observer');
  const [modes,setModes] = useState({});
  const mode = useMemo(() => {
    if (modes[preference]) return modes[preference];
    try { return localStorage.getItem(preference) === 'gallery' ? 'gallery' : 'table'; }
    catch { return 'table'; }
  },[preference,modes]);
  function changeMode(value) {
    setModes(previous => ({...previous,[preference]:value}));
    try { localStorage.setItem(preference,value); } catch { /* Session only. */ }
  }
  const chooseHandoff = tab === 'designer' && data?.role === 'designer';
  const canEditApproved = data?.role === 'reviewer' && data.canEditApproved === true;
  const chooseDisable = view === 'catalog' && canEditApproved && availability !== 'disabled';
  const candidates = chooseHandoff ? visible : chooseDisable ? matching.filter(row => row.status === 'approved' && row.disabled !== true) : empty;
  const batchRows = candidates.filter(row => batchKeys.has(keyFor(row)));

  function resetList() {
    setLimit(PAGE_SIZE);
    setBatchKeys(new Set());
    setBatchOutcome(null);
    setBatchDisableReason(null);
  }

  function refreshEmployee(role) {
    setSnapshot(null);
    if (role === 'designer' && view === 'tasks' && !linkedTask) setTab('designer');
    setRegistrationOptions(null);
    resetList();
    refresh();
  }

  function toggleBatch(key, checked) {
    setBatchKeys(previous => {
      const next = new Set(candidates.map(keyFor).filter(id => previous.has(id)));
      if (!checked) next.delete(key);
      else if (chooseDisable || next.size < LAYOUT_BATCH_SIZE) next.add(key);
      return next;
    });
    if (!checked && batchRows.length === 1) setBatchDisableReason(null);
  }

  function selectAllCandidates(checked) {
    if (!checked) {
      setBatchKeys(new Set());
      setBatchDisableReason(null);
      return;
    }
    const keys = candidates.map(keyFor);
    const selection = chooseDisable ? keys : [...new Set([...batchRows.map(keyFor),...keys])].slice(0,LAYOUT_BATCH_SIZE);
    setBatchKeys(new Set(selection));
  }

  async function runBatch(mode, body) {
    if (writesBlocked || !batchRows.length) return;
    setBusy(true);
    setFeedback(null);
    setBatchOutcome(null);
    try {
      const {answers,failure} = await submitLayoutBatch(body);
      const byPair = new Map(answers.map(row => [pairKey(row),row]));
      const outcome = {mode,done:0,reused:0,failures:[]};
      for (const row of batchRows) {
        const answer = byPair.get(pairKey(row));
        if (answer?.ok === true) outcome[answer.reused ? 'reused' : 'done']++;
        else outcome.failures.push({row,message:answer?.message || failure?.message || 'Результат по макету неизвестен.'});
      }
      if (mode === 'disable') {
        setSnapshot(value => {
          if (value?.view !== view) return value;
          const rows = value.data.rows.map(row => {
            const answer = byPair.get(pairKey(row));
            return answer?.ok === true && answer.task ? {...row,...answer.task} : row;
          });
          return {...value,data:{...value.data,rows}};
        });
        if (!outcome.failures.length) setBatchDisableReason(null);
      }
      setBatchOutcome(outcome);
      setBatchKeys(new Set(outcome.failures.map(({row}) => keyFor(row))));
      if (failure?.status === 401) setError(failure);
      else refresh();
    } catch (failure) {
      setBatchOutcome({error:failure.message});
      if (failure.status === 401) setError(failure);
      else refresh();
    } finally { setBusy(false); }
  }

  function handoffBatch() {
    const rows = batchRows.map(row => {
      const fileExtension = !row.extension && (fileExtensions.get(revisionKey(row))?.trim() || row.catalogExtension);
      return {article:row.article,extension:row.extension || '',expectedRevision:row.revision,
        ...(fileExtension ? {fileExtension} : {})};
    });
    void runBatch('handoff',{action:'handoff-batch',rows});
  }

  function disableBatch(event) {
    event.preventDefault();
    const reason = batchDisableReason?.trim();
    if (!reason) return;
    const rows = batchRows.map(row => ({article:row.article,extension:row.extension || '',
      expectedAvailabilityRevision:row.availabilityRevision ?? 0}));
    void runBatch('disable',{action:'set-availability-batch',disabled:true,reason,rows});
  }

  function openStandalone(articles = '') {
    if (writesBlocked) return;
    setStandaloneResult(null);
    setStandaloneDraft(draft => ({articles,revision:(draft?.revision ?? 0) + 1}));
  }

  function showStandaloneResult(result) {
    setStandaloneResult(result);
    if (!result?.tasks.length) return;
    const {tasks,source} = result;
    setStandaloneDraft(null);
    setTab('designer');
    setSourceKind('');
    setExtension('');
    setSourceFilter(tasks.length > 1 ? source : null);
    setSearch(tasks.length === 1 ? tasks[0].article : '');
    setSelected(keyFor(tasks[0]));
    resetList();
    refresh();
  }

  async function registerApproved(fields) {
    if (refreshing) throw new Error('Дождитесь обновления макетов.');
    if (writesBlocked || !registering || !canRegister) throw new Error('Войдите в Бокс, чтобы добавить готовый макет.');
    setBusy(true);
    try {
      const {task} = await layoutRequest({body:{action:'register-approved',...fields}});
      if (!task?.article) throw new Error('Печать не получила сведения о добавленном макете. Обновите список.');
      const key = keyFor(task);
      setRegistrationOptions(null);
      setTab('catalog');
      setSourceFilter(null);
      setSourceKind('');
      setExtension('');
      setAvailability('');
      setSearch(task.article);
      setSelected(key);
      setFeedback({message:'Готовый макет добавлен.'});
      resetList();
      setSnapshot(value => {
        if (value?.view !== 'catalog') return value;
        const index = value.data.rows.findIndex(row => keyFor(row) === key);
        const rows = [...value.data.rows];
        if (index >= 0) rows[index] = {...rows[index],...task};
        else rows.unshift(task);
        return {...value,data:{...value.data,rows}};
      });
      const url = new URL(window.location.href);
      url.searchParams.set('view','catalog');
      url.searchParams.set('article',task.article);
      url.searchParams.set('task',key);
      url.searchParams.delete('sourceKind');
      url.searchParams.delete('sourceId');
      window.history.replaceState(window.history.state,'',url);
      refresh();
    } catch (failure) {
      if (failure.status === 401) {
        setRegistrationOptions(null);
        setError(failure);
      }
      throw failure;
    } finally { setBusy(false); }
  }

  function clearSource() {
    setSourceFilter(null);
    setSourceKind('');
    setSearch('');
    switchTab(tab);
    const url = new URL(window.location.href);
    for (const key of ['sourceKind', 'sourceId', 'article', 'task', 'view']) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
  }

  async function update(row, action, changes = {}) {
    if (writesBlocked) return;
    setBusy(true);
    setFeedback(null);
    try {
      const {task,reused,deleted,article,extension:removedExtension} = await layoutRequest({body:{action,article:row.article,extension:row.extension || '',
        ...(action !== 'set-availability' ? {expectedRevision:row.revision} : {}),...changes}});
      if (action === 'take' && (!task?.designerStartedAt || keyFor(task) !== keyFor(row)))
        throw new Error('Взятие задания в работу не подтверждено.');
      if (action === 'delete-layout') {
        const key = keyFor(row);
        if (deleted !== true || article !== row.article || removedExtension !== (row.extension || ''))
          throw new Error('Сервер не подтвердил удаление записи. Обновите список.');
        setSelected(current => current === key ? '' : current);
        setBatchKeys(previous => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
        setSnapshot(value => {
          if (value?.view !== view) return value;
          return {...value,data:{...value.data,rows:value.data.rows.filter(entry => keyFor(entry) !== key)}};
        });
        const url = new URL(window.location.href);
        if (url.searchParams.get('task') === key) {
          url.searchParams.delete('task');
          window.history.replaceState(window.history.state,'',url);
        }
      } else if (task && action === 'set-availability') {
        setSnapshot(value => {
          if (value?.view !== view) return value;
          const rows = value.data.rows.map(entry => keyFor(entry) === keyFor(row) ? {...entry,...task} : entry);
          return {...value,data:{...value.data,rows}};
        });
      } else if (task && ['edit-approved','edit-extension','handoff','take','approve','return'].includes(action)) {
        const oldKey = keyFor(row), nextKey = keyFor(task);
        const nextTask = action === 'handoff' && oldKey !== nextKey ? {catalogExtension: '',...task} : task;
        const catalogRecord = action === 'handoff' && task.source === 'import';
        setSelected(nextKey);
        if (catalogRecord) setTab('catalog');
        else if ((action === 'handoff' || action === 'edit-extension') && tab !== task.status) setTab(task.status);
        if (sourceFilter && !sourceMatches(task, sourceFilter)) setSourceFilter(null);
        if (sourceKind && !task.sources?.some(source => source.kind === sourceKind)) setSourceKind('');
        if (extension && extensionChoice(task) !== extension) setExtension('');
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
            if (key === nextKey) return [{...entry,...nextTask}];
            if (key !== oldKey) return [entry];
            return known ? [] : [{...entry,...nextTask}];
          });
          return {...value,data:{...value.data,rows}};
        });
      }
      const notices = {take:`Задание ${row.article} взято в работу.`,handoff:'Макет передан на проверку.',
        return:'Макет возвращён Кириллу.',approve:'Макет подтверждён.',
        'edit-approved':'Кратность сохранена.',
        'edit-extension':row.status === 'review' ? 'Расширение сохранено. Задание возвращено дизайнеру.' : 'Расширение сохранено.',
        'set-availability':changes.disabled ? 'Макет отключён.' : 'Макет снова доступен.',
        'delete-layout':'Запись о макете удалена.'};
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
    resetList();
    setFeedback(null);
    setError(null);
  }

  return <div className="print-main layout-workspace">
    <PrintingHeader title="Макеты">{themeControl}
      {areaControl ? <>
        {areaControl(busy || loggingOut)}
        <button className="link" type="button" disabled={busy || loggingOut || switchingArea} onClick={onLogout}>{loggingOut ? 'Выходим…' : 'Выйти'}</button>
      </> : <>
        {data && !login && <LayoutEmployeeAccess onRefresh={refreshEmployee} currentRole={data.role}/>}
        <a className="outline" href="/">Сменить участок</a>
      </>}
    </PrintingHeader>
    {accessError && <p className="notice error" role="alert">{accessError}</p>}
    {login ? <LayoutSignIn boxSignIn={boxSignIn} onRefresh={refreshEmployee} onChooseReviewer={() => {
      if (view === 'tasks' && !params.has('task')) setTab('review');
    }}/> : <main className="layout-workspace-main" data-role={data?.role}>
      <section className="layout-list" aria-labelledby="layout-title">
        <div className="layout-list-heading">
          <h1 id="layout-title">Макеты{view === 'catalog' && data && <small className="catalog-count" role="status">{matching.length.toLocaleString('ru-RU')}</small>}</h1>
          {(data?.canCreate === true || canRegister) && <div className="layout-heading-actions">
            {data?.canCreate === true && <button className={canRegister ? 'outline' : 'primary'} type="button" aria-expanded={creating}
              aria-controls="layout-create" disabled={creating || registering || writesBlocked} onClick={() => openStandalone()}>Создать задание</button>}
            {canRegister && <button className="primary" type="button" aria-expanded={registering} aria-controls="layout-detail"
              disabled={creating || registering || writesBlocked} onClick={() => setRegistrationOptions(Array.isArray(data.registerApprovedOptions)
                ? data.registerApprovedOptions : empty)}><Icon name="plus"/>Добавить готовый макет</button>}
          </div>}
        </div>
        {creating && !refreshing && data?.canCreate === true && <StandaloneLayoutForm key={standaloneDraft.revision} initialArticles={standaloneDraft.articles}
          onResult={showStandaloneResult} onCancel={() => {
          setStandaloneResult(null);
          setStandaloneDraft(null);
        }}/>}
        {standaloneResult && <StandaloneLayoutResult result={standaloneResult} onEdit={openStandalone}/>}
        {sourceFilter && view !== 'catalog' && <div className="layout-source-filter">
          <span>{sourceFilter.name || 'Задания по ссылке'}</span>
          <button type="button" className="outline" disabled={busy} onClick={clearSource}>Сбросить источник</button>
        </div>}
        <div className="layout-tabs" role="group" aria-label="Список макетов">
          {taskTabs.map(([key,label]) => {
            const count = taskCounts?.[key];
            return <button key={key} type="button" className="outline" aria-pressed={tab === key}
              onClick={() => switchTab(key)} disabled={busy}><Icon name={key}/>{label}
              {Number.isSafeInteger(count) && <span className="tab-count">{count.toLocaleString('ru-RU')}</span>}
            </button>;
          })}
          <button type="button" className="outline layout-catalog-tab" aria-pressed={tab === 'catalog'}
            onClick={() => switchTab('catalog')} disabled={busy}><Icon name="catalog"/>Все макеты</button>
        </div>
        <div className="layout-search-filters">
          <SearchField label="Артикул или поставка" placeholder="Артикул или поставка" maxLength={160} value={search}
            disabled={busy} onChange={event => { setSearch(event.target.value); resetList(); }}/>
          {data && <LayoutFilters showSources={view !== 'catalog'} sourceKind={sourceKind} extensions={extensions} extension={extension} disabled={busy}
            onSourceKind={value => { setSourceKind(value); resetList(); }} onExtension={value => { setExtension(value); resetList(); }}
            availability={availability} onAvailability={value => { setAvailability(value); resetList(); }}
            dateOrder={dateOrder} onDateOrder={setDateOrder}
            onReset={() => { setSourceKind(''); setExtension(''); setAvailability(''); resetList(); }}/>}
          {view === 'catalog' && data && <CatalogViewSwitch mode={mode} onChange={changeMode}/>}
        </div>
        {view === 'catalog' && extension === 'unspecified' && matching.length > 0 &&
          <div className="catalog-export"><button className="outline" type="button" onClick={() => downloadCatalogArticles(matching)}>
            Скачать артикулы
          </button></div>}
        {candidates.length > 0 && (!chooseDisable || batchRows.length > 0) && <div className="layout-batch-bar" aria-label={chooseDisable ? 'Выбранные макеты' : 'Выбранные задания'} role="group">
          {(chooseHandoff || batchDisableReason === null) && <button type="button" className="primary"
            disabled={writesBlocked || !batchRows.length} onClick={chooseDisable ? () => setBatchDisableReason(defaultLayoutDisableReason) : handoffBatch}>
            {chooseDisable ? 'Отключить выбранные' : busy ? 'Подождите…' : 'Передать выбранные на проверку'}
          </button>}
          <small className="quiet" role="status">Выбрано {batchRows.length} из {candidates.length} {chooseDisable ? 'доступных' : 'показанных'}
            {chooseHandoff && candidates.length > LAYOUT_BATCH_SIZE && ` · До ${LAYOUT_BATCH_SIZE} за раз`}</small>
          {batchRows.length > 0 && <button type="button" className="link" disabled={busy} onClick={() => selectAllCandidates(false)}>Снять выбор</button>}
        </div>}
        {chooseDisable && batchRows.length > 0 && batchDisableReason !== null && <form className="layout-batch-disable" onSubmit={disableBatch}>
          <label>Причина отключения выбранных макетов<input autoFocus required maxLength={240} value={batchDisableReason} disabled={busy}
            onChange={event => setBatchDisableReason(event.target.value)}/></label>
          <div className="layout-create-actions">
            <button type="submit" className="primary" disabled={writesBlocked || !batchDisableReason.trim()}>
              {busy ? 'Отключаем…' : `Отключить макеты (${batchRows.length})`}
            </button>
            <button type="button" className="outline" disabled={busy} onClick={() => setBatchDisableReason(null)}>Отмена</button>
          </div>
        </form>}
        {(chooseHandoff || chooseDisable) && <LayoutBatchResult outcome={batchOutcome} onOpen={setSelected}/>}
        <div className="layout-results" ref={results} role="region" aria-label="Список артикулов"
          tabIndex={visible.length ? 0 : undefined}>
          {error && <p className="notice error" role="alert">{error.message} <button type="button" className="link" onClick={refresh}>Повторить</button></p>}
          {!error && !data && <p className="notice" role="status">Загружаем макеты…</p>}
          {!error && refreshing && <p className="quiet layout-refresh-status" role="status">Обновляем макеты…</p>}
          {data && !matching.length && <p className="notice">{search || extension || (view === 'catalog' ? availability : sourceKind)
            ? 'По этому запросу макетов нет.' : tab === 'approved' ? 'Сегодня макеты ещё не подтверждали.' : 'В этом списке пока нет макетов.'}</p>}
          {visible.length > 0 && <LayoutRegistry gallery={mode === 'gallery'} rows={visible} selected={current && keyFor(current)} catalog={view === 'catalog'}
            photoRevision={currentSnapshot.photoRevision} batch={candidates.length > 0 ? {keys:batchKeys,count:batchRows.length,
              eligible:new Set(candidates.map(keyFor)),disabled:writesBlocked,
              onToggle:toggleBatch,onSelectAll:selectAllCandidates} : null}
            onSelect={key => { setSelected(key); setFeedback(null); }}/>}
          {moreCatalogRows && autoLoadCatalog && <div ref={nextCatalogRows} style={{height:1}} aria-hidden="true"/>}
          {matching.length > visible.length && (view !== 'catalog' || !autoLoadCatalog) && <button type="button" className="outline layout-more"
            disabled={busy} onClick={() => setLimit(value => value + PAGE_SIZE)}>Показать ещё</button>}
        </div>
      </section>
      <section ref={detail} className="layout-detail" id="layout-detail" aria-label="Карточка макета">
        {registering ? <RegisterApprovedLayout options={registrationOptions} isValidArticle={validFilePart} busy={writesBlocked}
          onSave={registerApproved} onCancel={() => setRegistrationOptions(null)}/> : <>
        {feedback && <p className={'notice ' + (feedback.error ? 'error' : 'success')}
          role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
        {current && <fieldset className="layout-detail-fields" disabled={writesBlocked}>
          <LayoutDetail catalog={view === 'catalog'} key={keyFor(current)+':'+current.status} row={current} role={data.role} onUpdate={update} photoRevision={currentSnapshot.photoRevision}
            batchActive={chooseHandoff && batchRows.length > 0} fileExtension={fileExtensions.get(revisionKey(current)) || ''}
            onFileExtension={value => setFileExtensions(previous => new Map(previous).set(revisionKey(current),value))}
            canEditApproved={canEditApproved}
            canDeleteLayout={data.canReview === true && data.canDeleteLayout === true}/>
        </fieldset>}
        </>}
      </section>
    </main>}
  </div>;
}
