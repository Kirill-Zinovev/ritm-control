import React, { useEffect, useId, useRef, useState } from 'react';
import { PrintExtension, ProductPhoto, showAmount } from './BatchWork.jsx';
import { Meter } from './InlineWork.jsx';
import { JobSourceTabs, SearchField } from './PrintingChrome.jsx';
import { CopyShipmentTitle, selectionWithinRow, useShipmentTitleCopy } from './ShipmentTitleCopy.jsx';
import { sortJobRowsByArticle } from './job-filters.mjs';
import { layoutBlockReason, layoutLabel, layoutOwner } from './layout-status.mjs';
import { printDeadlineDisplay } from './print-deadline.mjs';
import { printingListStatus } from './shipment-progress.mjs';
import { boxPrintUsesIntake, boxStockScope, boxWorkComplete, boxWorkRemaining, isUrgentStockList, localTotal, matchesRoll, normalize, printMachineLabel, prioritizeUrgentStockRows, rollSizeLabel, rollTitle, takeRemaining, workRemaining } from './printing-workflow.mjs';

const stockDate = new Intl.DateTimeFormat('ru-RU', {
  day:'2-digit', month:'2-digit', year:'numeric', timeZone:'Europe/Moscow',
});
const stockDestinations = {warehouse:'Запасы на склад', urgent:'Срочное на 2 этаж'};

function UrgentStockBadge({urgent}) {
  return urgent ? <small className="job-state urgent-stock"><span aria-hidden="true">🔥</span> Срочно</small> : null;
}

export function supplyLabel(supply) {
  if (supply?.kind !== 'stock') return supply?.name;
  const name = stockDestinations[supply.stockDestination] ?? supply.name;
  const createdAt = typeof supply.createdAt === 'string' ? Date.parse(supply.createdAt) : NaN;
  return Number.isFinite(createdAt) ? `${name} · ${stockDate.format(createdAt)}` : name;
}

export function ShipmentDeadline({supply, now, detailed = false}) {
  const deadline = printDeadlineDisplay(supply, now);
  if (!deadline) return null;
  return <span className={detailed ? 'print-deadline queue-deadline' : 'print-deadline shipment-deadline'} data-tone={deadline.tone}>
    <span className="print-deadline-clock" aria-hidden="true">◷</span>
    {detailed ? <span className="queue-deadline-text">
      <small>Отпечатать до{deadline.tone === 'overdue' && ' · Просрочено'}</small>
      <strong><time dateTime={deadline.dateTime}>{deadline.fullLabel}</time></strong>
    </span> : <>
      <span className="sr-only">Срок печати. </span>
      <time dateTime={deadline.dateTime}>{deadline.shortLabel}</time>
    </>}
  </span>;
}

const quickFilters = new Set(['size','machine','layout','extension']);
const sizeSearchKey = value => normalize(value).replace(/\s+/gu,'').replace(/[xх]/gu,'×');

function availableChoices(options = [], selected = []) {
  return [...new Set([...options,...selected])];
}

function FilterChoices({label, options, selected = [], onToggle, disabled}) {
  const chosen = new Set(selected);
  return <fieldset disabled={disabled}>
    <legend>{label}</legend>
    {options.map(option => <label key={option}>
      <input type="checkbox" checked={chosen.has(option)} onChange={() => onToggle(option)}/>
      <span>{option}</span>
    </label>)}
  </fieldset>;
}

export function JobFilters({groups, options, filters, onToggle, onReset, disabled, title = 'Фильтры', resetLabel = 'Сбросить фильтры'}) {
  const menu = useRef(null);
  useEffect(() => {
    function closeOutside(event) {
      const current = menu.current;
      if (current?.open && !current.contains(event.target)) current.open = false;
    }
    document.addEventListener('pointerdown',closeOutside,true);
    document.addEventListener('focusin',closeOutside);
    return () => {
      document.removeEventListener('pointerdown',closeOutside,true);
      document.removeEventListener('focusin',closeOutside);
    };
  },[]);
  const count = groups.reduce((total, [key]) => total + (filters[key]?.length || 0), 0);
  return <details className="filter-menu" name="box-queue-filters" ref={menu} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return;
    event.preventDefault();
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
  }}>
    <summary className="outline" data-active={count > 0}>{title}{count ? ' · '+count : ''}</summary>
    <div className="filter-options">
      {groups.map(([key,label]) => <FilterChoices key={key} label={label}
        options={availableChoices(options[key],filters[key])} selected={filters[key]}
        disabled={disabled} onToggle={option => onToggle(key,option)}/>)}
      {count > 0 && <button className="link" type="button" disabled={disabled}
        onClick={() => onReset()}>{resetLabel}</button>}
    </div>
  </details>;
}

