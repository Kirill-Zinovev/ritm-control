import React, { useEffect, useRef, useState } from 'react';
import { showAmount } from './BatchWork.jsx';
import { operationNames } from './printing-workflow.mjs';

const emptyFilters = {article:'',employee:'',from:'',to:''};
const emptyPage = {work:[],next:null,error:'',loading:true};
const rollOperations = {
  'roll-edit':'Изменение рулона',
  'roll-delete':'Удаление рулона',
  'roll-remove-article':'Артикул убран из рулона',
};

async function loadJournal(department, {filters,before}, signal) {
  const params = new URLSearchParams({department,journal:'page'});
  for (const [field,value] of Object.entries(filters)) if (value) params.set(field,value);
  if (before) params.set('before',before);
  const response = await fetch('/api/printing-workspace?' + params,{signal});
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || 'Журнал недоступен.'),{status:response.status});
  return data;
}

export function PrintingJournal({department,onSessionExpired,active = true,prefetch = false,refreshVersion = 0}) {
  const [request,setRequest] = useState({filters:emptyFilters,before:null});
  const [page,setPage] = useState(emptyPage);
  const confirmed = useRef(null);
  const filtered = Object.values(request.filters).some(Boolean);
  useEffect(() => {
    if (!active && (!prefetch || confirmed.current)) return;
    if (confirmed.current?.request === request && confirmed.current.refreshVersion === refreshVersion &&
        Date.now() - confirmed.current.at < 30000) return;
    if (request.before && confirmed.current?.refreshVersion !== refreshVersion) {
      setRequest(current=>({...current,before:null}));
      return;
    }
    const controller = new AbortController();
    loadJournal(department,request,controller.signal).then(result => {
      if (controller.signal.aborted) return;
      confirmed.current = {request,refreshVersion,at:Date.now()};
      setPage(current => ({
        work:request.before ? [...new Map([...current.work,...result.work].map(entry=>[entry.id,entry])).values()] : result.work,
        next:result.next,error:'',loading:false,
      }));
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error.status === 401) onSessionExpired();
      else setPage(current => ({...current,error:error.message,loading:false}));
    });
    return () => controller.abort();
  },[department,onSessionExpired,request,active,prefetch,refreshVersion]);

  function apply(filters) {
    setPage(emptyPage);
    setRequest({filters,before:null});
  }

  function loadMore() {
    setPage(current => ({...current,error:'',loading:true}));
    setRequest(current => ({...current,before:page.next}));
  }

  return <section className="journal">
    <h1>Журнал печати</h1>
    <form className="journal-filters" aria-label="Поиск по журналу печати" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      apply(Object.fromEntries(Object.keys(emptyFilters).map(field => [field,String(data.get(field) || '').trim()])));
    }} onReset={() => apply(emptyFilters)}>
      <label>Артикул<input name="article" type="search" maxLength={160} /></label>
      <label>Сотрудник<input name="employee" type="search" maxLength={160} /></label>
      <label>С даты<input name="from" type="date" /></label>
      <label>По дату<input name="to" type="date" /></label>
      <button type="submit" className="primary">Найти</button>
      <button type="reset" className="outline">Сбросить</button>
    </form>
    {page.error && <p className="notice error" role="alert">{page.error}</p>}
    <div role="status" className="journal-status">
      {page.loading ? 'Загружаем записи…'
        : page.work.length > 0 ? 'Показано записей: ' + page.work.length
          : !page.error ? (filtered ? 'По заданным фильтрам ничего не найдено.' : 'Записей пока нет.') : ''}
    </div>
    {page.work.length > 0 && <div className="journal-table">
      <table>
        <thead><tr><th>Дата</th><th>Поставка</th><th>Артикул</th><th>Рулон</th><th>Сотрудник</th><th>Операция</th><th>Количество</th><th>Площадь, м²</th></tr></thead>
        <tbody>{page.work.map(entry => <tr key={entry.id}>
          <td>{new Date(entry.at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})}</td><td>{entry.supplyName || '—'}</td><td>{entry.article}</td>
          <td>{entry.beforeName && entry.afterName && entry.beforeName !== entry.afterName
            ? entry.beforeName+' → '+entry.afterName : entry.rollName || '—'}</td>
          <td>{entry.employee || '—'}</td>
          <td>{rollOperations[entry.operation] || (entry.correction
            ? (entry.operation === 'print' ? 'Исправление печати' : 'Исправление порезки') : operationNames[entry.operation] || entry.operation)}</td>
          <td>{entry.correction ? showAmount(entry.before)+' → '+showAmount(entry.after) : showAmount(entry.quantity)}
            {' '}{entry.unit === 'sheets' ? 'л.' : 'шт.'}</td>
          <td>{entry.area == null ? '—' : entry.area.toLocaleString('ru-RU',{maximumFractionDigits:6})}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {page.next && <button className="outline journal-more" type="button" disabled={page.loading} onClick={loadMore}>Показать ещё</button>}
  </section>;
}
