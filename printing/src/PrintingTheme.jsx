import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

const storageKeys = { theme: 'ritm-printing-theme', wallpaper: 'ritm-printing-wallpaper' };
const themes = {
  light: 'Светлая',
  dark: 'Тёмная',
  blue: 'Синяя',
  warm: 'Тёплая',
  plum: 'Сливовая',
  contrast: 'Контрастная',
  'dark-graphite': 'Графитовая',
  'dark-pine': 'Тёмная хвоя',
  'dark-plum': 'Тёмная слива',
  'dark-copper': 'Тёмная медь',
};
const wallpapers = {
  none: 'Без дополнительного фона',
  botanical: 'Ботаника',
  architecture: 'Архитектура',
  kraft: 'Крафт',
  'sea-map': 'Морская карта',
  aurora: 'Северное сияние',
  graphite: 'Графит',
  'copper-night': 'Медная ночь',
  'night-city': 'Ночной город',
};
const darkWallpapers = new Set(['aurora', 'graphite', 'copper-night', 'night-city']);
const wallpaperImage = id => `url("/theme-wallpapers/${id}.webp")`;
const tabOverrides = {};

function savedAppearance() {
  try {
    const theme = localStorage.getItem(storageKeys.theme);
    const wallpaper = localStorage.getItem(storageKeys.wallpaper);
    return {
      theme: Object.hasOwn(themes, theme) ? theme : 'light',
      wallpaper: Object.hasOwn(wallpapers, wallpaper) ? wallpaper : 'none',
      ...tabOverrides,
    };
  } catch { /* The browser may block persistent storage. */ }
  return { theme: 'light', wallpaper: 'none', ...tabOverrides };
}

function ThemePreview({theme}) {
  return <span className="theme-preview" data-palette={theme} aria-hidden="true">
    <span className="theme-preview-header"/>
    <span className="theme-preview-sidebar"/>
    <span className="theme-preview-content"><i/><i/><i/></span>
  </span>;
}

export function PrintingTheme() {
  const [appearance, setAppearance] = useState(savedAppearance);
  const [section, setSection] = useState('theme');
  const [error, setError] = useState('');
  const dialog = useRef(null);
  const requested = useRef(appearance);
  const wave = useRef(null);
  const heading = useRef(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const root = document.documentElement;
    const dark = appearance.wallpaper === 'none'
      ? appearance.theme.startsWith('dark')
      : darkWallpapers.has(appearance.wallpaper);
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.printingTheme = appearance.theme;
    if (appearance.wallpaper === 'none') {
      delete root.dataset.printingWallpaper;
      root.style.removeProperty('--printing-wallpaper-image');
    } else {
      root.dataset.printingWallpaper = appearance.wallpaper;
      root.style.setProperty('--printing-wallpaper-image', wallpaperImage(appearance.wallpaper));
    }
  }, [appearance]);

  useEffect(() => {
    function sync(event) {
      if (event.key != null && !Object.values(storageKeys).includes(event.key)) return;
      const next = savedAppearance();
      requested.current = next;
      wave.current?.skipTransition();
      setAppearance(next);
    }
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('storage', sync);
      wave.current?.skipTransition();
    };
  }, []);

  function openPanel() {
    dialog.current.showModal();
    heading.current.focus();
  }

  function chooseAppearance(key, value, control) {
    const changes = key === 'theme' && requested.current.wallpaper !== 'none'
      ? { theme: value, wallpaper: 'none' }
      : { [key]: value };
    const next = { ...requested.current, ...changes };
    requested.current = next;
    setError('');
    for (const [setting, choice] of Object.entries(changes)) {
      try {
        localStorage.setItem(storageKeys[setting], choice);
        delete tabOverrides[setting];
      } catch {
        tabOverrides[setting] = choice;
        setError('Не удалось сохранить оформление в этом браузере.');
      }
    }

    wave.current?.skipTransition();
    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAppearance(next);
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
      if (wave.current === transition && requested.current === next) flushSync(() => setAppearance(next));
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

  const choices = section === 'theme' ? themes : wallpapers;
  return <>
    <button className="outline theme-toggle" type="button" aria-haspopup="dialog" onClick={openPanel}>Тема</button>
    <dialog className="printing-theme-panel" aria-labelledby={titleId} ref={dialog}>
      <header className="printing-theme-heading">
        <h2 id={titleId} ref={heading} tabIndex={-1}>Тема оформления</h2>
        <button className="link" aria-label="Закрыть настройки темы" type="button" onClick={() => dialog.current.close()}>×</button>
      </header>
      <div className="printing-theme-tabs" role="group" aria-label="Раздел оформления">
        <button className="outline" type="button" aria-pressed={section === 'theme'} onClick={() => setSection('theme')}>Цвета</button>
        <button className="outline" type="button" aria-pressed={section === 'wallpaper'} onClick={() => setSection('wallpaper')}>Фоны</button>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="printing-theme-options">
        <fieldset className={`printing-theme-grid ${section === 'wallpaper' ? 'printing-wallpaper-grid' : ''}`}>
          <legend className="sr-only">{section === 'theme' ? 'Выберите цветовую тему' : 'Выберите фон'}</legend>
          {Object.entries(choices).map(([id, name]) => <label className="printing-theme-choice" key={id}>
            <input type="radio" name={`printing-${section}`}
              checked={appearance[section] === id && (section === 'wallpaper' || appearance.wallpaper === 'none')}
              onChange={event => chooseAppearance(section, id, event.currentTarget)}/>
            {section === 'theme' ? <ThemePreview theme={id}/> :
              <span className="theme-wallpaper-preview" data-wallpaper={id} aria-hidden="true"
                style={id === 'none' ? undefined : { backgroundImage: wallpaperImage(id) }}/>}
            <span>{name}</span>
          </label>)}
        </fieldset>
      </div>
    </dialog>
  </>;
}
