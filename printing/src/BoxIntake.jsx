import React, { useEffect, useState } from 'react';
import { BoxEmployee, showAmount } from './BatchWork.jsx';
import { isXerox, localTotal, takeEntry, takeRemaining, unitFactor } from './printing-workflow.mjs';

export function BoxIntakeForm({row, records, draft, employee, employees, onEmployee, onChange, onSubmit, blocked}) {
  const remaining = takeRemaining(row,records);
  const unit = isXerox(row) ? draft?.unit || 'pieces' : 'pieces';
  const factor = unitFactor(row,unit);
  const maximum = factor && remaining != null ? Math.min(1000000,Math.floor(remaining / factor + 1e-8)) : 0;
  const quantity = draft?.quantity ?? (maximum || '');
  const entry = takeEntry(row,records,{unit,quantity});
  const valid = !entry.error && !entry.skip;
  const selectedEmployee = employee.trim() && (!employees || employees.some(item => item.id === employee));
  const amount = Number(quantity) || 0;
  function step(delta) {
    onChange({quantity:String(Math.min(maximum,Math.max(1,amount + delta)))});
  }
  function all() {
    const full = takeEntry(row,records,{unit});
    if (!full.error && !full.skip) onChange({unit:full.unit,quantity:String(full.quantity)});
    else if (maximum > 0) onChange({quantity:String(maximum)});
  }

  return <form className="box-intake" aria-label="Взять в работу" onSubmit={event => {
    event.preventDefault();
    if (!blocked && valid && selectedEmployee) onSubmit(entry);
  }}>
    <h3 className="box-intake-heading">Взять в работу</h3>
    <p className="box-intake-available">Доступно <strong>{showAmount(remaining)} шт.</strong></p>
    <BoxEmployee employees={employees} value={employee} onChange={onEmployee} disabled={blocked}/>
    <div className="box-intake-quantity-label">
      <label htmlFor="box-intake-amount">Количество, {unit === 'sheets' ? 'л.' : 'шт.'}</label>
      {isXerox(row) && <select aria-label="Единица количества" value={unit} disabled={blocked}
        onChange={event => onChange({unit:event.target.value,quantity:undefined})}>
        <option value="pieces">шт.</option><option value="sheets">листов</option>
      </select>}
    </div>
    <div className="box-intake-quantity">
      <div className="box-intake-stepper">
        <button type="button" aria-label="Уменьшить количество" disabled={blocked || amount <= 1 || maximum < 1} onClick={() => step(-1)}>−</button>
        <input id="box-intake-amount" type="number" min="1" max={maximum || undefined} step="1" value={quantity}
          disabled={blocked || maximum < 1} placeholder={showAmount(maximum)} onChange={event => onChange({quantity:event.target.value})}/>
        <button type="button" aria-label="Увеличить количество" disabled={blocked || amount >= maximum || maximum < 1} onClick={() => step(1)}>+</button>
      </div>
      <button className="outline" type="button" disabled={blocked || !(remaining > 0)} onClick={all}>Весь остаток</button>
    </div>
    {entry.error && <p className="error" role="status">{entry.error}</p>}
    <button className="primary work-submit" type="submit" disabled={blocked || !selectedEmployee || !valid}>
      Взять в работу{valid ? ` · ${showAmount(entry.quantity)} ${entry.unit === 'sheets' ? 'л.' : 'шт.'}` : ''}
    </button>
  </form>;
}

const emptyIntake = [];

export function BoxIntakeEmployees({row, supply, records, working, onSessionExpired}) {
  const taken = (row.taken ?? 0) + localTotal(records,'take');
  const [state,setState] = useState(null);
  const scope = JSON.stringify([supply.id,row.id]);
  const revision = row.workRevision;
  useEffect(() => {
    if (!working || !(taken > 0)) return;
    const controller = new AbortController();
    const params = new URLSearchParams({department:'box',journal:'intake',supply:supply.id,row:row.id});
    fetch('/api/printing-workspace?' + params,{signal:controller.signal}).then(async response => {
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.intake)) throw Object.assign(new Error('Журнал назначений недоступен.'),{status:response.status});
      if (!controller.signal.aborted) setState({scope,taken,revision,entries:data.intake,error:false});
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error.status === 401) onSessionExpired();
      else setState({scope,taken,revision,entries:emptyIntake,error:true});
    });
    return () => controller.abort();
  },[working,supply.id,row.id,scope,taken,revision,onSessionExpired]);

  const local = new Map();
  if (!working) for (const record of records) {
    if (record.operation === 'take' && record.employee) local.set(record.employee,(local.get(record.employee) || 0) + record.pieces);
  }
  const entries = working ? (state?.scope === scope ? state.entries : emptyIntake)
    : [...local].map(([employee,pieces]) => ({employee,pieces}));
  const current = !working || state?.scope === scope && state.taken === taken && state.revision === revision;
  const recorded = entries.reduce((sum,entry) => sum + entry.pieces,0);
  const difference = taken - recorded;
  return <section className="box-intake-people" aria-label="В работе у сотрудников" data-has-taken={taken > 0}>
    <h3>В работе у сотрудников</h3>
    {taken > 0 ? <>
      {entries.length > 0 && <ul>{entries.map(({employee,pieces}) => <li key={employee}>
        <span className="box-intake-avatar" aria-hidden="true">{employee.trim().charAt(0).toUpperCase()}</span>
        <span>{employee}</span><strong>{showAmount(pieces)} шт.</strong>
      </li>)}</ul>}
      {!current ? <p className="quiet" role="status">Обновляем назначения…</p> : working && state?.error
        ? <p className="quiet">Журнал назначений недоступен.</p> : difference > 1e-8
          ? <p className="quiet">{showAmount(difference)} шт. без подтверждённого сотрудника в журнале.</p> : difference < -1e-8
            ? <p className="quiet">Количество в журнале отличается от текущего задания.</p> : null}
    </> : <p className="quiet">{row.taken == null ? 'Количество взятой работы не подтверждено.' : 'Пока никто не взял задание.'}</p>}
  </section>;
}