export function RollJobFilters({groups, options, filters, onToggle, onReset, disabled, catalog}) {
  const [opened,setOpened] = useState('');
  const [query,setQuery] = useState('');
  const menu = useRef(null);
  const trigger = useRef(null);
  const panelId = useId();
  const controls = groups.filter(([key]) => quickFilters.has(key)).map(group => [group[0],group[1],[group]]);
  controls.push(['more','Ещё',groups.filter(([key]) => !quickFilters.has(key))]);
  const active = Object.values(filters).some(values => values.length);

  useEffect(() => {
    if (!opened) return;
    function closeOutside(event) {
      if (!menu.current?.contains(event.target)) setOpened('');
    }
    document.addEventListener('pointerdown',closeOutside,true);
    document.addEventListener('focusin',closeOutside);
    return () => {
      document.removeEventListener('pointerdown',closeOutside,true);
      document.removeEventListener('focusin',closeOutside);
    };
  },[opened]);

  return <div className="queue-filters roll-filter-bar" role="group" aria-label="Фильтры рулонной печати" ref={menu}
    onKeyDown={event => {
      if (!opened || event.key !== 'Escape') return;
      event.preventDefault();
      setOpened('');
      trigger.current?.focus();
    }}>
    {controls.map(([key,label,fields]) => {
      const count = fields.reduce((sum,[field]) => sum+(filters[field]?.length || 0),0);
      return <React.Fragment key={key}>
        <button className="outline roll-filter-button" type="button" disabled={disabled}
          data-active={count > 0} aria-expanded={opened === key} aria-controls={opened === key ? panelId : undefined}
          aria-label={count ? label+', выбрано '+count : label}
          onClick={event => {
            trigger.current = event.currentTarget;
            setQuery('');
            setOpened(previous => previous === key ? '' : key);
          }}>
          {label}{count > 0 && <span className="filter-count" aria-hidden="true">{count}</span>}
        </button>
        {opened === key && <div className="filter-options roll-filter-panel" id={panelId}>
          {key === 'size' && options.size.length > 8 && <SearchField label="Найти размер" className="size-search"
            value={query} onChange={event => setQuery(event.target.value)}/>}
          {fields.map(([field,title]) => {
            const choices = availableChoices(options[field],filters[field]);
            if (!choices.length) {
              return <p className="quiet" key={field} role="status">{field === 'size' && catalog?.refreshing
                ? (catalog.retryAfterMs ? 'Повтор загрузки размеров…' : 'Размеры загружаются…')
                : 'Значения для этой поставки пока недоступны.'}</p>;
            }
            const needle = sizeSearchKey(query);
            const visible = field === 'size' && needle ? choices.filter(option => sizeSearchKey(option).includes(needle)) : choices;
            return visible.length ? <FilterChoices key={field} label={title} options={visible}
              selected={filters[field]} disabled={disabled} onToggle={option => onToggle(field,option)}/>
              : <p className="quiet" key={field} role="status">Размеры не найдены.</p>;
          })}
          {key !== 'more' && count > 0 && <button className="link" type="button"
            disabled={disabled} onClick={() => onReset(key)}>Снять выбор</button>}
        </div>}
      </React.Fragment>;
    })}
    {active && <button className="link reset-roll-filters" type="button"
      disabled={disabled} onClick={() => onReset()}>Сбросить фильтры</button>}
  </div>;
}

