import React, { useEffect, useRef, useState } from 'react';
import { showAmount } from './BatchWork.jsx';
import { FboAllocationFields, FboDailyReconciliation, FboSavedAllocation, allocationTotals } from './FboDailyAllocation.jsx';
import { fboMaterials, formatSheetArea, maxSheets, parseSheetQuantity, requestSheets, sheetRetryText } from './fbs-fbo-api.mjs';
import './fbs-fbo-sheets.css';

const workDate = new Intl.DateTimeFormat('sv-SE', {
  year:'numeric', month:'2-digit', day:'2-digit', timeZone:'Europe/Moscow',
});
const modes = ['FBS','FBO'];
const materials = fboMaterials.map(material => ({
  ...material, fields:['Fbs','Fbo'].map(mode => material.key + mode),
}));
const quantityFields = materials.flatMap(material => material.fields);

async function readDay(date, signal) {
  const data = await requestSheets('?'+new URLSearchParams({date}),{signal,cache:'no-store'});
  const deletedEntries = data.deletedEntries ?? [];
  if (data.date !== date || !Array.isArray(data.employees) || !Array.isArray(data.entries) || !Array.isArray(deletedEntries)) {
    throw new Error('Сервер не подтвердил данные за выбранный день.');
  }
  return {...data,deletedEntries};
}

