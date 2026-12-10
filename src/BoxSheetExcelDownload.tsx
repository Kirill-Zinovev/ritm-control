import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { DownloadSimple } from "./icons";
import { Button } from "./ui";
import { readBoxSheetExport, type BoxSheetDateRange } from "./boxSheetExportData";

const moscowDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
});

export function BoxSheetExcelDownload({ initialRange }: { initialRange: BoxSheetDateRange }) {
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState(initialRange);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const today = moscowDay.format(new Date());
  useEffect(() => () => request.current?.abort(), []);

  async function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    try {
      const entries = await readBoxSheetExport(range, controller.signal);
      const { downloadBoxSheetExcel } = await import("./boxSheetExcel");
      if (controller.signal.aborted) return;
      await downloadBoxSheetExcel(entries, range.from, range.to);
      if (!controller.signal.aborted) {
        setOpen(false);
        requestAnimationFrame(() => trigger.current?.focus());
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(error instanceof Error && error.name === "Error" ? error.message :
          "Не удалось скачать отчёт. Повторите выгрузку.");
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function toggle() {
    if (!open) setRange(initialRange);
    setError("");
    setOpen(!open);
  }

  return <>
    <button ref={trigger} type="button" className="button secondary" disabled={pending}
      aria-controls={formId} aria-expanded={open} onClick={toggle}>
      <DownloadSimple size={16} aria-hidden /> Скачать Excel
    </button>
    <form id={formId} className="box-fbs-export-form" hidden={!open}
      aria-label="Период для Excel" aria-busy={pending} onSubmit={download}>
      <label>Начало периода
        <input type="date" value={range.from} max={today} required disabled={pending}
          onChange={event => { setRange({ ...range, from: event.target.value }); setError(""); }} />
      </label>
      <label>Конец периода
        <input type="date" value={range.to} min={range.from} max={today} required disabled={pending}
          onChange={event => { setRange({ ...range, to: event.target.value }); setError(""); }} />
      </label>
      <Button kind="primary" type="submit" disabled={pending}>
        {pending ? "Готовим Excel…" : "Скачать Excel"}
      </Button>
      {error && <p role="alert">{error}</p>}
    </form>
  </>;
}