export function ShipmentPicker({supplies, current, loading, stale, busy, onPick, isRoll, stock, stockTakeCount, onChangeSource, sourceDisabled, onOpenSheets, deadlineNow}) {
  const currentTab = printingListStatus(current) === 'completed' ? 'completed' : 'open';
  const [status, setStatus] = useState(currentTab);
  const [query, setQuery] = useState('');
  const copy = useShipmentTitleCopy();
  useEffect(() => { setStatus(currentTab); }, [current?.id,currentTab]);
  const words = normalize(query).split(/\s+/).filter(Boolean);
  const matches = supply => {
    const label = normalize(supplyLabel(supply));
    const savedName = normalize(supply.name);
    return words.every(word => label.includes(word) || savedName.includes(word));
  };
  const open = supplies.filter(item => printingListStatus(item) === 'open');
  const completed = supplies.filter(item => printingListStatus(item) === 'completed');
  const visible = (status === 'open' ? open : completed).filter(matches);
  const unconfirmed = !isRoll && status === 'open' ? supplies.filter(item => item.status === 'unknown' && matches(item)) : [];

  function item(supply) {
    const selected = supply.id === current?.id;
    const label = supplyLabel(supply);
    const progress = supply.progress;
    const complete = progress?.total > 0 && progress.printed === progress.total && (isRoll || progress.cut === progress.total);
    const incompleteData = progress?.total > 0 && (progress.printKnown < progress.total ||
      (!isRoll && (progress.cutKnown < progress.total || progress.cutAvailabilityUnknown > 0)));
    return <li key={supply.id} className="shipment-copyable">
      <button className="shipment-row" type="button" aria-current={selected ? 'true' : undefined} disabled={busy}
        onClick={event => {
          if (!selectionWithinRow(event)) onPick(supply);
        }}>
        <span className="shipment-name">{label} <UrgentStockBadge urgent={isUrgentStockList(supply)}/></span>
        <span className="shipment-caret" aria-hidden="true"/>
        {!stock && <ShipmentDeadline supply={supply} now={deadlineNow}/>}
        <span className="shipment-count">{showAmount(supply.count)} поз.</span>
        <ShipmentMeter label="Печать" total={supply.count} done={progress?.printed} known={progress?.printKnown}/>
        {!isRoll && <ShipmentMeter label="Порезка" total={supply.count} done={progress?.cut} known={progress?.cutKnown}/>}
        <span className="shipment-remaining">
          {supply.stockClosed ? <strong className="shipment-done">Список закрыт</strong>
            : complete ? <strong className="shipment-done">{isRoll ? 'Всё напечатано' : 'Всё готово'}</strong> : <>
            {!isRoll && progress?.canCut > 0 && <strong>Можно порезать {showAmount(progress.canCut)} поз.</strong>}
            {stock && !isRoll && progress?.toTake > 0
              ? <strong>В работу {showAmount(progress.toTake)} поз.</strong>
              : progress?.toPrint > 0 && <span>К печати {showAmount(progress.toPrint)} поз.</span>}
            {(!progress || incompleteData) && <small>Данные неполные</small>}
            {progress && !progress.total && <small>{stock ? 'Ожидает заданий' : 'Нет позиций'}</small>}
          </>}
        </span>
      </button>
      <CopyShipmentTitle id={supply.id} label={label} stock={stock} copy={copy}/>
    </li>;
  }

  return <section aria-labelledby="shipment-title">
    <div className="shipment-toolbar">
      <JobSourceTabs stock={stock} stockTakeCount={stockTakeCount} onChange={onChangeSource} disabled={sourceDisabled}
        onOpenSheets={onOpenSheets}/>
      <h2 id="shipment-title">{stock ? 'Списки запасов' : 'Поставки'}</h2>
      <SearchField label={stock ? 'Найти список запасов' : 'Найти поставку'} className="shipment-search" value={query}
        onChange={event => setQuery(event.target.value)}/>
      <div className="segments shipment-tabs" aria-label={stock ? 'Статус запасов' : 'Статус поставки'}>
        <button type="button" aria-pressed={status === 'open'} onClick={() => setStatus('open')}>Открытые <strong>{open.length}</strong></button>
        <button type="button" aria-pressed={status === 'completed'} onClick={() => setStatus('completed')}>Завершённые <strong>{completed.length}</strong></button>
      </div>
      {(loading || stale) && <small className="shipment-loading" role="status">
        {loading ? 'Обновляем прогресс…' : 'Показан предыдущий снимок РИТМ'}
      </small>}
    </div>
    {(visible.length > 0 || unconfirmed.length > 0) ? <>
      <ul className="shipment-list">{visible.map(item)}</ul>
      {unconfirmed.length > 0 && <section aria-label={stock ? 'Запасы без подтверждённого статуса' : 'Поставки без подтверждённого статуса'}>
        <h2 className="shipment-unknown">Статус не подтверждён</h2>
        <ul className="shipment-list">{unconfirmed.map(item)}</ul>
      </section>}
    </> : <p className="notice" role="status">{stock
      ? (words.length ? 'Списки запасов не найдены.' : 'В этом списке пока нет запасов.')
      : (words.length ? 'Поставки не найдены.' : 'В этом списке пока нет поставок.')}</p>}
  </section>;
}