function DailySheetEntries({entries, employee}) {
  return <section className="fbs-sheet-journal" aria-labelledby="fbs-entries-title">
    <h2 id="fbs-entries-title">Записи за день</h2>
    {entries.length ? <>
      <dl className="fbs-sheet-day-area" aria-label="Площадь FBS и FBO за день">
        {materials.map(({key,label,fields}) => {
          const sheets = entries.reduce((sum,entry) => sum + entry[fields[0]] + entry[fields[1]],0);
          return <div key={key}><dt>{label}</dt><dd>{formatSheetArea(key, sheets)}</dd></div>;
        })}
      </dl>
      <div className="fbs-sheet-table-frame">
        <table className="fbs-sheet-table fbs-sheet-entries" aria-labelledby="fbs-entries-title">
          <thead><tr><th scope="col">Сотрудник</th><th scope="col">FBS, листы</th><th scope="col">FBO, листы</th></tr></thead>
          <tbody>{entries.map(entry => <tr key={entry.employeeId} data-selected={entry.employeeId === employee}>
            <th scope="row">{entry.employee}</th>
            <td>{showAmount(entry.acrylicFbs + entry.petFbs)}</td>
            <td>{showAmount(entry.acrylicFbo + entry.petFbo)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </> : <p className="quiet" role="status">За этот день записей пока нет.</p>}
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
  const [allocationDraft,setAllocationDraft] = useState(null);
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
    readDay(date,controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setDaily(data);
      setDraft(null);
      setAllocationDraft(null);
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
  const quantities = Object.fromEntries(quantityFields.map(key => [key,parseSheetQuantity(fields[key])]));
  const valid = Object.values(quantities).every(value => value !== null);
  const total = valid ? Object.values(quantities).reduce((sum,value) => sum + value,0) : null;
  const hasAllocations = Array.isArray(daily?.supplies);
  const manual = hasAllocations && saved?.allocationMode !== 'auto' && !!saved?.allocations?.length;
  const savedAllocations = manual ? saved.allocations : [];
  const allocations = allocationDraft ?? savedAllocations.map(allocation => ({
    supplyId:allocation.supplyId, acrylic:String(allocation.acrylic), pet:String(allocation.pet),
  }));
  const parsed = allocations.map(row => ({
    supplyId:row.supplyId, acrylic:parseSheetQuantity(row.acrylic), pet:parseSheetQuantity(row.pet),
  }));
  const nonempty = parsed.filter(row => row.acrylic > 0 || row.pet > 0);
  const allocated = allocationTotals(nonempty);
  const unallocated = quantities.acrylicFbo !== null && quantities.petFbo !== null && {
    acrylic:quantities.acrylicFbo-allocated.acrylic,pet:quantities.petFbo-allocated.pet,
  };
  const allocationError = manual && (parsed.some(row => row.acrylic === null || row.pet === null)
    ? `Укажите целое число от 0 до ${showAmount(maxSheets)} листов.`
    : unallocated && (unallocated.acrylic < 0 || unallocated.pet < 0)
      ? 'Распределённые листы превышают количество FBO в записи. Проверьте акрил и ПЭТ.' : null);
  const savedBySupply = new Map(savedAllocations.map(row => [row.supplyId,row]));
  const allocationsChanged = manual && allocationDraft && (nonempty.length !== savedAllocations.length || nonempty.some(row => {
    const before = savedBySupply.get(row.supplyId);
    return row.acrylic !== before?.acrylic || row.pet !== before?.pet;
  }));
  const changed = allocationsChanged || (draft && quantityFields.some(key => quantities[key] !== (saved?.[key] ?? 0)));
  const conflict = feedback?.kind === 'conflict';
  const canEdit = !!employee && !saving;
  const canSave = canEdit && !conflict && valid && !allocationError && changed && (total > 0 || !!saved);

  function chooseDate(nextDate) {
    if (date === nextDate) return;
    setDate(nextDate);
    setDaily(null);
    setLoadError('');
    setFeedback(null);
    setDraft(null);
    setAllocationDraft(null);
  }

  function chooseEmployee(id) {
    setEmployeeId(id);
    setFeedback(null);
    setDraft(null);
    setAllocationDraft(null);
  }

  function reloadDay() {
    setLoadError('');
    setDaily(null);
    setReload(value => value + 1);
  }

  function rememberMaterial(supplyId,rowId,material,materialRevision) {
    setDaily(current => current?.date !== date || !current.supplyReport ? current : {...current,supplyReport:{
      ...current.supplyReport,supplies:current.supplyReport.supplies.map(supply => supply.id === supplyId
        ? {...supply,articles:supply.articles.map(row => row.rowId === rowId ? {...row,material,materialRevision} : row)} : supply),
    }});
  }

  async function refreshMaterialReport() {
    const result = await readDay(date);
    if (!Array.isArray(result.supplyReport?.supplies)) {
      throw new Error('Сервер не подтвердил материалы артикулов за выбранный день.');
    }
    const latest = new Map(result.entries.map(entry => [entry.employeeId,entry]));
    setDaily(current => current?.date === date ? {...current,supplyReport:result.supplyReport,entries:current.entries.map(entry => {
      const refreshed = latest.get(entry.employeeId);
      // Keep the edit baseline if someone changed that entry while a material was being saved.
      return refreshed?.revision === entry.revision ? refreshed : entry;
    })} : current);
  }

  async function confirmDayUpdate(text) {
    try {
      const result = await readDay(date);
      setDaily(current => current?.date === date ? result : current);
      setFeedback({kind:'success',text});
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setFeedback({kind:'refresh',text:`${text} Сверка пока не обновилась.`});
    }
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
        body:JSON.stringify({date,employeeId,...quantities,expectedRevision:saved?.revision ?? deletedRevision ?? 0,
          ...(allocationsChanged && {allocations:nonempty})}),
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
      setAllocationDraft(null);
      await confirmDayUpdate('Запись сохранена.');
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
        throw new Error(sheetRetryText.DELETE);
      }
      deleteDialog.current?.close();
      heading.current?.focus();
      setDaily(current => ({...current,
        entries:current.entries.filter(entry => entry.employeeId !== employeeId),
        deletedEntries:[...current.deletedEntries.filter(entry => entry.employeeId !== employeeId),
          {employeeId,revision:deleted.revision}],
      }));
      setDraft(null);
      setAllocationDraft(null);
      await confirmDayUpdate('Запись удалена.');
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
      {manual ? <FboAllocationFields supplies={daily.supplies} rows={allocations} unallocated={unallocated}
        error={allocationError} disabled={!canEdit || conflict} onChange={rows => {
          setAllocationDraft(rows);
          if (!conflict) setFeedback(null);
        }}/> : hasAllocations && <p className="quiet fbo-auto-note">
        РИТМ распределяет листы FBO по выработке сотрудника за выбранный день по артикулам с завершённой печатью, отдельно по каждому материалу.
        Если подходящих записей печати нет, листы останутся без распределения.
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
      {feedback.text}{' '}{(conflict || feedback.kind === 'refresh') && daily && <button className="outline" type="button" onClick={reloadDay}>
        {conflict ? 'Загрузить запись заново' : 'Обновить сверку'}
      </button>}
    </p>}
    {hasAllocations && saved?.allocationMode === 'auto' && <FboSavedAllocation entry={saved} supplies={daily.supplies}
      reportSupplies={daily.supplyReport?.supplies}/>}
    {hasAllocations && <FboDailyReconciliation key={date} daily={daily} materialControls={{
      disabled:saving,onSessionExpired,onSave:rememberMaterial,onRefresh:refreshMaterialReport,
    }}/>}
    {daily && <DailySheetEntries entries={daily.entries} employee={employee?.id}/>}
  </>;
}
