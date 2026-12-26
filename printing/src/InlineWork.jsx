import React, { useEffect, useId, useRef, useState } from 'react';
import { BoxEmployee, showAmount } from './BatchWork.jsx';
import { PrintingCorrection } from './PrintingCorrection.jsx';
import { MAX_ROLLS, boxPrintPlanComplete, boxPrintUsesIntake, boxWorkRemaining, isXerox, localTotal, matchesRoll, operationNames, rollDraft, rollEmployee, rollTitle, unitFactor, workRemaining } from './printing-workflow.mjs';

export function Meter({label, value, plan, cut = false}) {
  return <span className={'meter'+(cut?' cut':'')} title={label}>
    <span><span className="sr-only">{label} </span>{showAmount(value)} / {showAmount(plan)}</span>
    <progress aria-label={label} value={value ?? 0} max={Math.max(1, plan || 0)}/>
  </span>;
}

function RollDeleteControl({roll, rowId, deletion, blocked, showUnavailable, readOnly, onDelete}) {
  const dialog = useRef(null);
  const headingId = useId();
  const descriptionId = useId();
  const unavailableId = useId();
  const [mode, setMode] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const title = rollTitle(roll);
  const chooseArticles = mode === 'articles';
  const {articles,cutterStarted} = deletion;
  const itemCount = articles.reduce((count,article) => count + article.items.length,0);
  const blockedArticles = articles.some(article => article.error);
  const canDeleteWhole = !readOnly && !cutterStarted && !blockedArticles && itemCount <= MAX_ROLLS;
  const canChoose = !readOnly && !cutterStarted && articles.length > 1 && articles.some(article => !article.error);
  const chosen = chooseArticles ? articles.filter(article => !article.error && selected.has(article.rowId)) : articles;
  const choices = chosen.flatMap(article => article.items);
  const quantity = chosen.reduce((sum,article) => sum + article.quantity,0);
  const canConfirm = chooseArticles
    ? canChoose && choices.length > 0 && choices.length <= MAX_ROLLS
    : canDeleteWhole;

  useEffect(() => {
    if (mode && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [mode]);

  function open(nextMode) {
    setError('');
    setMode(nextMode);
    setSelected(new Set(articles.filter(article => article.rowId === rowId && !article.error).map(article => article.rowId)));
  }

  function toggle(id) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setError('');
  }

  async function remove() {
    if (blocked || deleting || !canConfirm) return;
    setDeleting(true);
    setError('');
    try {
      await onDelete(choices, chooseArticles ? 'articles' : undefined);
      dialog.current?.close();
    } catch (failure) {
      setError(failure.message || 'Не удалось удалить рулон.');
    } finally {
      setDeleting(false);
    }
  }

  const unavailable = cutterStarted ? 'Рулон уже взят в порезку.' :
    blockedArticles ? articles.find(article => article.error).error + '.' :
    readOnly ? 'Удаление доступно в открытом списке запасов.' : 'Слишком большой состав рулона для удаления.';
  if (!canDeleteWhole && !canChoose && !showUnavailable) return <p className="quiet">{unavailable}</p>;
  return <div className="roll-delete-control">
    {canChoose && <button className="outline" type="button" disabled={blocked}
      onClick={() => open('articles')}>Убрать артикулы</button>}
    {(canDeleteWhole || showUnavailable) && <button className="outline roll-delete-action" type="button"
      disabled={blocked || !canDeleteWhole} aria-describedby={canDeleteWhole ? undefined : unavailableId}
      onClick={() => open('whole')} aria-label={'Удалить рулон ' + title}>Удалить рулон</button>}
    {showUnavailable && !canDeleteWhole && <small id={unavailableId} className="quiet">{unavailable}</small>}
    {(canDeleteWhole || canChoose) && <dialog className="roll-delete-dialog" ref={dialog} aria-labelledby={headingId} aria-describedby={descriptionId}
      aria-busy={deleting} onClose={() => setMode('')} onCancel={event => { if (deleting) event.preventDefault(); }}>
      <h2 id={headingId}>{chooseArticles ? 'Убрать артикулы из рулона' : 'Удалить рулон'} «{title}»?</h2>
      {chooseArticles ? <>
        <p id={descriptionId}>Отметьте позиции, которые нужно убрать.</p>
        <fieldset className="roll-delete-articles" disabled={blocked || deleting}>
          <legend className="sr-only">Артикулы рулона</legend>
          {articles.map(article => <label className="roll-delete-article" key={article.rowId}>
            <input type="checkbox" checked={selected.has(article.rowId)} disabled={!!article.error}
              onChange={() => toggle(article.rowId)}/>
            <span><strong>{article.article}</strong>{article.error && <small>{article.error}</small>}</span>
            <span>{showAmount(article.quantity)} шт.</span>
          </label>)}
        </fieldset>
        <p role="status">Выбрано <strong>{chosen.length} поз.</strong> Освободится <strong>{showAmount(quantity)} шт.</strong></p>
        {choices.length > MAX_ROLLS && <p className="notice error">Выберите меньше позиций за один раз.</p>}
      </> : <p id={descriptionId}>Позиции в {showUnavailable ? 'этом списке запасов' : 'этой поставке'} — <strong>{articles.length}</strong>.
        После удаления можно заново назначить <strong>{showAmount(quantity)} шт.</strong></p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="roll-delete-actions">
        <button className="outline" type="button" disabled={deleting} onClick={() => dialog.current.close()}>Отмена</button>
        <button className="outline roll-delete-action" type="button" disabled={blocked || deleting || !canConfirm}
          onClick={remove}>{deleting ? 'Удаляем…' : chooseArticles ? 'Убрать выбранные' : 'Удалить рулон'}</button>
      </div>
    </dialog>}
  </div>;
}

export function InlineWork({row, supply, isRoll, records, onSave, onCreate, onCorrect, getRollDeletion, onDeleteRoll,
  correctionsOnly, rollQuery, working, employees, blocked, readOnly, defaultOperation, boxScope, layoutIssue}) {
  const xerox = !isRoll && isXerox(row);
  const [rollId, setRollId] = useState('');
  const [chosenOperation, setOperation] = useState('');
  const [name, setName] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unit, setUnit] = useState(xerox ? 'sheets' : 'pieces');
  const [adding, setAdding] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [draft, setDraft] = useState({});
  const [error, setError] = useState(null);
  const [info, setInfo] = useState('');
  const current = row.rolls?.find(roll => roll.id === rollId)
    || row.rolls?.find(roll => matchesRoll(roll, rollQuery))
    || row.rolls?.[0];
  const base = current || row;
  const printed = base.printed == null ? null : base.printed + localTotal(records, 'print', current?.id);
  const cut = base.cut == null ? null : base.cut + localTotal(records, 'cut', current?.id);
  const operation = isRoll ? 'print' : chosenOperation || defaultOperation || 'print';
  const limit = isRoll ? workRemaining(operation,current?.quantity ?? row.plan,printed,cut) :
    boxWorkRemaining(row,records,operation,boxScope);
  const employee = isRoll ? rollEmployee(current, row, operation) : employees ? employees.find(item => item.id === name)?.id : name.trim();
  const factor = unitFactor(row, unit);
  const available = !readOnly && supply.status === 'open' && (!isRoll || !!current) &&
    (!working || (isRoll ? !current?.legacyOnly : !!row.fingerprint && !!employees?.length));
  const maximum = limit == null || factor == null ? null : Math.floor(limit / factor + 1e-8);
  const printWaitingForLayout = !isRoll && operation === 'print' && Boolean(layoutIssue);
  const noWorkMessage = !isRoll && limit === 0 && (operation === 'print' ?
    (boxPrintUsesIntake(row,boxScope) && printed < row.plan ? 'Сначала возьмите остальное количество в работу.' : 'Весь тираж напечатан.') :
    boxPrintPlanComplete(row,records) ? 'Всё напечатанное уже порезано.' : 'Порезка доступна после печати всего тиража.');
  const assigned = row.rolls?.reduce((sum, roll) => sum + roll.quantity, 0);
  const unassigned = assigned == null ? null : Math.max(0, row.plan - assigned);
  const editable = Number(quantity) > 0 && Number.isSafeInteger(Number(quantity));
  const canSave = !blocked && available && !printWaitingForLayout && employee && maximum != null && maximum > 0 && editable && Number(quantity) <= maximum;
  const correctingWork = !!onCorrect && (correcting || correctionsOnly);
  const deletion = current && !adding && !correctingWork ? getRollDeletion?.(current) : null;
  const stockRoll = isRoll && supply.kind === 'stock';
  const emptyRolls = isRoll && Array.isArray(row.rolls) && row.rolls.length === 0 && !adding && !correctingWork;
  const addRollButton = !readOnly && !correctingWork && supply.status === 'open' && assigned != null &&
    <button className={'outline inline-add'+(emptyRolls ? ' primary' : '')}
      disabled={!unassigned || Boolean(layoutIssue) || blocked} title={layoutIssue || undefined}
      type="button" onClick={() => { setAdding(!adding); setError(null); }}>
      {emptyRolls && <span aria-hidden="true">＋ </span>}{adding ? 'Скрыть добавление' : 'Добавить рулон'}
    </button>;
  const correctionButton = onCorrect && !correctionsOnly &&
    <button className="outline correction-toggle" type="button" aria-expanded={correctingWork}
      disabled={blocked} onClick={() => {setCorrecting(!correcting);setAdding(false);setInfo('');setError(null);}}>
      {correctingWork ? 'Закрыть исправления' : stockRoll && current && !current.legacyOnly ? 'Изменить рулон' : 'Исправить запись'}
    </button>;

  function selectOperation(value) {
    setOperation(value);
    setQuantity('');
    setError(null);
    setInfo('');
  }

  async function save(event) {
    event.preventDefault();
    if (!canSave) {
      setError({message:printWaitingForLayout ? layoutIssue : 'Проверьте сотрудника и доступное количество.'});
      return;
    }
    try {
      const message = await onSave({
        id:crypto.randomUUID(), supplyId:supply.id, rowId:row.id, article:row.article,
        rollId:current?.id || '', rollName:current ? rollTitle(current) : '',
        operation, employee, quantity:Number(quantity), unit, pieces:Number(quantity) * factor,
        at:new Date().toISOString(),
      });
      setQuantity('');
      setError(null);
      setInfo(message);
    } catch (failure) {
      setError({message:failure.message || 'Не удалось сохранить запись.',repairUrl:failure.repairUrl});
    }
  }

  async function add(event) {
    event.preventDefault();
    if (blocked || layoutIssue) return;
    const check = rollDraft(row, draft);
    if (check.error) {
      setError({message:check.error});
      return;
    }
    try {
      const [created] = await onCreate([{rowId:row.id, draft}]);
      if (created) setRollId(created.id);
      selectOperation('print');
      setAdding(false);
      setDraft({});
      setInfo(working ? 'Рулон добавлен через РИТМ.' : 'Рулон добавлен в этом браузере.');
    } catch (failure) { setError({message:failure.message || 'Не удалось сохранить рулон.'}); }
  }

  async function correct(item) {
    const message = await onCorrect(item);
    setInfo(message);
    setError(null);
  }

  async function deleteRoll(items, selection) {
    const removingCurrent = items.some(item => item.rowId === row.id && item.rollId === current?.id);
    const message = await onDeleteRoll(items, selection);
    if (removingCurrent) {
      setRollId('');
      setDraft({});
      selectOperation('print');
    }
    setInfo(message);
  }

  return <section className="inline" aria-label={'Работа по артикулу '+row.article}>
    {isRoll && <>
      <div className="inline-head">
        <h2>Рулоны</h2>
        {!emptyRolls && addRollButton}
      </div>
      {layoutIssue && unassigned > 0 && !readOnly && <p className="quiet roll-balance">{layoutIssue}</p>}
      {unassigned > 0 && <p className="quiet roll-balance">Осталось распределить <strong>{showAmount(unassigned)} шт.</strong></p>}
      {adding && !layoutIssue && <form className="work-form roll-add-form" onSubmit={add}>
        <div className="work-fields">
          <label>Название рулона<input required maxLength={60} placeholder="д17" value={draft.name ?? ''}
            onChange={event => setDraft({...draft,name:event.target.value})}/></label>
          <label>Штук на рулон<input type="number" min="1" max={unassigned} step="1"
            placeholder={unassigned ? String(unassigned) : undefined} value={draft.quantity ?? ''}
            onChange={event => setDraft({...draft,quantity:event.target.value})}/></label>
          <button className="primary" type="submit" disabled={blocked}>{working ? 'Добавить рулон' : 'Добавить локально'}</button>
        </div>
      </form>}
      {row.rolls?.length ? <div className="rolls">
        <div className="roll-row roll-head"><span>Рулон</span><span>Печать</span></div>
        {row.rolls.map(roll => {
          const printFact = roll.printed + localTotal(records, 'print', roll.id);
          return <div className={'roll-row'+(roll.id === current?.id ? ' selected' : '')} key={roll.id}>
            <label><input type="radio" name={'roll-'+row.id} checked={roll.id === current?.id}
              onChange={() => { setRollId(roll.id); selectOperation(''); }}/>
              {rollTitle(roll) || 'Без названия'}{roll.legacyOnly ? <small>История</small> : roll.local && <small>Локально</small>}
            </label>
            <Meter label="Печать рулона" plan={roll.quantity} value={printFact}/>
          </div>;
        })}
      </div> : emptyRolls ? <div className="roll-empty-state">
        <div className="roll-empty-art" aria-hidden="true"/>
        <p>Рулоны ещё не назначены.</p>
        {addRollButton}
        {correctionButton}
      </div> : <p>{row.rolls ? 'Рулоны ещё не назначены.' : 'Список рулонов недоступен в текущем чтении.'}</p>}
      {deletion && <RollDeleteControl key={JSON.stringify([current.id,deletion])}
        roll={current} rowId={row.id} deletion={deletion} blocked={blocked} showUnavailable={stockRoll}
        readOnly={readOnly} onDelete={deleteRoll}/>}
    </>}
    {working && current?.legacyOnly && <p className="quiet">Рулон из истории.</p>}
    {working && !isRoll && !readOnly && supply.status === 'open' && !available &&
      <p className="quiet">Запись по артикулу недоступна. Проверьте строку в таблице.</p>}
    {!emptyRolls && correctionButton}
    {correctingWork && <PrintingCorrection key={JSON.stringify([current?.id,row.workRevision])} row={row} roll={current}
      isRoll={isRoll} blocked={blocked} onSave={correct}/>}
    {available && !adding && !correctingWork && <form onSubmit={save} className="work-form work-record">
      {!isRoll && <div className="work-heading">
        <div className="segments operation-tabs" aria-label="Операция по артикулу">
          {['print','cut'].map(key => <button key={key} type="button" aria-pressed={operation === key}
            onClick={() => selectOperation(key)}>{operationNames[key]}</button>)}
        </div>
      </div>}
      <div className="work-employee">
        {isRoll ? <div className="automatic-employee">
          <span>Печатник</span><strong>{employee || 'Не определён'}</strong>
          <small>{employee ? 'Подставляется автоматически' : 'Проверьте начало названия рулона'}</small>
        </div> : <BoxEmployee employees={employees} value={name} onChange={setName}/>}
      </div>
      <div className="work-fields">
        <label>{unit === 'sheets' ? 'Количество, л.' : 'Количество, шт.'}<input required type="number" min="1" step="1"
          max={maximum ?? undefined} value={quantity} onChange={event => setQuantity(event.target.value)}/></label>
        {xerox && <label>Единица<select value={unit} onChange={event => { setUnit(event.target.value); setQuantity(''); }}>
          <option value="sheets">Листы</option><option value="pieces">Штуки</option>
        </select></label>}
        <button className="outline" type="button" disabled={!maximum} onClick={() => setQuantity(String(maximum))}>Весь остаток</button>
      </div>
      <p className="remaining">{(printWaitingForLayout && layoutIssue) || noWorkMessage || (maximum == null ? 'Доступное количество не подтверждено.' :
        <>Доступно <strong>{showAmount(maximum)}{unit === 'sheets' ? ' л.' : ' шт.'}</strong></>)}</p>
      <button className="primary work-submit" type="submit" disabled={!canSave}>
        {operation === 'cut' ? 'Записать порезку' : 'Записать печать'}{editable ? ' · '+showAmount(Number(quantity))+(unit === 'sheets' ? ' л.' : ' шт.') : ''}
      </button>
    </form>}
    {error && <p className="error" role="alert">{error.message}{error.repairUrl && <> <a href={error.repairUrl}
      target="_blank" rel="noopener noreferrer">Исправить в справочнике</a></>}</p>}
    {info && <p className="success" role="status">{info}</p>}
    <div className="inline-links">
      {records.length > 0 && <details><summary>Локальная история</summary><ul>{records.map(record =>
        <li key={record.id}>{operationNames[record.operation]} {record.rollName ? '· '+record.rollName+' ' : ''}· {record.employee} · {showAmount(record.quantity)} {record.unit === 'sheets' ? 'л.' : 'шт.'}</li>
      )}</ul></details>}
      {row.url && <a href={row.url} target="_blank" rel="noreferrer">Открыть в таблице</a>}
    </div>
  </section>;
}
