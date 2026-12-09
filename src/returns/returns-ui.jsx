import { useEffect, useState } from "react";
import { Plus } from "lucide-react";

const moscow = "Europe/Moscow";
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: moscow, year: "numeric", month: "2-digit", day: "2-digit" });
const clockFormat = new Intl.DateTimeFormat("ru-RU", { timeZone: moscow, hour: "2-digit", minute: "2-digit" });
const numberFormat = new Intl.NumberFormat("ru-RU");

export const deviceKey = "ritm-returns-device";
export const storage = {
  read(key, session = true) {
    try { return (session ? sessionStorage : localStorage).getItem(key); }
    catch { return null; }
  },
  write(key, value, session = true) {
    try {
      const target = session ? sessionStorage : localStorage;
      if (value) target.setItem(key, value);
      else target.removeItem(key);
    } catch { /* The active page still operates without browser storage. */ }
  },
};

export function today() {
  const parts = Object.fromEntries(dayFormat.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function clock(at) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "—" : clockFormat.format(date);
}

export function units(value) {
  return `${numberFormat.format(value)} шт.`;
}

export const sheetLabel = item => item.sheetNumber && item.sheetTotal ? `Лист ${item.sheetNumber} из ${item.sheetTotal}` : "";

export async function returnsApi(path, { body, device, signal } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (device) headers["x-ritm-return-device"] = device;
  let response;
  try {
    response = await fetch(`/api/returns/${path}`, {
      method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", headers, signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (issue) {
    if (issue.name === "AbortError") throw issue;
    throw new Error("Связь с РИТМом прервалась. Проверьте подключение и повторите попытку.");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    const error = new Error(result?.message || "РИТМ не ответил. Проверьте подключение и повторите попытку.");
    error.status = response.status;
    throw error;
  }
  return result;
}

export function ManualEntry({ onSubmit, disabled, resetKey }) {
  const [article, setArticle] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setArticle(""); }, [resetKey]);
  async function submit(event) {
    event.preventDefault();
    if (busy || disabled || !article.trim()) return;
    setBusy(true);
    try {
      if (await onSubmit(article.trim())) setArticle("");
    } finally { setBusy(false); }
  }
  return (
    <form className="rret-manual" onSubmit={submit}>
      <label>
        <span className="rret-sr">Артикул</span>
        <input value={article} onChange={event => setArticle(event.target.value)} placeholder="Артикул вручную"
          maxLength={100} spellCheck={false} autoComplete="off" autoCapitalize="characters" disabled={disabled || busy} />
      </label>
      <button className="rret-button" type="submit" disabled={disabled || busy || !article.trim()}>
        <Plus size={17} /> {busy ? "Добавляю…" : "Добавить"}
      </button>
    </form>
  );
}

export function ReturnsHeader({ phone = false }) {
  return <header className="rret-header">
    {phone ? <span className="rret-brand" aria-label="РИТМ">RITM<span>/</span></span>
      : <a className="rret-brand" href="/" aria-label="Открыть Главный РИТМ">RITM<span>/</span></a>}
    <span className="rret-divider" aria-hidden="true" />
    <h1>{phone ? "Сканер возвратов" : "Возвраты"}</h1>
  </header>;
}
