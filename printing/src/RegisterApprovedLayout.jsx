import React, { useEffect, useState } from 'react';

const MAX_MULTIPLE = 10_000_000;
const CUSTOM_CODE = 'other';
const unitLabels = {roll:'Рулонная печать',xerox:'Xerox'};
const api = '/api/printing-layouts';
const printCode = /^[A-Z0-9._ -]{1,40}$/u;
const canonical = value => value.normalize('NFC').trim().toLocaleUpperCase('ru-RU');

function CatalogPhoto({article}) {
  const [status,setStatus] = useState('loading');
  const url = api + '?' + new URLSearchParams({view:'photo',article});
  const description = {loading:'Ищем фото…',ready:'Фото из справочника',missing:'Нет фото в справочнике'};

  return <div className="layout-register-photo">
    {status === 'missing'
      ? <span className="photo missing">Нет фото</span>
      : <img className="photo" alt="" src={url} referrerPolicy="no-referrer"
        onLoad={() => setStatus('ready')} onError={() => setStatus('missing')}/>}
    <div><h3>{article}</h3><span className="quiet" role="status">{description[status]}</span></div>
  </div>;
}

export function RegisterApprovedLayout({options,isValidArticle,busy,onSave,onCancel}) {
  const [article,setArticle] = useState('');
  const [extension,setExtension] = useState('');
  const [customExtension,setCustomExtension] = useState('');
  const [manualUnit,setManualUnit] = useState('');
  const [multiple,setMultiple] = useState('');
  const [photoArticle,setPhotoArticle] = useState('');
  const [route,setRoute] = useState(null);
  const [retry,setRetry] = useState(0);
  const [error,setError] = useState('');
  const exact = canonical(article);
  const valid = isValidArticle(exact);

  useEffect(() => {
    if (!valid) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      setPhotoArticle(exact);
      setRoute(null);
      try {
        const query = new URLSearchParams({view:'register-options',article:exact});
        const response = await fetch(api + '?' + query,{cache:'no-store',signal:request.signal});
        const data = await response.json();
        if (!response.ok || !data?.ok || !Array.isArray(data.options)) throw new Error('Проверка расширений недоступна.');
        if (!request.signal.aborted) setRoute({article:exact,options:data.options});
      } catch {
        if (!request.signal.aborted) setRoute({article:exact,error:true});
      }
    },250);
    return () => { clearTimeout(timer);request.abort(); };
  },[exact,retry,valid]);

  const currentRoute = route?.article === exact ? route : null;
  const codes = new Map([...options,...(currentRoute?.options || [])].map(option => [option.extension,option.unit]));
  const code = extension === CUSTOM_CODE ? canonical(customExtension) : extension;
  const validCode = printCode.test(code);
  const automatic = codes.get(code);
  const xeroxCode = code === 'X';
  const unit = xeroxCode ? 'xerox' : manualUnit || (Object.hasOwn(unitLabels,automatic) ? automatic : '');
  const amount = Number(multiple);
  const canSave = valid && validCode && Boolean(unit) && Number.isSafeInteger(amount) && amount >= 1 && amount <= MAX_MULTIPLE;

  function changeArticle(value) {
    if (canonical(value) !== exact) {
      setManualUnit('');
      setMultiple('');
      setPhotoArticle('');
      setRoute(null);
    }
    setArticle(value);
    setError('');
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || !canSave) return;
    setError('');
    try {
      await onSave({article:exact,extension:code,...(unit === 'xerox' ? {xeroxMultiple:amount} : {rollMultiple:amount})});
    } catch (failure) { setError(failure.message); }
  }

  return <form className="layout-register" aria-labelledby="layout-register-title" onSubmit={submit}>
    <h2 id="layout-register-title">Добавить готовый макет</h2>
    <fieldset disabled={busy}>
      <label>Артикул<input autoFocus autoComplete="off" spellCheck={false} required maxLength={140}
        value={article} onChange={event => changeArticle(event.target.value)} aria-invalid={Boolean(exact) && !valid}/></label>
      {exact && !valid && <small className="error">Проверьте написание артикула.</small>}
      {valid && photoArticle === exact && <CatalogPhoto key={exact} article={exact}/>}
      <div className="layout-register-fields">
        <label>Расширение печати<select aria-label="Расширение печати" required value={extension} onChange={event => {
          setExtension(event.target.value); setCustomExtension(''); setManualUnit(''); setMultiple(''); setError('');
        }}>
          <option value="">Выберите расширение</option>
          {[...codes.keys()].map(option => <option key={option} value={option}>{option}</option>)}
          <option value={CUSTOM_CODE}>Другой код</option>
        </select></label>
        {extension === CUSTOM_CODE && <label>Код расширения<input autoComplete="off" spellCheck={false} required maxLength={40}
          value={customExtension} aria-invalid={Boolean(customExtension) && !validCode} onChange={event => {
            setCustomExtension(event.target.value);setManualUnit('');setMultiple('');setError('');
          }}/></label>}
        <label>Кратность для<select aria-label="Кратность для" required value={unit} onChange={event => {
          setManualUnit(event.target.value);setMultiple('');setError('');
        }}>
          <option value="">Выберите участок</option>
          {Object.entries(unitLabels).map(([code,label]) => <option key={code} value={code} disabled={xeroxCode && code !== 'xerox'}>{label}</option>)}
        </select></label>
        <label>Кратность
          <input type="number" step="1" min="1" max={MAX_MULTIPLE} required disabled={!unit}
            value={multiple} onChange={event => { setMultiple(event.target.value); setError(''); }}/>
        </label>
      </div>
      {extension === CUSTOM_CODE && customExtension && !validCode && <small className="error">Проверьте код расширения печати.</small>}
      {currentRoute?.error && <p className="notice error" role="alert">Справочник недоступен. Выберите участок вручную.{' '}
        <button className="link" type="button" onClick={() => setRetry(value => value + 1)}>Повторить</button>
      </p>}
      <div className="layout-create-actions">
        <button className="primary" type="submit" disabled={!canSave}>{busy ? 'Добавляем…' : 'Добавить макет'}</button>
        <button className="outline" type="button" onClick={onCancel}>Отмена</button>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
    </fieldset>
  </form>;
}
