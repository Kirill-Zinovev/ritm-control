import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Palette } from "lucide-react";
import { Button, Modal, Notice } from "./ui";
import "./mainTheme.css";

const themeKey = "ritm-main-theme";
const themes = {
  light: "Светлая",
  dark: "Тёмная",
  blue: "Синяя",
  warm: "Тёплая",
  plum: "Сливовая",
  contrast: "Контрастная",
} as const;
type Theme = keyof typeof themes;

function savedTheme(): Theme {
  try {
    const stored = localStorage.getItem(themeKey);
    if (stored && Object.hasOwn(themes, stored)) return stored as Theme;
  } catch { /* The browser may block persistent storage. */ }
  return "light";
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

export function MainTheme() {
  const [theme, setTheme] = useState(savedTheme);
  const [preview, setPreview] = useState<Theme | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const wave = useRef<ViewTransition | null>(null);
  const requestedTheme = useRef<Theme | null>(null);
  const current = preview ?? theme;

  useLayoutEffect(() => {
    document.documentElement.dataset.ritmTheme = current;
  }, [current]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === themeKey || event.key === null) setTheme(savedTheme());
    }
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      if (wave.current) {
        wave.current.skipTransition();
        wave.current = null;
        clearWaveStyles();
      }
    };
  }, []);

  function close() {
    if (wave.current) {
      wave.current.skipTransition();
      wave.current = null;
      clearWaveStyles();
    }
    requestedTheme.current = null;
    setOpen(false);
    setPreview(null);
    setError("");
  }

  function chooseTheme(next: Theme, control: HTMLInputElement) {
    requestedTheme.current = next;
    setError("");
    wave.current?.skipTransition();
    if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPreview(next);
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
      if (wave.current === transition && card.isConnected) flushSync(() => setPreview(next));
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

  function save() {
    const selected = requestedTheme.current ?? current;
    try {
      localStorage.setItem(themeKey, selected);
      setTheme(selected);
      close();
    } catch {
      setError("Браузер заблокировал сохранение темы.");
    }
  }

  return <>
    <Button className="main-theme-trigger" type="button" aria-haspopup="dialog" onClick={event => {
      trigger.current = event.currentTarget;
      setOpen(true);
    }}>
      <Palette size={17} aria-hidden="true" /> Тема
    </Button>
    <Modal open={open} onClose={close} title="Тема оформления" className="main-theme-dialog"
      description="Тема сохраняется в этом браузере." onCloseAutoFocus={() => trigger.current?.focus()}>
      <fieldset className="main-theme-grid" aria-label="Выберите тему">
        {(Object.keys(themes) as Theme[]).map(id => <label className="main-theme-choice" key={id}>
          <input type="radio" name="main-theme" checked={current === id} onChange={event => chooseTheme(id, event.currentTarget)} />
          <ThemePreview theme={id} />
          {themes[id]}
        </label>)}
      </fieldset>
      {error && <div role="alert"><Notice tone="warning">{error}</Notice></div>}
      <div className="modal-actions">
        <Button type="button" onClick={close}>Отмена</Button>
        <Button kind="primary" type="button" onClick={save}>Сохранить тему</Button>
      </div>
    </Modal>
  </>;
}
