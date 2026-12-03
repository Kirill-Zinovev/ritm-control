import React, { useState } from 'react';
import { showAmount } from './BatchWork.jsx';
import { fboMaterials, parseSheetQuantity, requestSheets } from './fbs-fbo-api.mjs';

const emptyCounts = () => ({acrylic:0,pet:0});
const maxAllocations = 100;

export function allocationTotals(allocations) {
  return allocations.reduce((totals,allocation) => ({
    acrylic:totals.acrylic+allocation.acrylic,
    pet:totals.pet+allocation.pet,
  }),emptyCounts());
}

export function FboAllocationFields({supplies, rows, unallocated, error, disabled, onChange}) {
  const choices = supplies.filter(supply => supply.writable !== false && !rows.some(row => row.supplyId === supply.id));
  const labels = new Map(supplies.map(supply => [supply.id,supply.name]));
  const canAdd = !disabled && choices.length > 0 && rows.length < maxAllocations;
  return <section className="fbo-allocation" aria-labelledby="fbo-allocation-title">
    <h3 id="fbo-allocation-title">Сохранённое распределение вручную</h3>
    <label className="fbo-add-supply">Поставка<select value="" disabled={!canAdd} onChange={event => {
      if (event.target.value) onChange([...rows,{supplyId:event.target.value,acrylic:'',pet:''}]);
    }}>
      <option value="">Выберите поставку</option>
      {choices.map(supply => <option value={supply.id} key={supply.id}>{supply.name}</option>)}
    </select></label>
    {rows.length > 0 && <div className="fbo-allocation-rows">
      {rows.map((row,index) => {
        const label = labels.get(row.supplyId) || row.supplyId;
        return <fieldset className="fbo-allocation-row" key={row.supplyId} disabled={disabled}>
          <legend>{label}</legend>
          {fboMaterials.map(({key,label:material}) => <label key={key}>{material}, листы
            <input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="0" value={row[key]}
              aria-invalid={parseSheetQuantity(row[key]) === null}
              onChange={event => onChange(rows.map((item,itemIndex) => itemIndex === index
                ? {...item,[key]:event.target.value} : item))}/>
          </label>)}
          <button type="button" className="outline" aria-label={`Убрать поставку ${label}`}
            onClick={() => onChange(rows.filter((item,itemIndex) => itemIndex !== index))}>Убрать</button>
        </fieldset>;
      })}
    </div>}
    {error ? <p className="notice error" role="alert">{error}</p> : <p className="quiet" role="status">
      Без распределения в этой записи · Акрил <strong>{showAmount(unallocated?.acrylic)}</strong> лист.
      {' · '}ПЭТ <strong>{showAmount(unallocated?.pet)}</strong> лист.
    </p>}
  </section>;
}