function ShipmentMeter({label,total,done,known}) {
  return <span className="shipment-meter" data-operation={label === 'Печать' ? 'print' : 'cut'}>
    <span className="shipment-meter-label">{label}</span>
    {known > 0 ? <>
      <span className="shipment-ratio">
        {known < total && <span title="Часть данных не подтверждена">≥ </span>}{showAmount(done)} / {showAmount(total)}
      </span>
      <progress aria-label={label} value={done} max={total}/>
    </> : <span className="shipment-ratio" aria-label={label+': нет данных'}>—</span>}
  </span>;
}

function RemainingQuantity({label, amount}) {
  return <small className="remaining-quantity" data-actionable={amount > 0}>
    <span>{label}</span>
    <strong title={amount == null ? 'Остаток не подтверждён' : undefined}>
      {showAmount(amount)}{amount != null && ' шт.'}
    </strong>
  </small>;
}

export function OtherShipmentMatches({result, busy, onOpen, isRoll, stock, sortByArticle}) {
  const hits = result?.hits || [];
  const ordered = sortByArticle ? sortJobRowsByArticle(hits) : hits;
  return <section className="article-search-results" aria-labelledby="other-supplies-title">
    <h2 className="search-section-title" id="other-supplies-title">{stock ? 'В других списках запасов' : 'В других поставках'}</h2>
    {!result ? <p className="quiet" role="status">Ищем артикулы…</p> : result.error ?
      <p className="error" role="alert">{result.error}</p> : !result.total ?
      <p className="quiet" role="status">Совпадений нет.</p> : <>
        <ul className="article-matches">
          {prioritizeUrgentStockRows(ordered).map(hit => {
            const boxScope = stock && !isRoll && boxStockScope({kind:hit.kind,id:hit.supplyId});
            const needsIntake = !isRoll && boxPrintUsesIntake(hit,boxScope) && !hit.stockArchived && hit.taken === 0 && hit.printed === 0;
            const remaining = isRoll ? workRemaining('print',hit.plan,hit.printed) : boxWorkRemaining(hit,[],'print',boxScope);
            const needsMoreIntake = !isRoll && boxPrintUsesIntake(hit,boxScope) && !(remaining > 0) && takeRemaining(hit,[]) > 0;
            return <li key={JSON.stringify([hit.supplyId,hit.rowId])}>
              <button className="article-match" type="button" disabled={busy} onClick={() => onOpen(hit)}>
                <span className="match-product">
                  <span className="product-heading"><strong>{hit.article}</strong><UrgentStockBadge urgent={hit.urgent}/><PrintExtension value={hit.extension}/>
                    <MissingCatalogBadge row={hit}/></span>
                  <small>{supplyLabel({...hit,name:hit.supplyName})}</small>
                </span>
                <span>
                  <small className="quiet" aria-hidden="true">Печать</small>
                  <Meter label="Печать" value={hit.printed} plan={hit.plan}/>
                  {needsIntake ? <small className="quiet">Ещё не взято в работу</small> :
                    needsMoreIntake ? <RemainingQuantity label="Взять ещё в работу" amount={takeRemaining(hit,[])}/> :
                      <RemainingQuantity label="К печати" amount={remaining}/>}
                </span>
                {!isRoll && <span>
                  <small className="quiet" aria-hidden="true">Порезка</small>
                  <Meter cut label="Порезка" value={hit.cut} plan={hit.plan}/>
                  <RemainingQuantity label="Можно порезать" amount={hit.cutAvailable}/>
                </span>}
              </button>
            </li>;
          })}
        </ul>
        {result.hits.length < result.total && <p className="quiet">Показано {result.hits.length} из {result.total}. Уточните поиск.</p>}
      </>}
  </section>;
}

