import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

const themeKey = 'ritm-printing-theme';
const themes = {
  light: 'Светлая',
  dark: 'Тёмная',
  blue: 'Синяя',
  warm: 'Тёплая',
  plum: 'Сливовая',
  contrast: 'Контрастная',
};

function savedTheme() {
  try {
    const stored = localStorage.getItem(themeKey);
    if (Object.hasOwn(themes, stored)) return stored;
  } catch { /* The browser may block persistent storage. */ }
  return 'light';
}

function ThemePreview({theme}) {
  return <span className="theme-preview" data-palette={theme} aria-hidden="true">
    <span className="theme-preview-header"/>
    <span className="theme-preview-sidebar"/>
    <span className="theme-preview-content"><i/><i/><i/></span>
  </span>;
}

export function PrintingTheme({configured, requestAccess}) {
  const [theme, setTheme] = useState(savedTheme);
  const [preview, setPreview] = useState(null);
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const pending = useRef(null);
  const wave = useRef(null);
  const requestedTheme = useRef(null);
  const heading = useRef(null);
  const titleId = useId();
  const current = preview ?? theme;

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = current === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.printingTheme = current;
  }, [current]);

  useEffect(() => {
    function sync(event) {
      if (event.key === themeKey || event.key == null) setTheme(savedTheme());
    }
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      pending.current?.abort();
      wave.current?.skipTransition();
    };
  }, []);

  useLayoutEffect(() => {
    if (unlocked) heading.current?.focus();
  }, [unlocked]);

  function resetPanel() {
    pending.current?.abort();
    pending.current = null;
    wave.current?.skipTransition();
    requestedTheme.current = null;
    setBusy(false);
    setUnlocked(false);
    setPreview(null);
    setError('');
  }

  function chooseTheme(next, control) {
    requestedTheme.current = next;
    setError('');
    wave.current?.skipTransition();
    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setPreview(next);
      return;
    }

    const bounds = (control.parentElement ?? control).getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    const viewport = document.documentElement;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    viewport.style.setProperty('--theme-wave-origin', `${x}px ${y}px`);
    viewport.style.setProperty('--theme-wave-radius', `${Math.ceil(radius)}px`);
    viewport.dataset.themeWave = '';

    const transition = document.startViewTransition(() => {
      if (wave.current === transition && dialog.current?.open) flushSync(() => setPreview(next));
    });
    wave.current = transition;
    function clearWave() {
      if (wave.current !== transition) return;
      wave.current = null;
      delete viewport.dataset.themeWave;
      viewport.style.removeProperty('--theme-wave-origin');
      viewport.style.removeProperty('--theme-wave-radius');
    }
    transition.ready.catch(() => { /* Keep the theme when the browser skips the animation. */ });
    transition.finished.then(clearWave, clearWave);
  }

  async function unlock(event) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const pin = new FormData(form).get('pin');
    const control = form.elements.namedItem('pin');
    const controller = new AbortController();
    pending.current = controller;
    form.reset();
    setError('');
    setBusy(true);
    try {
      const result = await requestAccess({action: 'theme', pin}, controller.signal);
      if (!controller.signal.aborted && result.themeAllowed === true) setUnlocked(true);
      else if (!controller.signal.aborted) setError('Не удалось открыть настройки темы.');
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
        control?.focus();
      }
    }
  }

  function save() {
    const selected = requestedTheme.current ?? current;
    try {
      localStorage.setItem(themeKey, selected);
      setTheme(selected);
      setPreview(null);
      dialog.current?.close();
    } catch {
      setError('Браузер заблокировал сохранение темы.');
    }
  }

  if (configured !== true) return <button className="outline theme-toggle" type="button" aria-pressed={theme === 'dark'}
    disabled={configured == null} onClick={() => {
      const next = theme === 'dark' ? 'light' : 'dark';
      setTheme(next);
      try { localStorage.setItem(themeKey, next); } catch { /* Keep the current tab's theme. */ }
    }}>
    <span className="theme-symbol" aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>
    {theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
  </button>;

  return <>
    <button className="outline theme-toggle" type="button" aria-haspopup="dialog" onClick={() => dialog.current.showModal()}>Тема</button>
    <dialog className="printing-theme-panel" aria-labelledby={titleId} ref={dialog} onClose={resetPanel}>
      <header className="printing-theme-heading">
        <h2 id={titleId} ref={heading} tabIndex={-1}>Тема оформления</h2>
        <button className="link" aria-label="Закрыть настройки темы" type="button" onClick={() => dialog.current.close()}>×</button>
      </header>
      {unlocked ? <>
        <p className="quiet">Тема сохраняется в этом браузере.</p>
        <fieldset className="printing-theme-grid">
          <legend className="sr-only">Выберите тему</legend>
          {Object.entries(themes).map(([id, name]) => <label className="printing-theme-choice" key={id}>
            <input type="radio" name="printing-theme" checked={current === id} onChange={event => chooseTheme(id, event.currentTarget)}/>
            <ThemePreview theme={id}/>
            <span>{name}</span>
          </label>)}
        </fieldset>
        <div className="printing-theme-actions">
          <button type="button" className="primary" onClick={save}>Сохранить тему</button>
          <button type="button" className="outline" onClick={() => dialog.current.close()}>Отмена</button>
        </div>
      </> : <form className="access-form printing-theme-sign-in" onSubmit={unlock}>
        <label>PIN для настройки темы<input autoFocus type="password" name="pin" inputMode="numeric"
          autoComplete="current-password" required minLength={5} maxLength={5} pattern="[0-9]{5}" readOnly={busy}/></label>
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Проверяем…' : 'Открыть настройки'}</button>
      </form>}
      {error && <p className="notice error" role="alert">{error}</p>}
    </dialog>
  </>;
}
