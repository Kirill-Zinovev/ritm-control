import React, { useCallback, useEffect, useState } from 'react';
import { App } from './App.jsx';
import { CutterWorkspace } from './CutterWorkspace.jsx';
import { LayoutWorkspace } from './LayoutWorkspace.jsx';
import { PrintingTheme } from './PrintingTheme.jsx';
import { ReviewerAreaMenu } from './ReviewerAreaMenu.jsx';
import { isPrintingDepartment, printingDepartments, printingPinDigits, printingPinLength } from './printing-departments.mjs';
import { readPrintingJobLink } from './printing-job-link.mjs';

const accessUrl = '/api/printing-access';
const accessChangeKey = 'ritm-printing-session-change';
const maxTimeout = 2 ** 31 - 1;

function notifyOtherTabs() {
  try { localStorage.setItem(accessChangeKey,crypto.randomUUID()); } catch { /* The next request checks the session. */ }
}

async function requestAccess(payload, signal) {
  const response = await fetch(accessUrl,payload ? {
    method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  } : {signal});
  const value = await response.json().catch(() => null);
  if (!response.ok || !value) throw Object.assign(new Error(value?.message || 'Сервер входа недоступен.'),{status:response.status});
  return value;
}

function PinField({label,name,initial = false, autoFocus = false}) {
  return <label>{label}<input type="password" name={name} inputMode="numeric" autoComplete={initial ? 'new-password' : 'current-password'}
    autoFocus={autoFocus} required minLength={printingPinLength} maxLength={printingPinLength} pattern={printingPinDigits} title="Четыре цифры"/></label>;
}

function PinSignIn({label,onSubmit,busy,error}) {
  return <form className="access-form" onSubmit={onSubmit}>
    <fieldset disabled={busy}>
      <PinField name="pin" label={label}/>
      <button className="primary" type="submit">{busy ? 'Проверяем…' : 'Войти'}</button>
    </fieldset>
    {error && <p className="notice error" role="alert">{error}</p>}
  </form>;
}