function JobLayoutStatus({row}) {
  const owner = layoutOwner(row);
  return <span className="job-layout-mark">
    <span className={'layout-state '+((row.layoutTask || row.layoutVariant)?.status || 'designer')}>{layoutLabel(row)}</span>
    {owner && <small className="quiet">{owner}</small>}
  </span>;
}

function MissingCatalogBadge({row}) {
  return row.catalogMissing === true ? <small className="job-state catalog-missing">Нет карточки</small> : null;
}

export function JobQueue({rows, showChecks, selectionDisabled, chosen, eligible, activeId, onOpen, onChoose, recordsForRow, rollQuery, rollStages, rollChoices, boxChoices, showTake, isBox, boxScope, waitsForBoxLayout, showRemaining, emptyMessage = 'По выбранным условиям нет артикулов.'}) {
  const columns = 3 + Number(showChecks) + Number(isBox);
  return <table className="job-table" data-selectable={showChecks}>
    <colgroup>{showChecks && <col className="job-check"/>}<col/><col className="job-machine"/>
      <col className="job-meter"/>{isBox && <col className="job-meter"/>}</colgroup>
    <thead><tr>{showChecks && <th scope="col"><span className="sr-only">Выбор</span></th>}
      <th scope="col">Изделие</th><th scope="col" className="machine-cell">Станок</th>
      <th scope="col" className="meter-cell">Печать</th>{isBox && <th scope="col" className="meter-cell">Порезка</th>}
    </tr></thead>
    <tbody>
      {rows.map(row => {
        const active = activeId === row.id;
        const size = !isBox && rollSizeLabel(row.size);
        const records = recordsForRow(row.id);
        const fact = (value,operation) => value == null ? null : value +
          records.reduce((sum,entry) => entry.operation === operation ? sum + entry.pieces : sum,0);
        const printed = fact(row.printed,'print');
        const cut = isBox ? fact(row.cut,'cut') : null;
        const taken = isBox ? fact(row.taken,'take') : null;
        const showTakeRemaining = isBox && showTake;
        const remaining = showTakeRemaining ? takeRemaining(row,records) : isBox
          ? boxWorkRemaining(row,records,'print',boxScope) : workRemaining('print',row.plan,printed);
        const rollStage = rollStages?.get(row.id);
        const ready = isBox ? boxWorkComplete(row,records) : rollStage === 'completed';
        const fullyTaken = row.machine && Number.isSafeInteger(row.plan) && row.plan > 0 && taken >= row.plan - 1e-8;
        const found = rollQuery.trim() ? row.rolls?.filter(roll => matchesRoll(roll,rollQuery)) : null;
        const needsRoll = rollStage === 'to-print' && rollChoices?.get(row.id)?.needsAssignment;
        const layoutIssue = waitsForBoxLayout || rollStage === 'to-print' ? layoutBlockReason(row) : '';
        const blockReason = layoutIssue || (isBox ? boxChoices?.get(row.id)?.error :
          ready ? 'Печать завершена.' :
          !Array.isArray(row.rolls) ? 'Список рулонов недоступен.' :
          !eligible.has(row.id) ? 'Откройте артикул, чтобы проверить остаток по рулонам.' : undefined);
        return <tr key={row.id} className={active ? 'selected' : undefined}>
          {showChecks && <td className="check-cell" title={blockReason || undefined}><input type="checkbox" aria-label={'Выбрать '+row.article}
            aria-describedby={layoutIssue ? 'layout-status-'+row.id : undefined}
            checked={chosen.has(row.id) && eligible.has(row.id)} disabled={selectionDisabled || !eligible.has(row.id)} onChange={() => onChoose(row.id)}/></td>}
          <td className="product-cell"><button className="product" type="button" aria-current={active ? 'true' : undefined}
            aria-controls="article-details" aria-expanded={active} onClick={() => onOpen(row.id)}>
            <ProductPhoto key={row.photo} url={row.photo}/>
            <span className="product-copy">
              <span className="product-heading">
                <strong>{row.article}</strong><UrgentStockBadge urgent={row.urgent}/><PrintExtension value={row.extension}/>
                 <MissingCatalogBadge row={row}/>
                {ready ? <small className="job-state done">{isBox ? 'Готово' : 'Напечатано'}</small> :
                  rollStage === 'printing' ? <small className="job-state">На печати</small> :
                  needsRoll ? <small className="job-state roll-needs-assignment">Нужно назначить рулон</small> : taken > 0 &&
                  <small className="job-state">В работе · {showAmount(taken)} / {showAmount(row.plan)}</small>}
              </span>
              {row.name && <small className="product-name" title={row.name}>{row.name}</small>}
               {(row.layoutTask || row.layoutVariant || row.layoutCheckPending) &&
                 <span id={'layout-status-'+row.id}><JobLayoutStatus row={row}/></span>}
              {size && <small className="job-size mobile-job-size">Размер {size}</small>}
              {showTake && blockReason && !layoutIssue && !fullyTaken && <small className="quiet">{blockReason}</small>}
              {found?.length > 0 && <small className="roll-match">Рулоны: {found.map(rollTitle).join(', ')}</small>}
            </span>
          </button></td>
          <td className="machine-cell">
            {printMachineLabel(row.machine) || '—'}
            {size && <small className="job-size">Размер {size}</small>}
          </td>
          <td className="meter-cell">
            <Meter label="Печать" value={printed} plan={row.plan}/>
            {showRemaining && <RemainingQuantity label={showTakeRemaining ? 'Взять в работу' : 'К печати'} amount={remaining}/>}
          </td>
          {isBox && <td className="meter-cell">
            <Meter cut label="Порезка" value={cut} plan={row.plan}/>
            {showRemaining && <RemainingQuantity label="Можно порезать" amount={workRemaining('cut',row.plan,printed,cut)}/>}
          </td>}
        </tr>;
      })}
      {!rows.length && <tr><td colSpan={columns} className="notice">{emptyMessage}</td></tr>}
    </tbody>
  </table>;
}

