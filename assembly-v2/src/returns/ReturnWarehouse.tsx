import { MarketProduct } from "./MarketProduct";
import { Fragment, useState } from "react";
import { CalendarDays, CheckCircle2, ChevronDown, Download, Layers, Package, Plus, RefreshCw, Trash2, UserRound } from "lucide-react";
import { outcomes, returnBoxLabel, returnEmployees, type ReturnBox, type ReturnLine, type ReturnState } from "../../shared/returns";
import { countLabel, number } from "../../shared/model";
import { warehouseReceiptScope } from "../../shared/warehouse";
import { useReturns } from "./useReturns";
import { Button, Empty, Field, NativeSelect, Pagination, Search } from "../ui";
import { WarehouseCompositionPreview, WarehouseOverview, WarehousePageCheck } from "../WarehouseOverview";
import { catalogRequest } from "../catalog-client";
import { ReturnNumberExport, downloadReturnBoxes, returnBoxDisplayName } from "./ReturnNumberExport";
import { ProductPhoto } from "../ProductPhoto";
import "./returns.css";

const returnClosedDate = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Moscow",
  hour: "2-digit", minute: "2-digit",
});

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
        <div key={item.id} data-rv-market={item.market}>
          <ProductPhoto
            sku={item.sku}
            importId={item.catalogImportId || ""}
            id={item.photoId}
            sourceUrl={item.photoUrl}
          />
          <MarketProduct product={item} />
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