export function FboSavedAllocation({entry,supplies,reportSupplies=[]}) {
  const rows = entry.allocations || [];
  const names = new Map([...supplies,...reportSupplies].map(supply => [supply.id,supply.name]));
  const totals = allocationTotals(rows);
  return <section className="fbo-day-report fbo-entry-allocation" aria-labelledby="fbo-entry-allocation-title">
    <h2 id="fbo-entry-allocation-title">Распределение FBO · {entry.employee}</h2>
    {rows.length > 0 && <div className="fbs-sheet-table-frame">
      <table className="fbs-sheet-table fbs-sheet-entries" aria-labelledby="fbo-entry-allocation-title">
        <thead><tr><th scope="col">Поставка</th><th scope="col">Акрил, листы</th><th scope="col">ПЭТ, листы</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.supplyId}>
          <th scope="row">{names.get(row.supplyId) || row.supplyId}</th><td>{showAmount(row.acrylic)}</td><td>{showAmount(row.pet)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    <p className="quiet">Без распределения · Акрил <strong>{showAmount(entry.acrylicFbo-totals.acrylic)}</strong> лист.
      {' · '}ПЭТ <strong>{showAmount(entry.petFbo-totals.pet)}</strong> лист.</p>
  </section>;
}

function MaterialCounts({title,counts}) {
  return <div><dt>{title}</dt><dd>
    Акрил <strong>{showAmount(counts.acrylic)}</strong> лист.
    {' · '}ПЭТ <strong>{showAmount(counts.pet)}</strong> лист.
  </dd></div>;
}

const materialName = key => fboMaterials.find(material => material.key === key)?.label ?? 'Материал не указан';

function ArticleMaterial({row,supplyId,disabled,onSessionExpired,onSave,onRefresh}) {
  const [picked,setPicked] = useState(null);
  const [saving,setSaving] = useState(false);
  const [failure,setFailure] = useState(null);
  if (!Number.isSafeInteger(row.materialRevision) || row.materialRevision < 0 || (row.material && row.materialRevision === 0)) {
    return materialName(row.material);
  }
  const needsRefresh = failure?.status === 409 || failure?.refresh;
  const selected = picked ?? row.material ?? '';
  const changed = selected && selected !== row.material;

  async function saveMaterial() {
    if (!changed || needsRefresh || disabled || saving) return;
    setSaving(true);
    setFailure(null);
    let confirmed = false;
    try {
      const saved = await requestSheets('?'+new URLSearchParams({view:'article-material',supply:supplyId}),{
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({rowId:row.rowId,material:selected,expectedRevision:row.materialRevision}),
      });
      if (saved.material !== selected || !Number.isSafeInteger(saved.revision) || saved.revision <= row.materialRevision) {
        throw new Error('Материал не подтверждён. Повторите сохранение.');
      }
      confirmed = true;
      onSave(supplyId,row.rowId,saved.material,saved.revision);
      setPicked(null);
      await onRefresh();
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setFailure(confirmed ? {refresh:true,message:'Материал сохранён. Сверка пока не обновилась.'} : error);
    } finally { setSaving(false); }
  }

  async function refresh() {
    setSaving(true);
    try {
      await onRefresh();
      setPicked(null);
      setFailure(null);
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setFailure(Object.assign(new Error(error.message),{status:409}));
    } finally { setSaving(false); }
  }

  return <div className="fbo-article-material">
    <select aria-label={`Материал артикула ${row.article}`} value={selected} disabled={disabled || saving || needsRefresh}
      onChange={event => { setPicked(event.target.value); setFailure(null); }}>
      {!row.material && <option value="">Материал не указан</option>}
      {fboMaterials.map(({key,label}) => <option value={key} key={key}>{label}</option>)}
    </select>
    {changed && !needsRefresh && <button className="outline" type="button" aria-label={`Сохранить материал ${row.article}`}
      disabled={disabled || saving} onClick={saveMaterial}>{saving ? 'Сохраняем…' : 'Сохранить'}</button>}
    {failure && <small className="quiet" role="alert">{failure.message}</small>}
    {needsRefresh && <button className="outline" type="button" disabled={disabled || saving} onClick={refresh}>
      {failure.refresh ? 'Обновить сверку' : 'Обновить материал'}
    </button>}
  </div>;
}

function SupplyArticles({articles,supply,supplyId,materialControls}) {
  return <table className="fbs-sheet-table fbo-supply-articles" aria-label={`Выпуск за день · ${supply}`}>
    <thead><tr><th scope="col">Артикул</th><th scope="col">Материал</th>
      <th scope="col">Выпуск, шт.</th><th scope="col">Печать</th></tr></thead>
    <tbody>{articles.map(row => <tr key={row.rowId}>
      <th scope="row">{row.article}</th><td><ArticleMaterial row={row}
        supplyId={supplyId} {...materialControls}/></td><td>{showAmount(row.quantity)}</td>
      <td>{row.completed ? 'Завершена' : 'В работе'}</td>
    </tr>)}</tbody>
  </table>;
}

export function FboDailyReconciliation({daily,materialControls}) {
  const [expanded,setExpanded] = useState(null);
  const total = emptyCounts();
  const detail = new Map((daily.supplyReport?.supplies || []).map(supply => [supply.id,{
    name:supply.name, articles:supply.articles || [], ...emptyCounts(),
  }]));
  const names = new Map(daily.supplies.map(supply => [supply.id,supply.name]));
  for (const entry of daily.entries) {
    total.acrylic += entry.acrylicFbo;
    total.pet += entry.petFbo;
    for (const allocation of entry.allocations || []) {
      const supply = detail.get(allocation.supplyId) || {name:names.get(allocation.supplyId) ?? allocation.supplyId,articles:[],...emptyCounts()};
      supply.acrylic += allocation.acrylic;
      supply.pet += allocation.pet;
      detail.set(allocation.supplyId,supply);
    }
  }
  const supplies = [...detail.entries()].filter(([,supply]) => supply.acrylic > 0 || supply.pet > 0 || supply.articles.length > 0);
  const assigned = allocationTotals(supplies.map(([,supply]) => supply));
  return <section className="fbo-day-report" aria-labelledby="fbo-day-title">
    <h2 id="fbo-day-title">Сверка FBO за день</h2>
    <dl className="fbo-day-totals">
      <MaterialCounts title="Всего FBO" counts={total}/>
      <MaterialCounts title="Без распределения" counts={{acrylic:total.acrylic-assigned.acrylic,pet:total.pet-assigned.pet}}/>
    </dl>
    {supplies.length > 0 ? <div className="fbs-sheet-table-frame">
      <table className="fbs-sheet-table fbo-day-supplies" aria-label="Листы по поставкам за день">
        <thead><tr><th scope="col">Поставка</th><th scope="col">Завершили печать</th>
          <th scope="col">Акрил, листы</th><th scope="col">ПЭТ, листы</th></tr></thead>
        <tbody>{supplies.map(([id,supply]) => <React.Fragment key={id}>
          <tr data-expanded={expanded === id}>
            <th scope="row">{supply.articles.length ? <button className="link fbo-supply-disclosure" type="button"
              aria-expanded={expanded === id} onClick={() => setExpanded(current => current === id ? null : id)}>
              {supply.name}
            </button> : supply.name}</th>
            <td>{!supply.articles.length && !daily.supplyReport ? '—' : `${showAmount(supply.articles.filter(row => row.completed).length)} арт.`}</td>
            <td>{showAmount(supply.acrylic)}</td><td>{showAmount(supply.pet)}</td>
          </tr>
          {expanded === id && <tr className="fbo-supply-expanded"><td colSpan="4">
            <div className="fbs-sheet-table-frame"><SupplyArticles articles={supply.articles} supply={supply.name}
              supplyId={id} materialControls={materialControls}/></div>
          </td></tr>}
        </React.Fragment>)}</tbody>
      </table>
    </div> : <p className="quiet">За этот день нет распределённых листов и выпуска по поставкам.</p>}
  </section>;
}
