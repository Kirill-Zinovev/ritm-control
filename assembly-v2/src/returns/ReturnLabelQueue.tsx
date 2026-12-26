import { useState } from "react";
import { Download, PackageCheck, Printer, X } from "lucide-react";
import { moscowDay, type ReturnBoxTarget } from "../../shared/returns";
import { downloadPdf } from "../exports/download-pdf";
import { MarketProduct } from "./MarketProduct";
import { Button } from "../ui";
import type { QueuedReturnLabel } from "./return-label-queue";
import { printReturnLabels } from "./return-label-output";

export function ReturnLabelQueue({
  entries,
  onChange,
  disabled, target, closedTargets, onAccept, blocked,
}: {
  entries: QueuedReturnLabel[];
  onChange: (entries: QueuedReturnLabel[]) => void;
  disabled: boolean;
  blocked: boolean;
  target: string;
  closedTargets: ReturnBoxTarget[];
  onAccept: (rows: QueuedReturnLabel[], closed?: ReturnBoxTarget) => void;
}) {
  const [exporting, setExporting] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>();
  const chosen = entries.filter((row) => row.selected);
  const selectedCopies = chosen.reduce((total, row) => total + row.copies, 0);
  const [destination, setDestination] = useState("");
  const closed = closedTargets.find((box) => box.id === destination);
  const unavailable = Boolean(destination && !closed);
  const locked = exporting || printing || disabled;

  async function print() {
    setPrinting(true);
    setFeedback(undefined);
    try {
      await printReturnLabels(chosen);
      setFeedback({ error: false, message: `Открыто окно печати · ${selectedCopies} шт.` });
    } catch (e) {
      setFeedback({ error: true, message: e instanceof Error ? e.message : "Не удалось подготовить этикетки к печати." });
    } finally {
      setPrinting(false);
    }
  }

  async function download() {
    setExporting(true);
    setFeedback(undefined);
    try {
      const { buildReturnLabelsPdf } = await import("../exports/return-labels");
      const pdf = await buildReturnLabelsPdf(chosen);
      downloadPdf(pdf, `Возвраты — Этикетки — ${moscowDay()}.pdf`);
      setFeedback({ error: false, message: `PDF подготовлен · ${selectedCopies} шт.` });
    } catch (e) {
      setFeedback({ error: true, message: e instanceof Error ? e.message : "Не удалось собрать PDF этикеток." });
    } finally {
      setExporting(false);
    }
  }

  function update(value: QueuedReturnLabel[]) {
    setFeedback(undefined);
    onChange(value);
  }

  return (
    <section className="rv-panel rv-label-queue" aria-label="Список этикеток">
      <h2>Список этикеток</h2>
      <div className="rv-bar rv-label-selection">
        <label className="rv-check">
          <input
            type="checkbox"
            checked={chosen.length === entries.length}
            disabled={locked}
            ref={(element) => { if (element) element.indeterminate = chosen.length > 0 && chosen.length < entries.length; }}
            onChange={(e) => update(entries.map((row) => ({ ...row, selected: e.target.checked })))}
          />
          Выделить все
        </label>
        <span>Выбрано {selectedCopies} шт.</span>
      </div>
      <ul className="rv-label-entries">
        {entries.map((row) => (
          <li key={row.id} data-rv-market={row.product.market}>
            <label className="rv-check">
              <input
                type="checkbox"
                aria-label={`Выбрать ${row.product.sku}, ${row.product.market}, магазин ${row.product.store}, ${row.product.barcode}`}
                checked={row.selected}
                disabled={locked}
                onChange={(e) => update(entries.map((item) => item.id === row.id ? { ...item, selected: e.target.checked } : item))}
              />
              <MarketProduct product={row.product} />
            </label>
            <b>{row.copies} шт.</b>
            <button
              type="button"
              aria-label={`Убрать ${row.product.sku} из списка этикеток`}
              title="Убрать из списка"
              disabled={locked}
              onClick={() => update(entries.filter((item) => item.id !== row.id))}
            >
              <X size={18} />
            </button>
          </li>
        ))}
      </ul>
      <label className="rv-label-target">
        Короб для выбранных товаров
        <select value={destination} disabled={locked || blocked} onChange={(e) => setDestination(e.target.value)}>
          <option value="">{target}</option>
          {unavailable && <option disabled value={destination}>Короб недоступен</option>}
          {closedTargets.map((box) => (
            <option key={box.id} value={box.id}>
              {box.label} · закрыт {new Date(box.closedAt!).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" })}
            </option>
          ))}
        </select>
      </label>
      {closed && <small>После добавления короб останется закрытым.</small>}
      <div className="rv-footer">
        <Button primary disabled={locked || blocked || unavailable || !chosen.length}
          onClick={() => onAccept(chosen, closed)}>
          <PackageCheck size={18} /> Добавить в короб · {selectedCopies} шт.
        </Button>
        <Button disabled={locked || !chosen.length} onClick={() => void print()}>
          <Printer size={18} />{printing ? "Готовим печать…" : `Печать ШК · ${selectedCopies} шт.`}
        </Button>
        <Button disabled={locked || !chosen.length} onClick={() => void download()}>
          <Download size={18} />
          {exporting ? "Собираем PDF…" : "Скачать выбранные этикетки"}
        </Button>
        <Button disabled={locked || !chosen.length} onClick={() => update(entries.filter((row) => !row.selected))}>
          Убрать выбранные
        </Button>
      </div>
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
    </section>
  );
}
