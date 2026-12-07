import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { ArrowLeft, ChevronRight, Download, FileSpreadsheet, Plus, RefreshCw, Trash2 } from "lucide-react";
import { dateTime, number } from "../shared/model";
import {
  suggestWbExternalCartons, wbExternalRemainders,
  type WbExternalCarton, type WbExternalCreate, type WbExternalLine, type WbExternalResolvedLine,
  type WbExternalSave, type WbExternalShipment, type WbExternalShipmentSummary,
  WB_EXTERNAL_MAX_QUANTITY,
} from "../shared/wb-external-shipment";
import { CatalogArticleLink } from "./CatalogArticleLink";
import { useDirty, useDraftNavigation } from "./DraftGuard";
import { Button, Dialog, Field, NativeSelect } from "./ui";
import { request } from "./useWorkspace";
import "./wb-external-shipments.css";

const path = "/api/wb/external-shipments";
const errorText = (error: unknown) => error instanceof Error ? error.message : "Не удалось выполнить операцию. Повторите попытку.";
const shipmentPath = (id: string) => `${path}/${encodeURIComponent(id)}`;

function sendShipment(url: string, body: WbExternalCreate | WbExternalSave | { revision: number }) {
  return request<WbExternalShipment>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function WbExternalShipments({ startNew, refreshKey, disabled, onActiveChange }: {
  startNew: number;
  refreshKey: number;
  disabled: boolean;
  onActiveChange: (value: boolean) => void;
}) {
  const [shipments, setShipments] = useState<WbExternalShipmentSummary[]>([]);
  const [stores, setStores] = useState<number[]>([]);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<WbExternalShipment | null>(null);
  const [listing, setListing] = useState(true);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const section = useRef<HTMLElement>(null);
  const keepDraft = useDraftNavigation();
  const active = creating || selected !== null;

  useEffect(() => {
    const abort = new AbortController();
    setListing(true);
    void request<{ shipments: WbExternalShipmentSummary[]; stores: number[] }>(path, { signal: abort.signal })
      .then((result) => {
        setShipments(result.shipments);
        setStores(result.stores);
        setError("");
      })
      .catch((cause) => { if (!abort.signal.aborted) setError(errorText(cause)); })
      .finally(() => { if (!abort.signal.aborted) setListing(false); });
    return () => abort.abort();
  }, [refreshKey]);

  useEffect(() => {
    if (startNew) setCreating(true);
  }, [startNew]);

  useEffect(() => {
    onActiveChange(active);
    if (active) section.current?.focus();
  }, [active, onActiveChange]);

  async function open(id: string) {
    setOpening(true);
    setError("");
    try { setSelected(await request<WbExternalShipment>(shipmentPath(id))); }
    catch (cause) { setError(errorText(cause)); }
    finally { setOpening(false); }
  }

  function record(saved: WbExternalShipment) {
    const { lines, cartons, ...summary } = saved;
    const next = {
      ...summary, lineCount: lines.length, unitCount: lines.reduce((sum, line) => sum + line.qty, 0),
      cartonCount: saved.status === "mapped" ? cartons.filter((carton) => carton.items.length > 0).length : cartons.length,
    };
    setShipments((current) => [next, ...current.filter(({ id }) => id !== saved.id)]);
    setSelected(saved);
    setCreating(false);
  }

  if (!active && !shipments.length && !error) return null;
  return (
    <section className="wb-external" aria-label="Внешние короба WB" ref={section} tabIndex={-1}>
      <header className="wb-external-heading">
        <div>
          {active && <Button className="wb-external-back" disabled={disabled} onClick={() => keepDraft(() => {
            setCreating(false);
            setSelected(null);
          })}><ArrowLeft size={16} aria-hidden="true" />К отгрузкам WB</Button>}
          <h2>{creating ? "Новая подготовка · Внешние короба" : selected?.destination ?? "Внешние короба WB"}</h2>
          {selected && <p className="muted">Внешние короба WB · Магазин {selected.store} · {dateTime(selected.createdAt)} МСК</p>}
        </div>
        {selected && <span className="wb-external-status" data-mapped={selected.status === "mapped"}>
          {selected.status === "mapped" ? "Привязки сохранены" : "Черновик"}
        </span>}
      </header>
      {error && <p className="field-error" role="alert">{error}</p>}
      {creating ? <CreateExternalShipment stores={stores} disabled={disabled || listing} onSaved={record} />
        : selected ? <ExternalShipmentDetails key={selected.id} shipment={selected} disabled={disabled} onSaved={record} />
        : !!shipments.length && (
          <ul className="wb-external-list" aria-label="Сохранённые внешние подготовки">
            {shipments.map((entry) => (
              <li key={entry.id}>
                <button type="button" className="wb-external-summary" disabled={disabled || opening}
                  onClick={() => void open(entry.id)}>
                  <span><strong>{entry.destination}</strong><small>Магазин {entry.store} · {dateTime(entry.createdAt)} МСК</small></span>
                  <span className="wb-external-list-count">{number(entry.unitCount)} шт. · {number(entry.cartonCount)} кор.</span>
                  <span className="wb-external-status" data-mapped={entry.status === "mapped"}>
                    {entry.status === "mapped" ? "Привязки сохранены" : "Черновик"}
                  </span>
                  <ChevronRight size={17} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}

function CreateExternalShipment({ stores, disabled, onSaved }: {
  stores: number[];
  disabled: boolean;
  onSaved: (shipment: WbExternalShipment) => void;
}) {
  const [chosenStore, setChosenStore] = useState("");
  const [destination, setDestination] = useState("");
  const [imported, setImported] = useState<{ fileName: string; lines: WbExternalLine[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef("");
  const fileInput = useRef<HTMLInputElement>(null);
  const store = chosenStore || (stores.length === 1 ? String(stores[0]) : "");
  const writable = !disabled && !busy;
  useDirty(Boolean(chosenStore || destination.trim() || imported));

  async function readProducts(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const { readWbExternalProducts } = await import("./exports/wb-external-excel");
      const lines = await readWbExternalProducts(await file.arrayBuffer());
      requestId.current = "";
      setImported({ fileName: file.name, lines });
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function create() {
    if (!imported || !store || !destination.trim() || !writable) return;
    setBusy(true);
    setError("");
    try {
      requestId.current ||= crypto.randomUUID();
      const shipment = await sendShipment(path, {
        id: requestId.current, store: Number(store), destination: destination.trim(), lines: imported.lines,
      });
      onSaved(shipment);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  return (
    <form className="wb-external-step" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <div className="wb-external-form">
        <NativeSelect label="Магазин WB" disabled={!writable} value={store} required onChange={(event) => {
          requestId.current = "";
          setChosenStore(event.target.value);
        }}>
          <option value="">Выберите магазин</option>
          {stores.map((shop) => <option key={shop} value={shop}>Магазин {shop}</option>)}
        </NativeSelect>
        <Field label="Направление" disabled={!writable} value={destination} maxLength={120} required
          placeholder="Например, Коледино" onChange={(event) => {
            requestId.current = "";
            setDestination(event.target.value);
          }} />
      </div>
      <div className="wb-external-file">
        <FileSpreadsheet size={22} aria-hidden="true" />
        <div>
          <strong>Excel с товарами</strong>
          <p className="muted">Загрузите файл .xlsx с колонками «Артикул» и «Количество».</p>
          {imported && <p className="wb-external-file-name" role="status">{imported.fileName} · {number(imported.lines.length)} арт. · {number(imported.lines.reduce((sum, line) => sum + line.qty, 0))} шт.</p>}
        </div>
        <input ref={fileInput} hidden type="file" aria-label="Excel с артикулами и количеством" accept=".xlsx" onChange={(event) => void readProducts(event)} />
        <Button disabled={!writable} onClick={() => fileInput.current?.click()}>{imported ? "Заменить файл" : "Выбрать Excel"}</Button>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {!stores.length && !disabled && <p className="field-error" role="alert">В справочнике пока нет магазинов WB.</p>}
      <div className="wb-external-actions">
        <Button primary type="submit" disabled={!writable || !store || !destination.trim() || !imported}>
          Подготовить товары
        </Button>
      </div>
    </form>
  );
}

function ExternalShipmentDetails({ shipment, disabled, onSaved }: {
  shipment: WbExternalShipment;
  disabled: boolean;
  onSaved: (shipment: WbExternalShipment) => void;
}) {
  const [cartons, setCartons] = useState(shipment.cartons);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cartonImport, setCartonImport] = useState<{ name: string; cartons: WbExternalCarton[] } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const mapped = shipment.status === "mapped";
  const dirty = !mapped && cartons !== shipment.cartons;
  const waiting = disabled || busy;
  const missingBarcodes = shipment.lines.filter((line) => !line.barcode || line.issue);
  const itemCount = shipment.lines.reduce((sum, line) => sum + line.qty, 0);
  const remainders = wbExternalRemainders(shipment.lines, cartons);
  const differences = [...remainders].filter(([, qty]) => qty !== 0);
  const usedCartons = cartons.filter((carton) => carton.items.length);
  const invalidQuantity = cartons.some((carton) => carton.items.some(({ qty }) =>
    !Number.isSafeInteger(qty) || qty <= 0 || qty > WB_EXTERNAL_MAX_QUANTITY));
  const canConfirm = !invalidQuantity && !differences.length && !missingBarcodes.length && !!usedCartons.length;
  const linesBySku = new Map(shipment.lines.map((line) => [line.sku, line]));
  useDirty(dirty);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function download(kind: "products" | "cargo") {
    const { downloadWbExternalShipment } = await import("./exports/wb-external-excel");
    await downloadWbExternalShipment(shipment, kind);
  }

  function applyCartons(name: string, imported: WbExternalCarton[]) {
    setCartons(imported);
    setCartonImport(null);
    const hasItems = imported.some((carton) => carton.items.length);
    setNotice(hasItems ? `${name} · Состав загружен. Сверьте количество в коробах.`
      : `${name} · Загружены коды коробов. Внесите состав или предложите раскладку по вместимости.`);
  }

  async function importCartons(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    await run(async () => {
      const { readWbExternalCartons } = await import("./exports/wb-external-excel");
      const imported = await readWbExternalCartons(await file.arrayBuffer(), shipment.lines);
      if (cartons.length) setCartonImport({ name: file.name, cartons: imported });
      else applyCartons(file.name, imported);
    });
  }

  async function save(confirm: boolean) {
    await run(async () => {
      const saved = await sendShipment(shipmentPath(shipment.id), { revision: shipment.revision, cartons, confirm });
      setCartons(saved.cartons);
      setConfirming(false);
      onSaved(saved);
      setNotice(confirm ? "Привязки сохранены. Скачайте Excel с составом коробов для загрузки в WB." : "Черновик сохранён.");
    });
  }

  return (
    <div className="wb-external-steps">
      <section className="wb-external-step" aria-label="Товары для WB">
        <div className="wb-external-step-head">
          <div>
            <h3>1. Товары для WB</h3>
            <p className="muted">{number(shipment.lines.length)} арт. · {number(itemCount)} шт. · Баркоды из справочника магазина {shipment.store}</p>
          </div>
          <div className="wb-external-actions">
            {!mapped && <Button disabled={waiting || dirty} title={dirty ? "Сначала сохраните черновик состава" : undefined}
              onClick={() => void run(async () => {
              const next = await sendShipment(shipmentPath(shipment.id) + "/refresh", { revision: shipment.revision });
              setCartons(next.cartons);
              onSaved(next);
              const changed = next.lines.some(({ sku, barcode }) => {
                const previous = linesBySku.get(sku)?.barcode;
                return previous && previous !== barcode;
              });
              setNotice(changed ? "Баркоды изменились. Скачайте новый файл товаров для WB." : "Данные из справочника обновлены.");
            })}><RefreshCw size={16} aria-hidden="true" />Сверить со справочником</Button>}
            <Button primary disabled={waiting || !!missingBarcodes.length} onClick={() => void run(() => download("products"))}>
              <Download size={17} aria-hidden="true" />Скачать товары для WB
            </Button>
          </div>
        </div>
        {!!missingBarcodes.length && <p className="wb-external-warning" role="status">
          Нужно сверить {number(missingBarcodes.length)} арт. Откройте карточку товара, проверьте баркод WB и нажмите «Сверить со справочником».
        </p>}
        <div className="table-scroll wb-external-table" role="region" aria-label="Товары и баркоды WB" tabIndex={0}>
          <table>
            <thead><tr><th scope="col">Артикул</th><th scope="col">Баркод WB</th><th scope="col">Количество</th><th scope="col">Вместимость короба</th></tr></thead>
            <tbody>{shipment.lines.map((line) => (
              <tr key={line.sku}>
                <th scope="row">
                  <CatalogArticleLink sku={line.sku} scope={{ market: "WB", store: String(shipment.store) }} />
                  {line.title && <small className="muted">{line.title}</small>}
                </th>
                <td>{line.issue ? <span className="field-error">{line.issue}</span> : line.barcode ?? "—"}</td>
                <td>{number(line.qty)} шт.</td>
                <td>{line.capacity ? `${number(line.capacity)} шт.` : "—"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </section>

      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="wb-external-notice" role="status">{notice}</p>}

      <section className="wb-external-step" aria-label="Состав коробов WB">
        <div className="wb-external-step-head">
          <div>
            <h3>2. Состав коробов WB</h3>
            <p className="muted">{mapped ? `${number(usedCartons.length)} кор. · ${number(itemCount)} шт.`
              : cartons.length ? `${number(cartons.length)} кодов · ${number(usedCartons.length)} с товарами`
              : "Загрузите Excel с кодами, который вы скачали после создания коробов в WB."}</p>
          </div>
          {!mapped && <div className="wb-external-actions">
            <input ref={fileInput} hidden type="file" aria-label="Excel с кодами коробов WB" accept=".xlsx" onChange={(event) => void importCartons(event)} />
            <Button disabled={waiting || !!missingBarcodes.length} onClick={() => fileInput.current?.click()}>
              <FileSpreadsheet size={17} aria-hidden="true" />{cartons.length ? "Заменить Excel WB" : "Загрузить Excel WB"}
            </Button>
            {cartons.length > usedCartons.length && differences.some(([, qty]) => qty > 0) &&
              <Button disabled={waiting || !!missingBarcodes.length || invalidQuantity} onClick={() => void run(async () => {
              const proposed = suggestWbExternalCartons(shipment.lines, cartons);
              setCartons(proposed);
              setNotice("Раскладка предложена по вместимости из справочника. Если короба уже собраны, внесите фактическое количество.");
            })}>Предложить раскладку</Button>}
          </div>}
        </div>
        {!!cartons.length && <>
          {!mapped && (!!differences.length || invalidQuantity) && <details className="wb-external-warning" open={invalidQuantity || undefined}>
            <summary>{invalidQuantity ? "Проверьте количество во всех добавленных строках" : `Нужно сверить количество по ${number(differences.length)} арт.`}</summary>
            <ul>{differences.map(([sku, qty]) => <li key={sku}><strong>{sku}</strong> · {qty > 0 ? "осталось разложить" : "разложено сверх плана"} {number(Math.abs(qty))} шт.</li>)}</ul>
          </details>}
          <div className="wb-external-cartons">
            {(mapped ? usedCartons : cartons).map((carton) => (
              <CartonContents key={carton.code} carton={carton} lines={shipment.lines} linesBySku={linesBySku}
                mapped={mapped} disabled={waiting} onChange={(items) => {
                  setCartons((current) => current.map((entry) => entry.code === carton.code ? { ...entry, items } : entry));
                  setError("");
                }} />
            ))}
          </div>
          <div className="wb-external-actions">
            {mapped ? <Button primary disabled={waiting} onClick={() => void run(() => download("cargo"))}>
              <Download size={17} aria-hidden="true" />Скачать состав коробов для WB
            </Button> : <>
              <Button disabled={waiting || !dirty || invalidQuantity} onClick={() => void save(false)}>Сохранить черновик</Button>
              <Button primary disabled={waiting || !canConfirm} onClick={() => setConfirming(true)}>Сохранить привязки</Button>
            </>}
          </div>
        </>}
      </section>

      {confirming && <Dialog title="Сохранить привязки коробов" busy={waiting} onClose={() => setConfirming(false)}>
        <div className="stack">
          <p>Проверьте, что состав совпадает с тем, что лежит в коробах. Сохранятся {number(usedCartons.length)} кор. · {number(itemCount)} шт.</p>
          {usedCartons.length !== cartons.length && <p className="muted">Кодов без товаров: {number(cartons.length - usedCartons.length)}. Они исключаются из файла для WB.</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="wb-external-actions">
            <Button disabled={waiting} onClick={() => setConfirming(false)}>Вернуться к составу</Button>
            <Button primary disabled={waiting} onClick={() => void save(true)}>Подтвердить состав</Button>
          </div>
        </div>
      </Dialog>}
      {cartonImport && <Dialog title="Заменить состав коробов" onClose={() => setCartonImport(null)}>
        <div className="stack">
          <p>Список кодов и состав коробов в форме будут заменены данными из файла «{cartonImport.name}».</p>
          <div className="wb-external-actions">
            <Button onClick={() => setCartonImport(null)}>Отмена</Button>
            <Button primary onClick={() => applyCartons(cartonImport.name, cartonImport.cartons)}>Заменить</Button>
          </div>
        </div>
      </Dialog>}
    </div>
  );
}

function CartonContents({ carton, lines, linesBySku, mapped, disabled, onChange }: {
  carton: WbExternalCarton;
  lines: WbExternalResolvedLine[];
  linesBySku: ReadonlyMap<string, WbExternalResolvedLine>;
  mapped: boolean;
  disabled: boolean;
  onChange: (items: WbExternalLine[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const count = carton.items.reduce((sum, item) => sum + item.qty, 0);
  return (
    <details className="wb-external-carton" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><strong>{carton.code}</strong><span>{carton.items.length ? `${number(count)} шт.` : "Пусто"}</span></summary>
      {open && <div className="wb-external-carton-body">
        {!!carton.items.length && <ul>
          {carton.items.map((item) => (
            <li key={item.sku}>
              <span><strong>{item.sku}</strong><small className="muted">{linesBySku.get(item.sku)?.barcode ?? "Баркод не найден"}</small></span>
              {mapped ? <span>{number(item.qty)} шт.</span> : <>
                <input className="field" type="number" min="1" max={WB_EXTERNAL_MAX_QUANTITY} step="1" value={item.qty || ""} disabled={disabled}
                  aria-label={`Количество ${item.sku} в коробе ${carton.code}`} onChange={(event) => {
                    const qty = Number(event.target.value);
                    onChange(carton.items.map((entry) => entry.sku === item.sku ? { ...entry, qty } : entry));
                  }} />
                <Button className="wb-external-remove" disabled={disabled} aria-label={`Убрать ${item.sku} из короба ${carton.code}`}
                  onClick={() => onChange(carton.items.filter(({ sku }) => sku !== item.sku))}><Trash2 size={16} aria-hidden="true" /></Button>
              </>}
            </li>
          ))}
        </ul>}
        {!mapped && carton.items.length < lines.length && <label className="wb-external-add-article">
          <Plus size={16} aria-hidden="true" />
          <select className="field" value="" aria-label={`Добавить артикул в короб ${carton.code}`} disabled={disabled}
            onChange={(event) => {
              const sku = event.target.value;
              if (sku) onChange([...carton.items, { sku, qty: 0 }]);
            }}>
            <option value="">Добавить артикул</option>
            {lines.filter((line) => !carton.items.some(({ sku }) => sku === line.sku)).map((line) => (
              <option key={line.sku} value={line.sku}>{line.sku}{line.title ? ` · ${line.title}` : ""}</option>
            ))}
          </select>
        </label>}
      </div>}
    </details>
  );
}
