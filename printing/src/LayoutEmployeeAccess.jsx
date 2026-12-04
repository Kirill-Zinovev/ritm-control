import React, { useEffect, useId, useRef, useState } from 'react';
import { layoutRequest } from './layout-status.mjs';
import { printingPinDigits, printingPinLength } from './printing-departments.mjs';
import './layout-employee-access.css';

export function LayoutEmployeeAccess({onRefresh,currentRole,inline = false,onCancel}) {
  const [designer,setDesigner] = useState(false);
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const formId = useId();
  const sessionRequest = useRef(null);

  useEffect(() => {
    const request = new AbortController();
    sessionRequest.current = request;
    layoutRequest({view:'employee-session',signal:request.signal}).then(access => {
      if (!request.signal.aborted) setDesigner(access.role === 'designer');
    }).catch(() => { /* The form can retry independently of this check. */ });
    return () => request.abort();
  },[]);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const pin = new FormData(form).get('pin');
    sessionRequest.current?.abort();
    setBusy(true);
    setError('');
    try {
      const access = await layoutRequest({view:'employee-sign-in',body:{pin}});
      if (access.role !== 'designer') throw new Error('Вход дизайнера не подтверждён.');
      form.reset();
      setDesigner(true);
      setOpen(false);
      onRefresh('designer');
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  async function signOut() {
    if (busy) return;
    sessionRequest.current?.abort();
    setBusy(true);
    setError('');
    try {
      await layoutRequest({view:'employee-sign-out',body:{}});
      setDesigner(false);
      setOpen(false);
      onRefresh();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  if (!designer && currentRole === 'designer') return null;

  return <div className={'layout-employee-access'+(inline ? ' inline' : '')}>
    {designer ? <div className="layout-employee-signed">
      <span>Кирилл Хохлов</span><button className="outline" type="button" disabled={busy}
        onClick={() => void signOut()}>Выйти</button>
    </div> : !inline && <button className="outline" type="button" aria-expanded={open} aria-controls={open ? formId : undefined}
      disabled={busy} onClick={() => {setError('');setOpen(value => !value);}}>Вход дизайнера</button>}
    {!designer && (open || inline) && <form id={formId} className="layout-employee-form" aria-label="Вход дизайнера" onSubmit={submit}>
      <label>PIN дизайнера<input name="pin" type="password" inputMode="numeric" autoComplete="off" autoFocus
        pattern={printingPinDigits} minLength={printingPinLength} maxLength={printingPinLength}
        title="Четыре цифры" required disabled={busy}/></label>
      <div className="layout-employee-actions">
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Проверяем…' : 'Войти'}</button>
        <button className="outline" type="button" disabled={busy}
          onClick={() => {setError('');setOpen(false);onCancel?.();}}>Отмена</button>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
    </form>}
    {designer && error && <p className="notice error" role="alert">{error}</p>}
  </div>;
}
