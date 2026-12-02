import React, { useEffect, useRef, useState } from 'react';
import { showAmount } from './BatchWork.jsx';
import './fbs-fbo-sheets.css';

const endpoint = '/api/printing-fbs-fbo';
const maxSheets = 1_000_000;
const requestTimeout = 12_000;
const workDate = new Intl.DateTimeFormat('sv-SE', {
  year:'numeric', month:'2-digit', day:'2-digit', timeZone:'Europe/Moscow',
});
const materials = [
  {label:'Акрил', fields:['acrylicFbs','acrylicFbo']},
  {label:'ПЭТ', fields:['petFbs','petFbo']},
];
const modes = ['FBS','FBO'];
const quantityFields = materials.flatMap(material => material.fields);
const retryText = {
  POST:'Сохранение не подтверждено. Повторите запись с теми же значениями.',
  DELETE:'Удаление не подтверждено. Повторите удаление той же записи.',
};

function parseQuantity(text) {
  if (!/^\d*$/.test(text)) return null;
  const value = Number(text);
  return value <= maxSheets ? value : null;
}

async function requestSheets(path, {signal,...options}) {
  const timeout = AbortSignal.timeout(requestTimeout);
  const requestSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
  try {
    const response = await fetch(endpoint+path,{...options,signal:requestSignal});
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw Object.assign(new Error(data?.message || 'Учёт листов временно недоступен.'),{status:response.status});
    }
    return data;
  } catch (error) {
    if (timeout.aborted || error instanceof TypeError) {
      throw new Error(retryText[options.method] || 'Не удалось прочитать записи за день. Повторите попытку.');
    }
    throw error;
  }
}