export function ArticleSummary({row, records, isRoll}) {
  const specs = [printMachineLabel(row.machine),row.material].filter(Boolean);
  const size = isRoll && rollSizeLabel(row.size);
  return <>
    <div className="article-summary">
      <ProductPhoto key={row.photo} url={row.photo} loading="eager"/>
      <div className="article-copy">
        <div className="product-heading"><h2>{row.article}</h2><UrgentStockBadge urgent={row.urgent}/><PrintExtension value={row.extension}/><MissingCatalogBadge row={row}/></div>
        {row.name && <p className="article-name">{row.name}</p>}
        <div className="article-specs">
          {specs.length > 0 && <strong>{specs.join(' · ')}</strong>}
          {size && <span>Размер <strong>{size}</strong></span>}
          {row.layoutTask || row.layoutVariant || row.layoutCheckPending ? <JobLayoutStatus row={row}/> :
            row.layoutUrl ? <a className="layout available" href={row.layoutUrl} target="_blank" rel="noreferrer">Открыть макет</a> :
              <span className={'layout '+row.layout}>{layoutLabel(row)}</span>}
          <span>План <strong>{showAmount(row.plan)} шт.</strong></span>
        </div>
      </div>
    </div>
    {!isRoll && <div className="box-facts">
      <div><span>В работе</span><Meter label="В работе" value={row.taken == null ? null : row.taken + localTotal(records,'take')} plan={row.plan}/></div>
      <div><span>Печать</span><Meter label="Печать" value={row.printed == null ? null : row.printed + localTotal(records,'print')} plan={row.plan}/></div>
      <div><span>Порезка</span><Meter cut label="Порезка" value={row.cut == null ? null : row.cut + localTotal(records,'cut')} plan={row.plan}/></div>
    </div>}
  </>;
}
