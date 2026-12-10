import React, { useEffect, useRef, useState } from 'react';
import { showAmount } from './BatchWork.jsx';
import { fboMaterials, formatSheetArea, maxSheets, parseSheetQuantity, requestSheets } from './fbs-fbo-api.mjs';
import './fbs-fbo-sheets.css';

function verifiedPlan(data,supplyId) {
  const isCount = value => Number.isSafeInteger(value) && value >= 0;
  if (data.supply?.id !== supplyId || !data.actual ||
      !fboMaterials.every(({key}) => isCount(data.actual[key])) ||
      (data.plan !== null && (!data.plan || !Number.isSafeInteger(data.plan.revision) ||
        data.plan.revision <= 0 || !fboMaterials.every(({key}) => isCount(data.plan[key]))))) {
    throw new Error('Сервер не подтвердил листы этой поставки.');
  }
  return data;
}

function Balance({planned, actual, compact = false}) {
  if (planned == null) return '—';
  const left = planned - actual;
  if (left < 0) return <strong className="fbo-plan-overspent">
    {compact ? showAmount(-left) : `Перерасход ${showAmount(-left)} лист.`}
  </strong>;
  return <strong className="fbo-plan-balance">{showAmount(left)}{!compact && ' лист.'}</strong>;
}

export function FboSupplyPlan({supplyId, canEdit, refreshVersion, onSessionExpired}) {
  const path = '?'+new URLSearchParams({view:'supply',supply:supplyId});
  const [data,setData] = useState(null);
  const [draft,setDraft] = useState(null);
  const [feedback,setFeedback] = useState(null);
  const [reload,setReload] = useState(0);
  const [loading,setLoading] = useState(true);
  const [saving,setSaving] = useState(false);
  const writing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    requestSheets(path,{signal:controller.signal,cache:'no-store'}).then(result => {
      if (controller.signal.aborted) return;
      setData(verifiedPlan(result,supplyId));
      setDraft(null);
      setFeedback(null);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error.status === 401) onSessionExpired();
      else setFeedback({kind:'load',text:error.message});
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  },[path,supplyId,onSessionExpired,refreshVersion,reload]);

  const values = draft && Object.fromEntries(fboMaterials.map(({key}) => [key,parseSheetQuantity(draft[key])]));
  const invalid = values && Object.values(values).some(value => value === null);
  const conflict = feedback?.kind === 'conflict';
  const changed = values && (!data?.plan || fboMaterials.some(({key}) => values[key] !== data.plan[key]));

  function edit() {
    setDraft(Object.fromEntries(fboMaterials.map(({key}) => [key,data.plan === null ? '' : String(data.plan[key])])));
    setFeedback(null);
  }

  function cancel() {
    setDraft(null);
    setFeedback(null);
  }

  async function save(event) {
    event.preventDefault();
    if (!canEdit || loading || writing.current || invalid || !changed || conflict) return;
    writing.current = true;
    setSaving(true);
    setFeedback(null);
    try {
      const saved = verifiedPlan(await requestSheets(path,{
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...values,expectedRevision:data.plan?.revision ?? 0}),
      }),supplyId);
      if (!saved.plan || fboMaterials.some(({key}) => saved.plan[key] !== values[key])) {
        throw new Error('План не подтверждён. Повторите сохранение тех же чисел.');
      }
      setData(saved);
      setDraft(null);
      setFeedback({kind:'success',text:'План сохранён.'});
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else if (error.status === 409) {
        setFeedback({kind:'conflict',text:'План уже изменили. Загрузите актуальные листы перед сохранением.'});
      } else setFeedback({kind:'error',text:error.message});
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return <section className="fbo-supply-plan" aria-labelledby="fbo-supply-plan-heading" aria-busy={loading || saving}>
    <div className="fbo-supply-plan-heading">
      <h2 id="fbo-supply-plan-heading">Листы по поставке</h2>
      {data && !draft && <div className="fbo-plan-summary" aria-label="Листы по материалам">
        {fboMaterials.map(({key,label}) => {
          const planned = data.plan?.[key];
          const actual = data.actual[key];
          return <div className="fbo-plan-material" key={key}>
            <h3>{label}</h3>
            <dl>
              <div><dt>План FBO</dt><dd>{planned == null ? '—' : showAmount(planned)}</dd></div>
              <div><dt title="Факт из дневных записей FBO">Факт</dt>
                <dd>{showAmount(actual)} <span className="fbo-plan-area">· {formatSheetArea(key, actual)}</span></dd></div>
              <div><dt>{planned != null && actual > planned ? 'Перерасход' : 'Остаток'}</dt>
                <dd><Balance planned={planned} actual={actual} compact/></dd></div>
            </dl>
          </div>;
        })}
      </div>}
      {canEdit && data && !draft && <button className="outline" type="button" disabled={loading || feedback?.kind === 'load'}
        onClick={edit}>{data.plan ? 'Изменить план' : 'Задать план'}</button>}
    </div>
    {data && draft && <form onSubmit={save}>
      <div className="fbs-sheet-table-frame">
        <table className="fbs-sheet-table fbo-plan-table" aria-label="Листы по материалам">
          <thead><tr><th scope="col">Материал</th><th scope="col">План FBO</th>
            <th scope="col">Факт по поставке</th><th scope="col">Остаток плана</th></tr></thead>
          <tbody>{fboMaterials.map(({key,label}) => <tr key={key}>
            <th scope="row">{label}</th>
            <td><input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="0"
              aria-label={`${label}, план FBO`} aria-invalid={values[key] === null} value={draft[key]}
              disabled={saving || loading || !canEdit} onChange={event => {
                setDraft({...draft,[key]:event.target.value});
                if (!conflict) setFeedback(null);
              }}/></td>
            <td>{showAmount(data.actual[key])} лист.{' '}
              <span className="fbo-plan-area">· {formatSheetArea(key, data.actual[key])}</span></td>
            <td><Balance planned={data.plan?.[key]} actual={data.actual[key]}/></td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="fbo-supply-plan-footer">
        <small className="quiet">Факт из дневных записей FBO · Остаток по сохранённому плану</small>
        <div className="fbs-sheet-actions">
          <button className="outline" type="button" onClick={cancel} disabled={loading || saving}>Отмена</button>
          <button className="primary" type="submit" disabled={loading || saving || invalid || !changed || conflict || !canEdit}>
            {saving ? 'Сохраняем…' : 'Сохранить план'}
          </button>
        </div>
      </div>
    </form>}
    {loading && !data && <p className="quiet" role="status">Загружаем листы поставки…</p>}
    {invalid && <p className="notice error" role="alert">Укажите целое число от 0 до {showAmount(maxSheets)}.</p>}
    {feedback && <p className={'notice '+(feedback.kind === 'success' ? 'success' : 'error')}
      role={feedback.kind === 'success' ? 'status' : 'alert'}>
      {feedback.text}{' '}{(feedback.kind === 'load' || conflict) &&
        <button className="outline" type="button" disabled={loading || saving} onClick={() => setReload(value => value+1)}>
          {conflict ? 'Загрузить план заново' : 'Повторить'}
        </button>}
    </p>}
  </section>;
}