function DailySheetEntries({entries, employee}) {
  return <section className="fbs-sheet-journal" aria-labelledby="fbs-entries-title">
    <h2 id="fbs-entries-title">Записи за день</h2>
    {entries.length ? <div className="fbs-sheet-table-frame">
      <table className="fbs-sheet-table fbs-sheet-entries" aria-labelledby="fbs-entries-title">
        <thead><tr><th scope="col">Сотрудник</th><th scope="col">FBS, листы</th><th scope="col">FBO, листы</th></tr></thead>
        <tbody>{entries.map(entry => <tr key={entry.employeeId} data-selected={entry.employeeId === employee}>
          <th scope="row">{entry.employee}</th>
          <td>{showAmount(entry.acrylicFbs + entry.petFbs)}</td>
          <td>{showAmount(entry.acrylicFbo + entry.petFbo)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="quiet" role="status">За этот день записей пока нет.</p>}
  </section>;
}

export function FbsFboSheets({onSessionExpired, saving, onSavingChange}) {
  const today = workDate.format(new Date());
  const [date,setDate] = useState(today);
  const [employeeId,setEmployeeId] = useState('');
  const [daily,setDaily] = useState(null);
  const [reload,setReload] = useState(0);
  const [loadError,setLoadError] = useState('');
  const [feedback,setFeedback] = useState(null);
  const [draft,setDraft] = useState(null);
  const [deleteError,setDeleteError] = useState('');
  const [deleting,setDeleting] = useState(false);
  const writing = useRef(false);
  const heading = useRef(null);
  const deleteDialog = useRef(null);
  const cancelDeleteButton = useRef(null);

  useEffect(() => { heading.current?.focus(); },[]);

  useEffect(() => {
    if (!date) return;
    const controller = new AbortController();
    requestSheets('?'+new URLSearchParams({date}),{signal:controller.signal,cache:'no-store'}).then(data => {
      if (controller.signal.aborted) return;
      const deletedEntries = data.deletedEntries ?? [];
      if (data.date !== date || !Array.isArray(data.employees) || !Array.isArray(data.entries) || !Array.isArray(deletedEntries)) {
        throw new Error('Сервер не подтвердил данные за выбранный день.');
      }
      setDaily({...data,deletedEntries});
      setDraft(null);
      setFeedback(null);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error.status === 401) onSessionExpired();
      else setLoadError(error.message);
    });
    return () => controller.abort();
  },[date,onSessionExpired,reload]);

  const employee = daily?.employees.find(person => person.id === employeeId);
  const saved = daily?.entries.find(entry => entry.employeeId === employee?.id);
  const deletedRevision = daily?.deletedEntries.find(entry => entry.employeeId === employee?.id)?.revision;
  const fields = draft || Object.fromEntries(quantityFields.map(key => [key, saved ? String(saved[key]) : '']));
  const quantities = Object.fromEntries(quantityFields.map(key => [key,parseQuantity(fields[key])]));
  const valid = Object.values(quantities).every(value => value !== null);
  const total = valid ? Object.values(quantities).reduce((sum,value) => sum + value,0) : null;
  const changed = draft && quantityFields.some(key => quantities[key] !== (saved?.[key] ?? 0));
  const conflict = feedback?.kind === 'conflict';
  const canEdit = !!employee && !saving;
  const canSave = canEdit && !conflict && valid && changed && (total > 0 || !!saved);

  function chooseDate(nextDate) {
    if (date === nextDate) return;
    setDate(nextDate);
    setDaily(null);
    setLoadError('');
    setFeedback(null);
    setDraft(null);
  }

  function chooseEmployee(id) {
    setEmployeeId(id);
    setFeedback(null);
    setDraft(null);
  }

  function reloadDay() {
    setLoadError('');
    setDaily(null);
    setReload(value => value + 1);
  }

  async function save(event) {
    event.preventDefault();
    if (writing.current || !canSave) return;
    writing.current = true;
    onSavingChange(true);
    setFeedback(null);
    try {
      const {entry} = await requestSheets('',{
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({date,employeeId,...quantities,expectedRevision:saved?.revision ?? deletedRevision ?? 0}),
      });
      if (entry?.date !== date || entry.employeeId !== employeeId) {
        throw new Error('Запись не подтверждена. Повторите сохранение тех же чисел.');
      }
      setDaily(current => {
        const entries = current.entries.some(item => item.employeeId === entry.employeeId)
          ? current.entries.map(item => item.employeeId === entry.employeeId ? entry : item)
          : [...current.entries,entry];
        return {...current,entries,deletedEntries:current.deletedEntries.filter(item => item.employeeId !== entry.employeeId)};
      });
      setDraft(null);
      setFeedback({kind:'success',text:'Запись сохранена.'});
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else if (error.status === 409) {
        setFeedback({kind:'conflict',text:'Запись уже изменили. Ваши числа не сохранены. Загрузите актуальную запись перед исправлением.'});
      } else setFeedback({kind:'error',text:error.message});
    } finally {
      writing.current = false;
      onSavingChange(false);
    }
  }

  function openDelete() {
    setDeleteError('');
    deleteDialog.current?.showModal();
    cancelDeleteButton.current?.focus();
  }

  function closeDelete() {
    if (writing.current) return;
    deleteDialog.current?.close();
    if (deleteError) setFeedback({kind:'error',text:deleteError});
  }

  async function removeEntry() {
    if (writing.current || !saved || !canEdit || conflict) return;
    writing.current = true;
    onSavingChange(true);
    setDeleting(true);
    setDeleteError('');
    setFeedback(null);
    try {
      const {deleted} = await requestSheets('',{
        method:'DELETE', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({date,employeeId,expectedRevision:saved.revision}),
      });
      if (deleted?.date !== date || deleted.employeeId !== employeeId || deleted.revision !== saved.revision + 1) {
        throw new Error(retryText.DELETE);
      }
      deleteDialog.current?.close();
      heading.current?.focus();
      setDaily(current => ({...current,
        entries:current.entries.filter(entry => entry.employeeId !== employeeId),
        deletedEntries:[...current.deletedEntries.filter(entry => entry.employeeId !== employeeId),
          {employeeId,revision:deleted.revision}],
      }));
      setDraft(null);
      setFeedback({kind:'success',text:'Запись удалена.'});
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else if (error.status === 409) {
        deleteDialog.current?.close();
        heading.current?.focus();
        setFeedback({kind:'conflict',text:'Запись уже изменилась. Загрузите актуальную запись перед удалением.'});
      } else setDeleteError(error.message);
    } finally {
      writing.current = false;
      setDeleting(false);
      onSavingChange(false);
    }
  }

  return <>
    <h1 className="fbs-sheet-title" ref={heading} tabIndex={-1}>Листы FBS/FBO</h1>
    <form className="fbs-sheet-form" onSubmit={save} aria-labelledby="fbs-form-title" aria-busy={saving}>
      <h2 id="fbs-form-title">Запись за день</h2>
      <div className="fbs-sheet-fields">
        <label>Дата<input type="date" value={date} max={today} required disabled={saving}
          onChange={event => chooseDate(event.target.value)}/></label>
        <label>Сотрудник<select required value={daily && !employee ? '' : employeeId} disabled={!daily?.employees.length || saving}
          onChange={event => chooseEmployee(event.target.value)}>
          <option value="">Выберите сотрудника</option>
          {daily?.employees.map(person => <option value={person.id} key={person.id}>{person.name}</option>)}
        </select></label>
      </div>
      <div className="fbs-sheet-table-frame">
        <table className="fbs-sheet-table" aria-label="Количество листов по материалам">
          <thead><tr><th scope="col">Материал</th>{modes.map(mode => <th scope="col" key={mode}>{mode}, листы</th>)}</tr></thead>
          <tbody>{materials.map(material => <tr key={material.label}>
            <th scope="row">{material.label}</th>
            {material.fields.map((field,index) => <td key={field}>
              <input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="0"
                aria-label={`${material.label}, ${modes[index]}, листы`} aria-invalid={quantities[field] === null}
                aria-describedby={quantities[field] === null ? 'fbs-sheet-quantity-error' : undefined}
                value={fields[field]} disabled={!canEdit}
                onChange={event => {
                  setDraft({...fields,[field]:event.target.value});
                  if (!conflict) setFeedback(null);
                }}/>
            </td>)}
          </tr>)}</tbody>
        </table>
      </div>
      {!valid && <p className="notice error" role="alert" id="fbs-sheet-quantity-error">
        Укажите целое число от 0 до {showAmount(maxSheets)}.
      </p>}
      <div className="fbs-sheet-footer">
        <output>Итого <strong>{showAmount(total)}</strong> лист.</output>
        <div className="fbs-sheet-actions">
          {saved && <button className="outline fbs-delete-action" type="button" disabled={!canEdit || conflict}
            onClick={openDelete}>Удалить запись</button>}
          <button className="primary" type="submit" disabled={!canSave}>
            {saving && !deleting ? 'Сохраняем…' : saved ? 'Сохранить изменения' : 'Сохранить'}
          </button>
        </div>
      </div>
    </form>
    {saved && <dialog className="fbs-delete-dialog" ref={deleteDialog} aria-labelledby="fbs-delete-title"
      aria-describedby="fbs-delete-description" aria-busy={deleting}
      onCancel={event => { event.preventDefault();closeDelete(); }}>
      <h2 id="fbs-delete-title">Удалить запись?</h2>
      <p id="fbs-delete-description"><strong>{saved.employee} · {date.split('-').reverse().join('.')}</strong>
        <br/>Эти листы исчезнут из записей за день и итогов печати в главном РИТМе.</p>
      {changed && <p>Несохранённые изменения этой записи будут сброшены.</p>}
      {deleteError && <p className="notice error" role="alert">{deleteError}</p>}
      <div className="fbs-sheet-actions">
        <button className="outline" type="button" ref={cancelDeleteButton} disabled={deleting} onClick={closeDelete}>
          {deleteError ? 'Закрыть' : 'Отмена'}
        </button>
        <button className="outline fbs-delete-action" type="button" disabled={deleting} onClick={removeEntry}>
          {deleting ? 'Удаляем…' : 'Удалить запись'}
        </button>
      </div>
    </dialog>}
    {loadError ? <p className="notice error" role="alert">{loadError}{' '}
      <button className="outline" type="button" onClick={reloadDay}>Повторить</button>
    </p> : date && !daily && <p className="notice" role="status">Загружаем записи за день…</p>}
    {daily && !daily.employees.length && <p className="notice" role="status">Для Бокса пока нет списка сотрудников.</p>}
    {feedback && <p className={'notice '+(feedback.kind === 'success' ? 'success' : 'error')}
      role={feedback.kind === 'success' ? 'status' : 'alert'}>
      {feedback.text}{' '}{conflict && daily && <button className="outline" type="button" onClick={reloadDay}>
        Загрузить запись заново
      </button>}
    </p>}
    {daily && <DailySheetEntries entries={daily.entries} employee={employee?.id}/>}
  </>;
}
