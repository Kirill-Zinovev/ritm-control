import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Palette } from "lucide-react";
import { Button, Modal, Notice } from "./ui";
import "./mainTheme.css";
import "./mainWallpaper.css";
import "./arsenalTheme.css";

const themeKey = "ritm-main-theme";
const wallpaperKey = "ritm-main-wallpaper";
const themes = {
  light: "Светлая",
  dark: "Тёмная",
  blue: "Синяя",
  warm: "Тёплая",
  plum: "Сливовая",
  contrast: "Контрастная",
  "dark-graphite": "Графитовая",
  "dark-pine": "Тёмная хвоя",
  "dark-plum": "Тёмная слива",
  "dark-copper": "Тёмная медь",
  arsenal: "Арсенал",
} as const;
const wallpapers = {
  none: "Без дополнительного фона",
  botanical: "Ботаника",
  architecture: "Архитектура",
  kraft: "Крафт",
  "sea-map": "Морская карта",
  aurora: "Северное сияние",
  graphite: "Графит",
  "copper-night": "Медная ночь",
  "night-city": "Ночной город",
} as const;
type Theme = keyof typeof themes;
type Wallpaper = keyof typeof wallpapers;
type Appearance = { theme: Theme; wallpaper: Wallpaper };
const wallpaperThemes = {
  botanical: "warm",
  architecture: "blue",
  kraft: "warm",
  "sea-map": "blue",
  aurora: "dark-pine",
  graphite: "dark-graphite",
  "copper-night": "dark-copper",
  "night-city": "dark-plum",
} satisfies Record<Exclude<Wallpaper, "none">, Theme>;
const tabOverrides: Partial<Appearance> = {};

const wallpaperUrl = (id: Exclude<Wallpaper, "none">) => `/theme-wallpapers/${id}.webp`;

function savedPreference<Id extends string>(key: string, choices: Record<Id, string>, fallback: Id): Id {
  try {
    const stored = localStorage.getItem(key);
    if (stored && Object.hasOwn(choices, stored)) return stored as Id;
  } catch { /* The browser may block persistent storage. */ }
  return fallback;
}

function savedAppearance(): Appearance {
  return {
    theme: savedPreference(themeKey, themes, "light"),
    wallpaper: savedPreference(wallpaperKey, wallpapers, "none"),
    ...tabOverrides,
  };
}

function ThemePreview({ theme }: { theme: Theme }) {
  return <span className="main-theme-preview" data-palette={theme} aria-hidden="true">
    <span className="main-theme-preview-sidebar" />
    <span className="main-theme-preview-charts"><i /><i /><i /></span>
  </span>;
}

function clearWaveStyles() {
  const root = document.documentElement;
  delete root.dataset.ritmThemeWave;
  root.style.removeProperty("--ritm-theme-wave-origin");
  root.style.removeProperty("--ritm-theme-wave-radius");
}

function stopWave(wave: RefObject<ViewTransition | null>) {
  if (!wave.current) return;
  wave.current.skipTransition();
  wave.current = null;
  clearWaveStyles();
}

export function MainTheme() {
  const [appearance, setAppearance] = useState(savedAppearance);
  const requested = useRef(appearance);
  const [section, setSection] = useState<"color" | "wallpaper">("color");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const wave = useRef<ViewTransition | null>(null);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.ritmTheme = appearance.wallpaper === "none" ? appearance.theme : wallpaperThemes[appearance.wallpaper];
    if (appearance.wallpaper === "none") {
      delete root.dataset.ritmWallpaper;
      root.style.removeProperty("--ritm-theme-wallpaper");
    } else {
      root.dataset.ritmWallpaper = appearance.wallpaper;
      root.style.setProperty("--ritm-theme-wallpaper", `url("${wallpaperUrl(appearance.wallpaper)}")`);
    }
  }, [appearance]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== themeKey && event.key !== wallpaperKey && event.key !== null) return;
      stopWave(wave);
      const saved = savedAppearance();
      requested.current = saved;
      setAppearance(saved);
    }
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      stopWave(wave);
    };
  }, []);

  function close() {
    stopWave(wave);
    setAppearance(requested.current);
    setOpen(false);
    setError("");
  }

  function choose(next: Appearance, control: HTMLInputElement) {
    requested.current = next;
    try {
      localStorage.setItem(themeKey, next.theme);
      localStorage.setItem(wallpaperKey, next.wallpaper);
      delete tabOverrides.theme;
      delete tabOverrides.wallpaper;
      setError("");
    } catch {
      Object.assign(tabOverrides, next);
      setError("Браузер заблокировал сохранение. Выбор действует до закрытия страницы.");
    }
    stopWave(wave);
    if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setAppearance(next);
      return;
    }
    const card = control.closest("label") ?? control;
    const bounds = card.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    const root = document.documentElement;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.style.setProperty("--ritm-theme-wave-origin", `${x}px ${y}px`);
    root.style.setProperty("--ritm-theme-wave-radius", `${Math.ceil(radius)}px`);
    root.dataset.ritmThemeWave = "";

    const transition = document.startViewTransition(() => {
      if (wave.current === transition) flushSync(() => setAppearance(next));
    });
    wave.current = transition;
    function clearWave() {
      if (wave.current !== transition) return;
      wave.current = null;
      clearWaveStyles();
    }
    void transition.ready.catch(() => { /* Keep the palette if the browser skipped motion. */ });
    void transition.finished.then(clearWave, clearWave);
  }

  return <>
    <Button className="main-theme-trigger" type="button" aria-haspopup="dialog" onClick={event => {
      trigger.current = event.currentTarget;
      setOpen(true);
    }}>
      <Palette size={17} aria-hidden="true" /> Тема
    </Button>
    <Modal open={open} onClose={close} title="Тема оформления" className="main-theme-dialog"
      description="Выбор применяется сразу и сохраняется в этом браузере." onCloseAutoFocus={() => trigger.current?.focus()}>
      <div className="segments main-theme-sections" role="group" aria-label="Настройки оформления">
        <button type="button" className={section === "color" ? "selected" : undefined} aria-pressed={section === "color"}
          onClick={() => setSection("color")}>Цвет</button>
        <button type="button" className={section === "wallpaper" ? "selected" : undefined} aria-pressed={section === "wallpaper"}
          onClick={() => setSection("wallpaper")}>Фон</button>
      </div>
      {section === "color" ? <fieldset className="main-theme-grid" aria-label="Выберите тему">
        {(Object.keys(themes) as Theme[]).map(id => <label className="main-theme-choice" key={id}>
          <input type="radio" name="main-theme" checked={appearance.wallpaper === "none" && appearance.theme === id}
            onChange={event => choose({ theme: id, wallpaper: "none" }, event.currentTarget)} />
          <ThemePreview theme={id} />
          {themes[id]}
        </label>)}
      </fieldset> : <fieldset className="main-theme-grid" aria-label="Выберите фон">
        {(Object.keys(wallpapers) as Wallpaper[]).map(id => <label className="main-theme-choice" key={id}>
          <input type="radio" name="main-wallpaper" checked={appearance.wallpaper === id}
            onChange={event => choose({ ...requested.current, wallpaper: id }, event.currentTarget)} />
          {id === "none" ? <ThemePreview theme={appearance.theme} /> : <img alt="" className="main-theme-wallpaper-preview"
            src={wallpaperUrl(id)} loading="lazy" decoding="async" />}
          {wallpapers[id]}
        </label>)}
      </fieldset>}
      {error && <div role="alert"><Notice tone="warning">{error}</Notice></div>}
    </Modal>
  </>;
}