export function PrintingAccess() {
  const section = window.location.pathname.replace(/^\/|\/$/g,'');
  const layouts = section === 'layouts';
  const department = isPrintingDepartment(section) ? section : null;
  const [access,setAccess] = useState(null);
  const [busy,setBusy] = useState(false);
  const [switching,setSwitching] = useState(false);
  const [error,setError] = useState('');
  const [workspaceError,setWorkspaceError] = useState('');
  const [reload,setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    requestAccess(null,controller.signal).then(setAccess).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  },[reload,layouts]);

  useEffect(() => {
    function sync(event) {
      if (event.type === 'pageshow' ? event.persisted : event.key === accessChangeKey) setReload(value => value+1);
    }
    window.addEventListener('storage',sync);
    window.addEventListener('pageshow',sync);
    return () => {
      window.removeEventListener('storage',sync);
      window.removeEventListener('pageshow',sync);
    };
  },[]);

  const expire = useCallback(() => {
    setAccess(current => ({...current,department:null,role:null,reviewerSetupRequired:false,expiresAt:null}));
    setError('Сеанс завершён. Введите PIN ещё раз.');
  },[]);

  const reviewer = access?.role === 'reviewer';
  const expiresAt = reviewer || access?.reviewerSetupRequired || access?.department === department ? access?.expiresAt : null;
  useEffect(() => {
    if (!expiresAt) return;
    let timer;
    function checkExpiry() {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) expire();
      else timer = setTimeout(checkExpiry,Math.min(remaining,maxTimeout));
    }
    checkExpiry();
    return () => clearTimeout(timer);
  },[expiresAt,expire]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    setError('');
    let payload = {action:'login',department:layouts ? 'box' : department,pin:values.get('pin'),
      ...(layouts && {entry:'layouts'})};
    if (!layouts && !access.configured) {
      const roll = values.get('roll');
      const box = values.get('box');
      if (roll !== values.get('roll-confirm') || box !== values.get('box-confirm')) {
        setError('PIN и подтверждение должны совпадать для каждого участка.');
        return;
      }
      if (roll === box) {
        setError('Для рулонов и бокса нужны разные PIN.');
        return;
      }
      payload = {action:'setup',roll,box};
    }
    setBusy(true);
    try {
      const result = await requestAccess(payload);
      form.reset();
      setAccess(result);
      notifyOtherTabs();
      if (layouts) setReload(value => value+1);
    } catch (failure) {
      if (failure.status === 409) setReload(value => value+1);
      if (payload.action === 'login') form.reset();
      setError(failure.message || 'Не удалось выполнить вход.');
    } finally { setBusy(false); }
  }

  async function setReviewerPin(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const pin = values.get('pin');
    const confirmPin = values.get('confirmPin');
    if (pin !== confirmPin) {
      setError('PIN и подтверждение должны совпадать.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await requestAccess({action:'set-reviewer-pin',pin,confirmPin});
      if (result.role !== 'reviewer' || result.department !== 'box') throw new Error('Вход проверяющего не подтверждён.');
      form.reset();
      setAccess(result);
      notifyOtherTabs();
    } catch (failure) {
      if (failure.status === 401) expire();
      else if (failure.status === 409) setReload(value => value+1);
      setError(failure.message);
    } finally { setBusy(false); }
  }

  async function switchReviewerArea(area) {
    const target = area === 'layouts' ? 'box' : area;
    if (busy || switching || (area === section && access.department === target)) return;
    setSwitching(true);
    setWorkspaceError('');
    try {
      const result = await requestAccess({action:'switch',department:target});
      if (result.role !== 'reviewer' || result.department !== target) throw new Error('Переход на участок не подтверждён.');
      notifyOtherTabs();
      if (area === section && (area === 'box' || area === 'roll')) {
        setAccess(result);
        setSwitching(false);
      } else {
        window.location.assign(area === 'layouts' ? '/layouts?entry=printing' : '/'+area);
      }
    } catch (failure) {
      if (failure.status === 401) expire();
      else if (failure.status === 403) setReload(value => value+1);
      setWorkspaceError(failure.message);
      setSwitching(false);
    }
  }

  async function logout() {
    if (busy || switching) return;
    setBusy(true);
    setWorkspaceError('');
    try {
      await requestAccess({action:'logout'});
      notifyOtherTabs();
      window.location.assign('/');
    } catch (failure) {
      setWorkspaceError(failure.message || 'Не удалось выйти. Повторите попытку.');
      setBusy(false);
    }
  }

  const themeControl = <PrintingTheme/>;
  const activeArea = layouts && access?.department === 'box' ? 'layouts' : access?.department;
  const areaControl = reviewer ? disabled => <ReviewerAreaMenu currentArea={activeArea}
    onSwitch={switchReviewerArea} disabled={disabled || switching}/> : undefined;
  if (access?.reviewerSetupRequired) return <main className="access-screen">
    <div className="access-heading"><div className="brand"><b>RITM /</b> Печать</div>{themeControl}</div>
    <h1>Задайте PIN проверяющего</h1>
    <p className="quiet">Этот PIN будет использоваться для следующих входов в Бокс.</p>
    {section === 'box' ? <form className="access-form" onSubmit={setReviewerPin}>
      <fieldset disabled={busy}>
        <PinField name="pin" label="Новый PIN" initial autoFocus/>
        <PinField name="confirmPin" label="Повторите PIN" initial/>
        <button className="primary" type="submit">{busy ? 'Сохраняем…' : 'Сохранить PIN и войти'}</button>
      </fieldset>
    </form> : <nav className="access-choices"><a className="outline" href="/box">Продолжить в Боксе</a></nav>}
    {error && <p className="notice error" role="alert">{error}</p>}
  </main>;
  if (layouts && (!reviewer || access.department === 'box')) return <LayoutWorkspace themeControl={themeControl} accessRevision={reload}
    areaControl={areaControl} onLogout={reviewer ? logout : undefined} loggingOut={busy} switchingArea={switching}
    accessError={workspaceError}
    boxSignIn={<PinSignIn label="PIN Бокса" onSubmit={submit} busy={busy} error={error}/>}/>;
  if (department && access?.department === department && (department !== 'cutter' || access.cutterConfigured)) {
    const Workspace = department === 'cutter' ? CutterWorkspace : App;
    const params = new URLSearchParams(window.location.search);
    const initialStock = params.get('stock') === '1';
    return <Workspace key={department} department={department} onSessionExpired={expire} onLogout={logout}
      loggingOut={busy} accessError={workspaceError} themeControl={themeControl} initialStock={initialStock}
      initialJobLink={department === 'cutter' ? null : readPrintingJobLink(params)}
      areaControl={areaControl} switchingArea={switching}/>;
  }

  return <main className="access-screen">
    <div className="access-heading"><div className="brand"><b>RITM /</b> Печать</div>{themeControl}{areaControl?.(busy)}
      {reviewer && <button className="link" type="button" disabled={busy || switching} onClick={logout}>Выйти</button>}
    </div>
    {!access ? <>
      <h1>Вход в печать</h1>
      {!error && <p role="status">Проверяем настройки входа…</p>}
      {error && <button className="outline" type="button" onClick={() => { setError('');setReload(value => value+1); }}>Повторить</button>}
    </> : !access.configured ? <>
      <h1>Настройте вход</h1>
      <p className="quiet">Задайте отдельный PIN из четырёх цифр для каждого участка.</p>
      <form className="access-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          {['roll','box'].map(key => <section key={key} aria-labelledby={'pin-'+key}>
            <h2 id={'pin-'+key}>{printingDepartments[key]}</h2>
            <div className="pin-pair">
              <PinField name={key} label="Новый PIN" initial/>
              <PinField name={key+'-confirm'} label="Повторите PIN" initial/>
            </div>
          </section>)}
          <button className="primary" type="submit">{busy ? 'Сохраняем…' : 'Сохранить PIN'}</button>
        </fieldset>
      </form>
    </> : reviewer && (layouts || (department && access.department !== department)) ? <>
      <h1>{layouts ? 'Макеты' : printingDepartments[department]}</h1>
      <button className="primary" type="button" disabled={switching} onClick={() => switchReviewerArea(section)}>Открыть участок</button>
    </> : department ? <>
      <a className="access-back" href="/">К выбору участка</a>
      <h1>{printingDepartments[department]}</h1>
      {department === 'cutter' && !access.cutterConfigured ?
        <p className="notice">Вход резчика откроется после настройки отдельного PIN.</p> :
        <PinSignIn label={department === 'cutter' ? 'PIN резчика' : 'PIN участка'} busy={busy} onSubmit={submit}/>}
    </> : <>
      <h1>Выберите участок</h1>
      <nav className="access-choices" aria-label="Вход по участкам">
        {Object.entries(printingDepartments).map(([key,label]) => <a className="outline" key={key} href={'/'+key}>{label}</a>)}
        <a className="outline" href="/layouts?entry=printing">Макеты</a>
      </nav>
    </>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {workspaceError && <p className="notice error" role="alert">{workspaceError}</p>}
  </main>;
}
