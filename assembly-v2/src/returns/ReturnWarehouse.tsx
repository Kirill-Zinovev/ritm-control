import { useState } from "react";
import { Download, Package, Plus, RefreshCw, Trash2 } from "lucide-react";
import { outcomes, returnBoxLabel, type ReturnBox, type ReturnLine } from "../../shared/returns";
import { useReturns } from "./useReturns";
import { Button } from "../ui";
import { ProductPhoto } from "../ProductPhoto";
import "./returns.css";

type ReturnBoxItem = ReturnBox["items"][number];
type BoxActions = {
  onAdd?: (box: ReturnBox, item: ReturnBoxItem) => void;
  onRemove?: (box: ReturnBox, item?: ReturnBoxItem) => void;
  disabled?: boolean;
};

export function BoxContents({ box, onAdd, onRemove, disabled }: { box: ReturnBox } & BoxActions) {
  const addToClosedBox = box.closedAt ? onAdd : undefined;
  return (
    <div className="rv-items">
      {box.items.map((item) => (
        <div key={item.id}>
          <ProductPhoto
            sku={item.sku}
            importId={item.catalogImportId || ""}
            id={item.photoId}
            sourceUrl={item.photoUrl}
          />
          <div>
            <strong>{item.sku}</strong>
            <small>{item.name}</small>
            <small>
              {item.market} · Магазин {item.store}
              {item.barcode && ` · ${item.barcode}`}
            </small>
          </div>
          <b>{item.qty} шт.</b>
          {(addToClosedBox || onRemove) && (
            <div className="rv-item-actions">
              {addToClosedBox && (
                <button
                  type="button"
                  className="rv-add-item"
                  aria-label={`Добавить штуки к ${item.sku} в ${box.label}${item.barcode ? ` · ${item.barcode}` : ""}`}
                  title="Добавить штуки"
                  disabled={disabled}
                  onClick={() => addToClosedBox(box, item)}
                >
                  <Plus size={18} />
                </button>
              )}
              {onRemove && (
                <button
                  type="button"
                  className="rv-remove-item"
                  aria-label={`Удалить ${item.sku} из ${box.label}${item.barcode ? ` · ${item.barcode}` : ""}`}
                  title="Убрать товар из короба"
                  disabled={disabled}
                  onClick={() => onRemove(box, item)}
                >
                  <Trash2 size={18} />
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function Boxes({ boxes, onAdd, onRemove, disabled }: { boxes: ReturnBox[] } & BoxActions) {
  return (
    <>
      {!boxes.length && <p>За эту дату коробов нет.</p>}
      {boxes.map((box) => (
        <details key={box.id} className="rv-box-row">
          <summary>
            <Package size={22} />
            <strong>{box.label}</strong>
            <span>{box.employee}</span>
            <span>
              {box.closedAt
                ? "Закрыт " +
                  new Date(box.closedAt).toLocaleString("ru-RU", {
                    day: "2-digit",
                    month: "2-digit",
                    year: "numeric",
                    timeZone: "Europe/Moscow",
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                : "Открыт"}
            </span>
            <b>{box.qty} шт.</b>
          </summary>
          <BoxContents box={box} onAdd={onAdd} onRemove={onRemove} disabled={disabled} />
          {onRemove && (
            <div className="rv-footer">
              <Button danger disabled={disabled} onClick={() => onRemove(box)}>
                <Trash2 size={18} /> Удалить короб
              </Button>
            </div>
          )}
        </details>
      ))}
    </>
  );
}

export function Productivity({ lines }: { lines: ReturnLine[] }) {
  return (
    <>
      <div className="rv-totals">
        {Object.entries(outcomes).map(([action, title]) => (
          <div key={action}>
            {title}
            <strong>{lines.reduce((sum, row) => sum + (row.action === action ? row.qty : 0), 0)} шт.</strong>
          </div>
        ))}
      </div>
      {lines.map((row, i) => (
        <div className="rv-line" key={i}>
          <strong>{row.sku}</strong>
          <span>{row.employee}</span>
          <span>
            {row.carton ? (row.cartonLabel ?? returnBoxLabel(row.carton)) : outcomes[row.action]}
            {row.missing && " · Нет листов " + row.missing}
          </span>
          <b>{row.qty} шт.</b>
        </div>
      ))}
    </>
  );
}

export default function ReturnWarehouse() {
  const [day, setDay] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const { state, error, refresh } = useReturns(day || "all");
  const boxes = state?.boxes.filter((b) => b.closedAt) ?? [];
  const open = state?.boxes.filter((b) => !b.closedAt) ?? [];
  const chosen = boxes.filter((box) => selected.includes(box.id));
  async function download() {
    setSaving(true);
    setFailure("");
    try {
      const { warehouseWorkbook, downloadWorkbook } = await import("../exports/excel");
      const book = warehouseWorkbook(chosen, new Date().toISOString());
      const labelWidth = Math.max(18, ...chosen.map((box) => box.label.length + 4));
      for (const sheet of ["Складские короба", "Состав"]) {
        book.getWorksheet(sheet)!.getColumn(1).width = labelWidth;
      }
      const info = book.getWorksheet("Параметры")!;
      info.getCell("B5").value = "Возвраты · Закрытые короба по дате закрытия, МСК";
      info.addRow(["Дата закрытия", day || "За всё время"]);
      await downloadWorkbook(book, `Возвраты — короба ВОЗ — ${day || "за всё время"}.xlsx`);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "Не удалось скачать отчёт.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="rv rv-panel">
      <div className="rv-bar">
        <h2>Короба возвратов</h2>
        <Button
          primary={!day}
          onClick={() => {
            setDay("");
            setSelected([]);
          }}
        >
          За всё время
        </Button>
        <label>
          Дата закрытия, МСК{" "}
          <input
            type="date"
            value={day}
            onChange={(e) => {
              setDay(e.target.value);
              setSelected([]);
            }}
          />
        </label>
        <Button onClick={refresh}>
          <RefreshCw size={17} /> Обновить
        </Button>
        <Button primary disabled={!!error || saving || !chosen.length} onClick={download}>
          <Download size={18} />
          Скачать Excel ({chosen.length})
        </Button>
      </div>
      {(error || failure) && <p role="alert">{error || failure}</p>}
      {!state && !error && <p role="status">Загружаем короба…</p>}
      {state && (
        <>
          <p>
            Открыто · {open.length}　Закрыто · {boxes.length}　В закрытых коробах ·{" "}
            {boxes.reduce((sum, b) => sum + b.qty, 0)} шт.
          </p>
          {open.length > 0 && (
            <>
              <h3>Открытые · {open.length}</h3>
              <Boxes boxes={open} />
            </>
          )}
          <h3>Закрытые · {boxes.length}</h3>
          {boxes.length ? (
            <label className="rv-check">
              <input
                type="checkbox"
                checked={chosen.length === boxes.length}
                onChange={(e) => setSelected(e.target.checked ? boxes.map((b) => b.id) : [])}
              />
              Выбрать все · {boxes.length} кор.
            </label>
          ) : (
            <p>Закрытых коробов {day ? "за эту дату " : ""}нет.</p>
          )}
          {boxes.map((box) => (
            <div className="rv-choice" key={box.id}>
              <input
                type="checkbox"
                aria-label={"Выбрать " + box.label}
                checked={selected.includes(box.id)}
                onChange={(e) =>
                  setSelected(e.target.checked ? [...selected, box.id] : selected.filter((id) => id !== box.id))
                }
              />
              <Boxes boxes={[box]} />
            </div>
          ))}
          <details>
            <summary>Выработка {day ? "за день" : "за всё время"}</summary>
            <Productivity lines={state.lines} />
          </details>
        </>
      )}
    </section>
  );
}
