import React, { useEffect, useState } from 'react';
import { layoutRequest } from './layout-status.mjs';
import './layout-employee-access.css';

const workingRoles = new Set(['designer','reviewer']);
const names = {designer:'Кирилл Хохлов',reviewer:'Константин Быков'};

export function LayoutEmployeeAccess({onRefresh,currentRole,initialOpen = false}) {
  const [session,setSession] = useState(null);
  const [open,setOpen] = useState(initialOpen);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    layoutRequest({view:'employee-session',signal:request.signal}).then(access => {
      if (!request.signal.aborted) setSession(access);
    }).catch(() => { /* The form can retry independently of this check. */ });
    return () => request.abort();
  },[]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const changePin = session?.mustChangePin === true;
    if (changePin && values.get('newPin') !== values.get('confirmPin')) {
      setError('PIN и подтверждение должны совпадать.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const access = changePin
        ? await layoutRequest({view:'employee-change-pin',body:{newPin:values.get('newPin')}})
        : await layoutRequest({view:'employee-sign-in',body:{username:String(values.get('username')).trim(),pin:values.get('pin')}});
      form.reset();
      setSession(changePin ? {...session,mustChangePin:false} : access);
      if (!access.mustChangePin) {
        setOpen(false);
        onRefresh();
      }
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await layoutRequest({view:'employee-sign-out',body:{}});
      setSession(null);
      setOpen(initialOpen);
      onRefresh();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  const personal = workingRoles.has(session?.role);
  const changePin = personal && session.mustChangePin;
  if (!personal && workingRoles.has(currentRole)) return null;

  return <div className={'layout-employee-access'+(initialOpen ? ' inline' : '')}>
    {!initialOpen && !personal && <button className="outline" type="button" aria-expanded={open}
      onClick={() => {setError('');setOpen(value => !value);}}>Войти для работы с макетами</button>}
    {personal && !changePin && <div className="layout-employee-signed">
      <span>{names[session.role]}</span><button className="outline" type="button" disabled={busy}
        onClick={() => void signOut()}>Выйти</button>
    </div>}
    {(changePin || (!personal && (open || initialOpen))) && <form className="layout-employee-form" onSubmit={submit}>
      <strong>{changePin ? 'Задайте личный PIN' : 'Вход дизайнера и проверяющего'}</strong>
      {changePin ? <>
        <label>Новый PIN<input name="newPin" type="password" inputMode="numeric" autoComplete="new-password"
          pattern="[0-9]{8}" maxLength={8} required disabled={busy}/></label>
        <label>Повторите PIN<input name="confirmPin" type="password" inputMode="numeric" autoComplete="new-password"
          pattern="[0-9]{8}" maxLength={8} required disabled={busy}/></label>
      </> : <>
        <label>Логин<input name="username" autoComplete="username" maxLength={40} minLength={3}
          required disabled={busy}/></label>
        <label>Личный PIN<input name="pin" type="password" inputMode="numeric" autoComplete="current-password"
          pattern="[0-9]{8}" maxLength={8} required disabled={busy}/></label>
      </>}
      <div className="layout-employee-actions">
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Проверяем…' : changePin ? 'Сохранить PIN' : 'Войти'}</button>
        {changePin && <button className="outline" type="button" disabled={busy} onClick={() => void signOut()}>Выйти</button>}
        {!changePin && !initialOpen && <button className="outline" type="button" disabled={busy}
          onClick={() => {setError('');setOpen(false);}}>Отмена</button>}
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
    </form>}
    {personal && !changePin && error && <p className="notice error" role="alert">{error}</p>}
  </div>;
}