export function Boxes({ boxes, day, onDayChange, onRefresh, loading, onAdd, onRemove, disabled }: {
  boxes: ReturnBox[];
  day: string;
  onDayChange: (day: string) => void;
  onRefresh: () => void;
  loading: boolean;
} & BoxActions) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | "open" | "closed">("all");
  const [selection, setSelection] = useState<string>();
  const needle = searchKey(query);
  const matching = boxes.filter(box => !needle || [returnBoxDisplayName(box), box.label, box.id]
    .some(value => searchKey(value).includes(needle)));
  const visible = matching.filter(box => status === "all" || box.state === status);
  const current = visible.find(box => box.id === selection) ?? visible[0];

  return (
    <section className="rv-my-boxes" aria-label="Мои короба">
      <div className="rv-my-boxes-toolbar">
        <Search label="Номер или название короба" value={query} onChange={setQuery} />
        <Field label="Дата закрытия, МСК" type="date" value={day}
          onChange={event => { if (event.target.value) onDayChange(event.target.value); }} />
        <div className="rv-my-boxes-filters" role="group" aria-label="Статус короба">
          {([['all', 'Все'], ['open', 'Открытые'], ['closed', 'Закрытые']] as const).map(([value, title]) => {
            const count = value === 'all' ? matching.length : matching.filter(box => box.state === value).length;
            return <Button key={value} primary={status === value} aria-pressed={status === value}
              onClick={() => setStatus(value)}>{title} <span>{count}</span></Button>;
          })}
        </div>
        <Button onClick={onRefresh} disabled={loading}><RefreshCw size={17} /> Обновить</Button>
      </div>
      <div className="rv-my-boxes-layout">
        <aside className="rv-panel rv-my-box-list" aria-label="Список коробов">
          <div className="rv-my-box-list-heading"><h2>Короба</h2><span>{visible.length}</span></div>
          {loading ? <p role="status">Загружаем короба…</p> : !visible.length ? (
            <Empty title={query || status !== "all" ? "Коробов по фильтру нет" : "За эту дату коробов нет"}>
              {(query || status !== "all") && <Button onClick={() => { setQuery(""); setStatus("all"); }}>Сбросить фильтры</Button>}
            </Empty>
          ) : visible.map(box => (
            <button type="button" className="rv-my-box-option" key={box.id}
              aria-pressed={current?.id === box.id} onClick={() => setSelection(box.id)}>
              <img src="/carton-desk.png" alt="" />
              <span className="rv-my-box-copy">
                <strong>{returnBoxDisplayName(box)}</strong>
                <small>{box.closedAt ? returnClosedDate.format(new Date(box.closedAt)) : box.employee}</small>
                <small>{number(box.qty)} шт. · {box.itemCount} поз.</small>
              </span>
              <span className="rv-my-box-status" data-state={box.state}>{box.closedAt ? "Закрыт" : "Открыт"}</span>
            </button>
          ))}
        </aside>
        <section className="rv-panel rv-my-box-details" aria-label="Выбранный короб">
          {current ? <>
            <div className="rv-my-box-title">
              <h2>{returnBoxDisplayName(current)}</h2>
              <span className="rv-my-box-status" data-state={current.state}>
                {current.closedAt ? <><CheckCircle2 size={16}/> Закрыт</> : <><Package size={16}/> Открыт</>}
              </span>
            </div>
            <div className="rv-my-box-overview">
              <img src="/carton-desk.png" alt="" />
              <div className="rv-my-box-metrics">
                <div><UserRound size={23}/><span><small>Сотрудник</small><strong>{current.employee}</strong></span></div>
                <div><CalendarDays size={23}/><span><small>Дата закрытия, МСК</small><strong>{current.closedAt ? returnClosedDate.format(new Date(current.closedAt)) : "—"}</strong></span></div>
                <div><Package size={23}/><span><small>Изделий в коробе</small><strong>{number(current.qty)} шт. · {current.itemCount} поз.</strong></span></div>
              </div>
            </div>
            <div className="rv-my-box-content-heading"><h3><Layers size={23} /> Состав короба</h3></div>
            {current.items.length ? <>
              <div className="rv-my-box-content-labels"><span>Товар</span><span>Количество</span>{(onAdd || onRemove) && <span>Действие</span>}</div>
              <BoxContents box={current} onAdd={onAdd} onRemove={onRemove} disabled={disabled} />
            </> : <p className="muted">Короб пуст.</p>}
            {onRemove && <div className="rv-footer"><Button danger disabled={disabled} onClick={() => onRemove(current)}>
              <Trash2 size={18} /> Удалить короб
            </Button></div>}
          </> : <Empty title="Выберите короб" />}
        </section>
      </div>
    </section>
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

const returnPageSize = 10;
const searchKey = (value: string) => value.trim().normalize("NFC").toLocaleLowerCase("ru-RU");

export default function ReturnWarehouse() {
  const [day, setDay] = useState("");
  const [query, setQuery] = useState("");
  const [market, setMarket] = useState("");
  const [employee, setEmployee] = useState("");
  const [status, setStatus] = useState("");
  const [selected, setSelected] = useState(() => new Set<string>());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [exportByNumber, setExportByNumber] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const { state, error, refresh } = useReturns(day || "all");
  const needle = searchKey(query);
  const filtered = Boolean(day || needle || market || employee || status);
  function filterBoxes(boxes: readonly ReturnBox[]) {
    return boxes.filter(box =>
      (!employee || box.employee === employee) &&
      (!status || box.state === status) &&
      (!market || box.items.some(item => warehouseReceiptScope(item, box).market === market)) &&
      (!needle || [box.label, returnBoxDisplayName(box), ...box.items.flatMap(item => [item.sku, item.name])]
        .some(value => searchKey(value).includes(needle))),
    ).sort((a, b) => Number(a.state === "closed") - Number(b.state === "closed"));
  }
  const visible = filterBoxes(state?.boxes ?? []);
  const chosen = visible.filter(box => selected.has(box.id));
  const openCount = visible.filter(box => box.state === "open").length;
  const closedQty = visible.filter(box => box.state === "closed").reduce((sum, box) => sum + box.qty, 0);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / returnPageSize) - 1));
  const pageBoxes = visible.slice(currentPage * returnPageSize, (currentPage + 1) * returnPageSize);
  const loading = !state && !error;

  function resetList() {
    setSelected(new Set());
    setExpanded(null);
    setPage(0);
    setFailure("");
  }

  function clearFilters() {
    setDay(""); setQuery(""); setMarket(""); setEmployee(""); setStatus("");
    resetList();
  }

  async function download(ids?: string[]) {
    if (saving || error || !state) return;
    setSaving(true);
    setFailure("");
    try {
      const fresh = await catalogRequest<ReturnState>("/api/returns?" + new URLSearchParams({ day: day || "all" }));
      const available = filterBoxes(fresh.boxes);
      const byId = new Map(available.map(box => [box.id, box]));
      const boxes = ids ? ids.map(id => byId.get(id)) : available;
      if (boxes.some(box => !box)) throw new Error("Состав списка изменился. Обновите короба и повторите выгрузку.");
      const confirmed = boxes.filter((box): box is ReturnBox => !!box);
      if (!confirmed.length) throw new Error("Коробов для выгрузки нет.");
      await downloadReturnBoxes(confirmed, day);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "Не удалось скачать отчёт.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="warehouse-stock-view warehouse-returns" aria-label="Учёт коробов возвратов">
      <WarehouseOverview title="Короба возвратов" metrics={[
        { label: filtered ? "Коробов по фильтрам" : "Коробов возвратов", value: state ? visible.length : null },
        { label: "Изделий в коробах", value: state ? visible.reduce((sum, box) => sum + box.qty, 0) : null },
        { label: "Открытых коробов", value: state ? openCount : null },
      ]} actions={<>
        <Button onClick={refresh} disabled={loading || saving}><RefreshCw size={17} /> Обновить</Button>
        <Button onClick={() => setExportByNumber(true)} disabled={saving}>Скачать по номерам</Button>
        <Button disabled={saving || loading || !!error || !visible.length} onClick={() => void download()}>
          <Download size={17} />
          {saving ? "Готовим Excel…" : filtered ? "Скачать короба по фильтру" : "Скачать все короба"}
        </Button>
      </>} />
      <div className="tools warehouse-filters">
        <Search label="Артикул, название или номер короба" value={query} onChange={value => {
          setQuery(value); resetList();
        }} />
        <NativeSelect label="Маркетплейс возврата" value={market} onChange={e => { setMarket(e.target.value); resetList(); }}>
          <option value="">Все маркетплейсы</option><option value="WB">WB</option><option value="OZON">OZON</option>
        </NativeSelect>
        <NativeSelect label="Сотрудник" value={employee} onChange={e => { setEmployee(e.target.value); resetList(); }}>
          <option value="">Все сотрудники</option>
          {returnEmployees.map(person => <option key={person}>{person}</option>)}
        </NativeSelect>
        <NativeSelect label="Статус короба" value={status} onChange={e => { setStatus(e.target.value); resetList(); }}>
          <option value="">Открытые и закрытые</option><option value="open">Открытые</option><option value="closed">Закрытые</option>
        </NativeSelect>
        <Field label="Дата закрытия, МСК" type="date" value={day} onChange={e => { setDay(e.target.value); resetList(); }} />
      </div>
      {(error || failure) && <p className="form-error" role="alert">{error || failure}</p>}
      {loading && <p role="status">Загружаем короба…</p>}
      {state && !error && <>
        <div className="warehouse-filter-result return-warehouse-filter-result">
          <span>{day ? "Дата закрытия: " + day.split("-").reverse().join(".") : "За всё время"} · Закрыто {visible.length - openCount} · {number(closedQty)} шт. в закрытых коробах</span>
          <div className="actions">
            {day && <button className="text-action" type="button" onClick={() => { setDay(""); resetList(); }}>За всё время</button>}
            {filtered && <button className="text-action" type="button" onClick={clearFilters}>Сбросить фильтры</button>}
          </div>
        </div>
        {visible.length ? <>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Короба возвратов">
            <table className="warehouse-table stock-inventory-table">
              <thead><tr>
                <th scope="col"><WarehousePageCheck rows={pageBoxes} selected={selected} onChange={setSelected} /></th>
                <th scope="col">Короб</th>
                <th scope="col">Маркетплейс / магазин</th>
                <th scope="col">Сотрудник</th>
                <th scope="col">Статус</th>
                <th scope="col">Состав</th>
                <th scope="col">Изделий</th>
                <th scope="col">Действие</th>
              </tr></thead>
              <tbody>
                {pageBoxes.map(box => {
                  const isExpanded = expanded === box.id;
                  const toggleDetails = () => setExpanded(isExpanded ? null : box.id);
                  return <Fragment key={box.id}>
                    <tr data-return-box-id={box.id} className={selected.has(box.id) ? "is-selected" : undefined}>
                      <td><input type="checkbox" aria-label={"Выбрать короб " + returnBoxDisplayName(box) + ", номер " + box.id} checked={selected.has(box.id)}
                        onChange={event => {
                          const checked = event.target.checked;
                          setSelected(previous => {
                            const next = new Set(previous);
                            if (checked) next.add(box.id);
                            else next.delete(box.id);
                            return next;
                          });
                        }} /></td>
                      <td><button className="text-action carton-select" type="button" aria-expanded={isExpanded} onClick={toggleDetails}>
                        <ChevronDown size={16} aria-hidden="true" />{returnBoxDisplayName(box)}
                      </button></td>
                      <td>{box.mixed ? <strong>Смешанный короб</strong> : <><strong>{box.market}</strong><small>Магазин {box.store}</small></>}</td>
                      <td>{box.employee}</td>
                      <td><span className="stock-inventory-status" data-state={box.state}>{box.closedAt ? "Закрыт" : "Открыт"}</span>
                        {box.closedAt && <small>{returnClosedDate.format(new Date(box.closedAt))} МСК</small>}</td>
                      <td><WarehouseCompositionPreview items={box.items} total={box.itemCount} /></td>
                      <td className="numeric"><strong>{number(box.qty)}</strong></td>
                      <td><Button aria-expanded={isExpanded} onClick={toggleDetails}>{isExpanded ? "Свернуть" : "Состав"}</Button></td>
                    </tr>
                    {isExpanded && <tr className="stock-inventory-expanded"><td colSpan={8}><div className="rv return-warehouse-contents"><BoxContents box={box} /></div></td></tr>}
                  </Fragment>;
                })}
              </tbody>
            </table>
          </div>
          <Pagination page={currentPage} total={visible.length} size={returnPageSize} onChange={setPage} />
        </> : <Empty title={filtered ? "Коробов по фильтрам нет" : "Коробов возвратов пока нет"}>
          {filtered && <Button onClick={clearFilters}>Сбросить фильтры</Button>}
        </Empty>}
        {chosen.length > 0 && <div className="selection-bar">
          <div className="warehouse-selected"><strong>Выбрано {countLabel(chosen.length, ["короб", "короба", "коробов"])}</strong>
            <span>{number(chosen.reduce((sum, box) => sum + box.qty, 0))} шт.</span></div>
          <div className="actions">
            <Button className="warehouse-clear-selection" disabled={saving} onClick={() => setSelected(new Set())}>Снять выбор</Button>
            <Button primary disabled={saving} onClick={() => void download(chosen.map(box => box.id))}>
              <Download size={17} /> Скачать выбранные
            </Button>
          </div>
        </div>}
        <details className="return-warehouse-productivity">
          <summary>Выработка {day ? "за день" : "за всё время"}</summary>
          <div className="rv"><Productivity lines={state.lines} /></div>
        </details>
      </>}
      {exportByNumber && <ReturnNumberExport onClose={() => setExportByNumber(false)} />}
    </section>
  );
}
