import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { ArrowLeft, ChevronRight, Download, FileSpreadsheet, Package, Plus, RefreshCw, Trash2 } from "lucide-react";
import { dateTime, number, type Market } from "../shared/model";
import { ozonExternalTemplateLimit, ozonExternalTemplateType, ozonTemplateCartonScope } from "../shared/ozon-external-template";
import {
  suggestOzonExternalCartons, suggestWbExternalCartons, wbExternalRemainders,
  type WbExternalCarton, type WbExternalCreate, type WbExternalLine, type WbExternalResolvedLine,
  type WbExternalSave, type WbExternalShipment, type WbExternalShipmentSummary,
  OZON_PLACEMENT_ZONES, WB_EXTERNAL_MAX_QUANTITY,
} from "../shared/wb-external-shipment";
import { CatalogArticleLink } from "./CatalogArticleLink";
import { useDirty, useDraftNavigation } from "./DraftGuard";
import { Button, Dialog, Empty, Field, NativeSelect } from "./ui";
import { request } from "./useWorkspace";
import "./wb-external-shipments.css";

const errorText = (error: unknown) => error instanceof Error ? error.message : "Не удалось выполнить операцию. Повторите попытку.";

interface CartonImport {
  name: string;
  cartons: WbExternalCarton[];
  template?: ArrayBuffer;
}

type ExternalStep = "products" | "cartons";

function sendShipment(url: string, body: WbExternalCreate | WbExternalSave | { revision: number }) {
  return request<WbExternalShipment>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function fetchShipmentTemplate(path: string, options?: { method: "HEAD"; signal: AbortSignal }) {
  return fetch(`${path}/template`, {
    cache: "no-store",
    ...options,
    signal: options?.signal ?? AbortSignal.timeout(22000),
  });
}

async function templateError(response: Response, fallback: string) {
  const result = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  return new Error(result?.error ?? result?.message ?? fallback);
}

async function attachShipmentTemplate(path: string, revision: number, buffer: ArrayBuffer) {
  const response = await fetch(`${path}/template?revision=${revision}`, {
    method: "PUT", headers: { "content-type": ozonExternalTemplateType }, body: buffer,
    signal: AbortSignal.timeout(22000),
  });
  if (!response.ok) throw await templateError(response, "Не удалось сохранить шаблон Ozon. Повторите попытку.");
}

export function ExternalShipments({ market, startNew, refreshKey, disabled, showEmpty, onActiveChange }: {
  market: Market;
  startNew: number;
  refreshKey: number;
  disabled: boolean;
  showEmpty: boolean;
  onActiveChange: (value: boolean) => void;
}) {
  const isOzon = market === "OZON";
  const name = isOzon ? "Ozon" : "WB";
  const path = `/api/${isOzon ? "ozon" : "wb"}/external-shipments`;
  const [shipments, setShipments] = useState<WbExternalShipmentSummary[]>([]);
  const [stores, setStores] = useState<number[]>([]);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<WbExternalShipment | null>(null);
  const [selectedStep, setSelectedStep] = useState<ExternalStep | null>(null);
  const [listing, setListing] = useState(true);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [toRemove, setToRemove] = useState<WbExternalShipmentSummary | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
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
  }, [path, refreshKey]);

  useEffect(() => {
    if (startNew) setCreating(true);
  }, [startNew]);

  useEffect(() => {
    onActiveChange(active);
    if (!active) return;
    const target = selectedStep && section.current?.querySelector<HTMLElement>(`[data-external-step="${selectedStep}"]`);
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    } else section.current?.focus();
  }, [active, onActiveChange, selectedStep]);

  async function open(id: string, step: ExternalStep | null = null) {
    setOpening(true);
    setError("");
    try {
      const shipment = await request<WbExternalShipment>(`${path}/${encodeURIComponent(id)}`);
      setSelectedStep(step);
      setSelected(shipment);
    }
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

  async function remove() {
    if (!toRemove || removing) return;
    setRemoving(true);
    setRemoveError("");
    try {
      await request<{ id: string }>(`${path}/${encodeURIComponent(toRemove.id)}/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: toRemove.revision }),
      });
      setShipments((current) => current.filter(({ id }) => id !== toRemove.id));
      setToRemove(null);
      setError("");
    } catch (cause) { setRemoveError(errorText(cause)); }
    finally { setRemoving(false); }
  }

  if (!active && !shipments.length && !error) {
    return showEmpty && !listing ? <Empty title="Пока нет отгрузок WB">
      Начните новую подготовку для внешних коробов или коробов из РИТМа.
    </Empty> : null;
  }
  if (!isOzon && !active) return <section className="wb-external-dashboard" aria-label="Внешние короба WB">
    {error && <p className="field-error" role="alert">{error}</p>}
    {shipments.length > 0 && <WbExternalOverview shipments={shipments} disabled={disabled || opening || listing}
      onOpen={(id, step) => void open(id, step)} onRemove={(entry) => {
        setRemoveError("");
        setToRemove(entry);
      }} />}
    {toRemove && <Dialog title="Удалить подготовку WB?" busy={removing} onClose={() => setToRemove(null)}>
      <div className="stack">
        <p><strong>{toRemove.destination}</strong> · Магазин {toRemove.store} · {number(toRemove.unitCount)} шт.</p>
        <p>Подготовка исчезнет из списка отгрузок WB.{toRemove.status === "mapped" && " Сохранённые ШК останутся закреплены за её коробами."}</p>
        {removeError && <p className="field-error" role="alert">{removeError}</p>}
        <div className="actions">
          <Button disabled={removing} onClick={() => setToRemove(null)}>Назад</Button>
          <Button danger disabled={removing} onClick={() => void remove()}>Удалить подготовку</Button>
        </div>
      </div>
    </Dialog>}
  </section>;
  return (
    <section className="wb-external" aria-label={`Внешние короба ${name}`} ref={section} tabIndex={-1}>
      <header className="wb-external-heading">
        <div>
          {active && <Button className="wb-external-back" disabled={disabled} onClick={() => keepDraft(() => {
            setCreating(false);
            setSelected(null);
            setSelectedStep(null);
          })}><ArrowLeft size={16} aria-hidden="true" />К отгрузкам {name}</Button>}
          <h2>{creating ? "Новая подготовка · Внешние короба" : selected?.destination ?? `Внешние короба ${name}`}</h2>
          {selected && <p className="muted">Внешние короба {name} · Магазин {selected.store} · {dateTime(selected.createdAt)} МСК</p>}
        </div>
        {selected && <span className="wb-external-status" data-mapped={selected.status === "mapped"}>
          {selected.status === "mapped" ? "Привязки сохранены" : "Черновик"}
        </span>}
      </header>
      {error && <p className="field-error" role="alert">{error}</p>}
      {creating ? <CreateExternalShipment path={path} market={market} stores={stores} disabled={disabled || listing} onSaved={record} />
        : selected ? <ExternalShipmentDetails key={selected.id} path={`${path}/${encodeURIComponent(selected.id)}`}
          market={market} shipment={selected} disabled={disabled} onSaved={record} />
        : !!shipments.length && (
          <ul className="wb-external-list" aria-label="Сохранённые внешние подготовки">
            {shipments.map((entry) => (
              <li key={entry.id}>
                <button type="button" className="wb-external-summary" disabled={disabled || opening}
                  onClick={() => void open(entry.id)}>
                  <span><strong>{entry.destination}</strong><small>Магазин {entry.store} · {dateTime(entry.createdAt)} МСК</small></span>
                  <span className="wb-external-list-count">{number(entry.unitCount)} шт. · {number(entry.cartonCount)} {isOzon ? "ГМ" : "кор."}</span>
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

function WbExternalOverview({ shipments, disabled, onOpen, onRemove }: {
  shipments: WbExternalShipmentSummary[];
  disabled: boolean;
  onOpen: (id: string, step: ExternalStep) => void;
  onRemove: (entry: WbExternalShipmentSummary) => void;
}) {
  const boxes = shipments.reduce((total, shipment) => total + shipment.cartonCount, 0);
  const units = shipments.reduce((total, shipment) => total + shipment.unitCount, 0);
  const mappedCount = shipments.filter((shipment) => shipment.status === "mapped").length;
  return <>
    <div className="ozon-overview">
      <div className="ozon-batch-select wb-external-overview-title"><h2>Внешние короба WB</h2></div>
      <div className="ozon-metric"><span>Подготовки</span><strong>{number(shipments.length)}</strong></div>
      <div className="ozon-metric"><span>Короба</span><strong>{number(boxes)}</strong></div>
      <div className="ozon-metric"><span>Изделия</span><strong>{number(units)}</strong></div>
      <div className="ozon-metric ozon-metric-progress">
        <span>Привязки сохранены</span>
        <div>
          <strong>{number(mappedCount)} из {number(shipments.length)}</strong>
          <progress aria-label="Подготовки с сохранёнными привязками" value={mappedCount} max={shipments.length} />
        </div>
      </div>
    </div>
    <div className="table-scroll ozon-table-wrap" role="region" aria-label="Сохранённые внешние подготовки WB" tabIndex={0}>
      <table className="ozon-table wb-external-overview-table">
        <thead><tr>
          <th scope="col">Назначение</th>
          <th scope="col">Магазин</th>
          <th scope="col">Короба / шт.</th>
          <th scope="col">
            <span className="ozon-step-title"><FileSpreadsheet size={18} aria-hidden="true" />1. Товары и количество</span>
            <small>Баркоды из справочника</small>
          </th>
          <th scope="col">
            <span className="ozon-step-title"><Package size={18} aria-hidden="true" />2. Состав коробов</span>
            <small>Коды коробов из WB</small>
          </th>
        </tr></thead>
        <tbody>{shipments.map((entry) => {
          const mapped = entry.status === "mapped";
          return <tr className="ozon-cluster-row" key={entry.id}>
            <th scope="row"><strong>{entry.destination}</strong><small>{dateTime(entry.createdAt)} МСК</small></th>
            <td data-label="Магазин">Магазин {entry.store}</td>
            <td data-label="Короба / шт."><strong className="ozon-quantity">{number(entry.cartonCount)} / {number(entry.unitCount)}</strong></td>
            <td data-label="1. Товары и количество">
              <Button className="ozon-excel-button" disabled={disabled} onClick={() => onOpen(entry.id, "products")}>
                <FileSpreadsheet size={17} aria-hidden="true" />Открыть товары
              </Button>
            </td>
            <td data-label="2. Состав коробов">
              <span className="ozon-status" data-tone={mapped ? "ready" : "waiting"}>
                {mapped ? "Привязки сохранены" : "Черновик"}
              </span>
              <div className="ozon-actions ozon-cargo-download">
                <Button disabled={disabled} onClick={() => onOpen(entry.id, "cartons")}>
                  {mapped ? "Открыть состав коробов" : "Привязать короба"}<ChevronRight size={17} aria-hidden="true" />
                </Button>
                <Button disabled={disabled} onClick={() => onRemove(entry)}>
                  <Trash2 size={16} aria-hidden="true" />Удалить подготовку
                </Button>
              </div>
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </>;
}

function CreateExternalShipment({ path, market, stores, disabled, onSaved }: {
  path: string;
  market: Market;
  stores: number[];
  disabled: boolean;
  onSaved: (shipment: WbExternalShipment) => void;
}) {
  const isOzon = market === "OZON";
  const name = isOzon ? "Ozon" : "WB";
  const [chosenStore, setChosenStore] = useState("");
  const [destination, setDestination] = useState("");
  const [extended, setExtended] = useState(false);
  const [imported, setImported] = useState<{ fileName: string; lines: WbExternalLine[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef("");
  const fileInput = useRef<HTMLInputElement>(null);
  const store = chosenStore || (stores.length === 1 ? String(stores[0]) : "");
  const writable = !disabled && !busy;
  useDirty(Boolean(chosenStore || destination.trim() || imported || extended));

  async function readProducts(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const buffer = await file.arrayBuffer();
      const lines = isOzon ? await (await import("./exports/ozon-external-excel")).readOzonExternalProducts(buffer)
        : await (await import("./exports/wb-external-excel")).readWbExternalProducts(buffer);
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
        ...(isOzon ? { extended } : {}),
      });
      onSaved(shipment);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  return (
    <form className="wb-external-step" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <div className="wb-external-form">
        <NativeSelect label={`Магазин ${name}`} disabled={!writable} value={store} required onChange={(event) => {
          requestId.current = "";
          setChosenStore(event.target.value);
        }}>
          <option value="">Выберите магазин</option>
          {stores.map((shop) => <option key={shop} value={shop}>Магазин {shop}</option>)}
        </NativeSelect>
        <Field label={isOzon ? "Кластер Ozon" : "Направление"} disabled={!writable} value={destination} maxLength={120} required
          placeholder={isOzon ? "Из заявки на поставку" : "Например, Коледино"} onChange={(event) => {
            requestId.current = "";
            setDestination(event.target.value);
          }} />
      </div>
      {isOzon && <label className="wb-external-checkbox">
        <input type="checkbox" checked={extended} disabled={!writable} onChange={(event) => {
          requestId.current = "";
          setExtended(event.target.checked);
        }} />
        <span>Увеличенный лимит коробок включён в Ozon <small className="muted">{extended ? "До 200 коробок" : "До 30 коробок"}</small></span>
      </label>}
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
      {!stores.length && !disabled && <p className="field-error" role="alert">В справочнике пока нет магазинов {name}.</p>}
      <div className="wb-external-actions">
        <Button primary type="submit" disabled={!writable || !store || !destination.trim() || !imported}>
          Подготовить товары
        </Button>
      </div>
    </form>
  );
}

function ExternalShipmentDetails({ path, market, shipment, disabled, onSaved }: {
  path: string;
  market: Market;
  shipment: WbExternalShipment;
  disabled: boolean;
  onSaved: (shipment: WbExternalShipment) => void;
}) {
  const isOzon = market === "OZON";
  const name = isOzon ? "Ozon" : "WB";
  const packaging = isOzon ? "грузомест" : "коробов";
  const extended = shipment.extended === true;
  const [cartons, setCartons] = useState(shipment.cartons);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cartonImport, setCartonImport] = useState<CartonImport | null>(null);
  const [template, setTemplate] = useState<ArrayBuffer>();
  const [storedTemplateScope, setStoredTemplateScope] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [removingEmpty, setRemovingEmpty] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const templateInput = useRef<HTMLInputElement>(null);
  const mapped = shipment.status === "mapped";
  const dirty = !mapped && cartons !== shipment.cartons;
  const waiting = disabled || busy;
  const unresolved = shipment.lines.filter((line) => !line.barcode || line.issue || (isOzon && !line.sellerSku));
  const itemCount = shipment.lines.reduce((sum, line) => sum + line.qty, 0);
  const remainders = wbExternalRemainders(shipment.lines, cartons);
  const differences = [...remainders].filter(([, qty]) => qty !== 0);
  const usedCartons = cartons.filter((carton) => carton.items.length);
  const emptyCount = cartons.length - usedCartons.length;
  const needsTemplate = isOzon && usedCartons.some(({ codeKind }) => codeKind === "cargoId");
  const savedScope = isOzon && shipment.cartons.length ? ozonTemplateCartonScope(shipment.cartons) : "";
  const currentScope = isOzon && cartons.length ? ozonTemplateCartonScope(cartons) : "";
  const hasSavedTemplate = Boolean(currentScope && storedTemplateScope === currentScope);
  const hasTemplate = Boolean(template || hasSavedTemplate);
  const mixedCartons = isOzon && usedCartons.some(({ items }) => items.length > 1);
  const zonesMissing = isOzon && usedCartons.some(({ items }) => items.some(({ zone }) => !zone));
  const invalidQuantity = cartons.some((carton) => carton.items.some(({ qty }) =>
    !Number.isSafeInteger(qty) || qty <= 0 || qty > WB_EXTERNAL_MAX_QUANTITY));
  const canConfirm = !invalidQuantity && !differences.length && !unresolved.length && !!usedCartons.length &&
    (!isOzon || (!emptyCount && (!needsTemplate || hasTemplate) && (!zonesMissing || hasTemplate)));
  const linesBySku = new Map(shipment.lines.map((line) => [line.sku, line]));
  useDirty(dirty || Boolean(template && !mapped));

  useEffect(() => {
    if (!savedScope) return;
    const abort = new AbortController();
    void fetchShipmentTemplate(path, {
      method: "HEAD", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
    }).then((response) => {
      if (!abort.signal.aborted && response.ok) setStoredTemplateScope(savedScope);
    }).catch(() => undefined);
    return () => abort.abort();
  }, [path, savedScope]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function download(kind: "products" | "cargo", sourceTemplate = template) {
    if (isOzon) {
      const { downloadOzonExternalShipment } = await import("./exports/ozon-external-excel");
      if (kind === "cargo" && !sourceTemplate) {
        const response = await fetchShipmentTemplate(path);
        if (response.ok) sourceTemplate = await response.arrayBuffer();
        else if (response.status !== 404) throw await templateError(response, "Не удалось открыть сохранённый шаблон Ozon.");
        else if (needsTemplate || hasSavedTemplate) {
          setStoredTemplateScope(undefined);
          throw Error("Выберите исходный шаблон Ozon для этих грузомест.");
        }
      }
      try {
        await downloadOzonExternalShipment(shipment, kind, sourceTemplate);
      } catch (cause) {
        if (kind === "cargo") setStoredTemplateScope(undefined);
        throw cause;
      }
    } else {
      const { downloadWbExternalShipment } = await import("./exports/wb-external-excel");
      await downloadWbExternalShipment(shipment, kind);
    }
  }

  function applyCartons(parsed: CartonImport) {
    setCartons(parsed.cartons);
    setTemplate(parsed.template);
    setCartonImport(null);
    const hasItems = parsed.cartons.some((carton) => carton.items.length);
    setNotice(hasItems ? `${parsed.name} · Состав загружен. Сверьте фактическое количество.`
      : `${parsed.name} · Загружены коды ${packaging}. Внесите состав или предложите раскладку по вместимости.`);
  }

  async function importCartons(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    await run(async () => {
      const buffer = await file.arrayBuffer();
      let parsed: CartonImport;
      if (isOzon) {
        const { readOzonExternalCartons } = await import("./exports/ozon-external-excel");
        const result = await readOzonExternalCartons(buffer, shipment.lines, extended, shipment.destination);
        parsed = { name: file.name, cartons: result.cartons, template: result.template ? buffer : undefined };
      } else {
        const { readWbExternalCartons } = await import("./exports/wb-external-excel");
        parsed = { name: file.name, cartons: await readWbExternalCartons(buffer, shipment.lines) };
      }
      if (cartons.length) setCartonImport(parsed);
      else applyCartons(parsed);
    });
  }

  async function downloadFromTemplate(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    await run(async () => {
      if (file.size > ozonExternalTemplateLimit) throw Error("Размер шаблона должен быть не больше 10 МБ.");
      const buffer = await file.arrayBuffer();
      const { validateOzonExternalTemplate } = await import("./exports/ozon-external-excel");
      await validateOzonExternalTemplate({ ...shipment, cartons }, buffer);
      if (mapped) {
        await attachShipmentTemplate(path, shipment.revision, buffer);
        setStoredTemplateScope(currentScope);
        await download("cargo", buffer);
      } else {
        setTemplate(buffer);
        setNotice("Шаблон проверен. Он сохранится вместе с подготовкой.");
      }
    });
  }

  async function save(confirm: boolean) {
    await run(async () => {
      let prepared = shipment;
      if (isOzon && template) {
        const { validateOzonExternalTemplate } = await import("./exports/ozon-external-excel");
        await validateOzonExternalTemplate({ ...shipment, cartons }, template);
        if (dirty) {
          prepared = await sendShipment(path, { revision: shipment.revision, cartons, confirm: false });
          setCartons(prepared.cartons);
          onSaved(prepared);
        }
        await attachShipmentTemplate(path, prepared.revision, template);
        setStoredTemplateScope(currentScope);
        setTemplate(undefined);
      }
      const saved = !confirm && template ? prepared
        : await sendShipment(path, { revision: prepared.revision, cartons: prepared === shipment ? cartons : prepared.cartons, confirm });
      setCartons(saved.cartons);
      setConfirming(false);
      onSaved(saved);
      setNotice(confirm ? `Привязки сохранены. Скачайте Excel с составом ${packaging} для загрузки в ${name}.` : "Черновик сохранён.");
    });
  }

  return (
    <div className="wb-external-steps">
      <section className="wb-external-step" aria-label={`Товары для ${name}`} data-external-step="products" tabIndex={-1}>
        <div className="wb-external-step-head">
          <div>
            <h3>{isOzon ? "1. Товары для заявки Ozon" : "1. Товары для WB"}</h3>
            <p className="muted">{number(shipment.lines.length)} арт. · {number(itemCount)} шт. · {isOzon ? "Артикулы" : "Баркоды"} из справочника магазина {shipment.store}</p>
          </div>
          <div className="wb-external-actions">
            {!mapped && <Button disabled={waiting || dirty} title={dirty ? "Сначала сохраните черновик состава" : undefined}
              onClick={() => void run(async () => {
              const next = await sendShipment(path + "/refresh", { revision: shipment.revision });
              setCartons(next.cartons);
              onSaved(next);
              const changed = next.lines.some(({ sku, barcode, sellerSku }) => {
                const previous = linesBySku.get(sku);
                return isOzon ? previous?.sellerSku && previous.sellerSku !== sellerSku
                  : previous?.barcode && previous.barcode !== barcode;
              });
              setNotice(changed ? (isOzon ? "Артикулы продавца изменились. Скачайте новый файл товаров для Ozon."
                : "Баркоды изменились. Скачайте новый файл товаров для WB.") : "Данные из справочника обновлены.");
            })}><RefreshCw size={16} aria-hidden="true" />Сверить со справочником</Button>}
            <Button primary disabled={waiting || !!unresolved.length} onClick={() => void run(() => download("products"))}>
              <Download size={17} aria-hidden="true" />Скачать товары для {name}
            </Button>
          </div>
        </div>
        {!!unresolved.length && <p className="wb-external-warning" role="status">
          Нужно сверить {number(unresolved.length)} арт. Проверьте {isOzon ? "артикул продавца и штрихкод" : "баркод"} {name} в карточке товара и нажмите «Сверить со справочником».
        </p>}
        <div className="table-scroll wb-external-table" role="region" aria-label={`Товары и штрихкоды ${name}`} tabIndex={0}>
          <table>
            <thead><tr><th scope="col">Артикул</th><th scope="col">{isOzon ? "ШК товара" : "Баркод WB"}</th><th scope="col">Количество</th><th scope="col">Вместимость короба</th></tr></thead>
            <tbody>{shipment.lines.map((line) => (
              <tr key={line.sku}>
                <th scope="row">
                  <CatalogArticleLink sku={line.sellerSku ?? line.sku} scope={{ market, store: String(shipment.store) }} />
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

      <section className="wb-external-step" aria-label={`Состав ${packaging} ${name}`} data-external-step="cartons" tabIndex={-1}>
        <div className="wb-external-step-head">
          <div>
            <h3>2. Состав {packaging} {name}</h3>
            <p className="muted">{mapped ? `${number(usedCartons.length)} ${isOzon ? "ГМ" : "кор."} · ${number(itemCount)} шт.`
              : cartons.length ? `${number(cartons.length)} кодов · ${number(usedCartons.length)} с товарами`
              : isOzon ? "Создайте коробки в заявке FBO и загрузите файл «Скачать шаблон с грузоместами» из Ozon."
              : "Загрузите Excel с кодами, который вы скачали после создания коробов в WB."}</p>
          </div>
          {!mapped && <div className="wb-external-actions">
            <input ref={fileInput} hidden type="file" aria-label={`Excel с кодами ${packaging} ${name}`} accept=".xlsx" onChange={(event) => void importCartons(event)} />
            <Button disabled={waiting || !!unresolved.length} onClick={() => fileInput.current?.click()}>
              <FileSpreadsheet size={17} aria-hidden="true" />{cartons.length ? `Заменить Excel ${name}` : `Загрузить Excel ${name}`}
            </Button>
            {cartons.length > usedCartons.length && differences.some(([, qty]) => qty > 0) &&
              <Button disabled={waiting || !!unresolved.length || invalidQuantity} onClick={() => void run(async () => {
              const proposed = isOzon ? suggestOzonExternalCartons(shipment.lines, cartons, extended)
                : suggestWbExternalCartons(shipment.lines, cartons);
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
          {isOzon && !mapped && <div className="wb-external-ozon-options">
            {zonesMissing && <NativeSelect label="Заполнить пустые зоны размещения" value="" disabled={waiting}
              onChange={(event) => {
                const zone = event.target.value;
                if (zone) setCartons((current) => current.map((carton) => ({
                  ...carton, items: carton.items.map((item) => item.zone ? item : { ...item, zone }),
                })));
              }}>
              <option value="">Выберите зону для строк без зоны</option>
              {OZON_PLACEMENT_ZONES.map((zone) => <option key={zone}>{zone}</option>)}
            </NativeSelect>}
            {usedCartons.length > 0 && <p className="muted">Срок годности укажите в составе грузоместа для товаров, у которых он есть.</p>}
            {mixedCartons && <p className="wb-external-warning">За обработку грузомест с разными товарами Ozon может взимать плату.</p>}
          </div>}
          <div className="wb-external-cartons">
            {(mapped ? usedCartons : cartons).map((carton) => (
              <CartonContents key={carton.code} carton={carton} lines={shipment.lines} linesBySku={linesBySku}
                isOzon={isOzon} mapped={mapped} disabled={waiting} onChange={(items) => {
                  setCartons((current) => current.map((entry) => entry.code === carton.code ? { ...entry, items } : entry));
                  setError("");
                }} />
            ))}
          </div>
          <div className="wb-external-actions">
            {isOzon && <input ref={templateInput} hidden type="file" aria-label="Исходный шаблон Ozon для выгрузки состава" accept=".xlsx"
              onChange={(event) => void downloadFromTemplate(event)} />}
            {mapped ? <>
              <Button primary disabled={waiting} onClick={() => void run(() => download("cargo"))}>
                <Download size={17} aria-hidden="true" />Скачать состав {packaging} для {name}
              </Button>
              {isOzon && <Button disabled={waiting} onClick={() => templateInput.current?.click()}>
                {hasSavedTemplate ? "Заменить исходный шаблон Ozon" : "Прикрепить исходный шаблон Ozon"}
              </Button>}
            </> : <>
              <Button disabled={waiting || (!dirty && !template) || invalidQuantity} onClick={() => void save(false)}>Сохранить черновик</Button>
              {needsTemplate && !hasTemplate && <Button disabled={waiting} onClick={() => templateInput.current?.click()}>
                Прикрепить исходный шаблон Ozon
              </Button>}
              {isOzon && emptyCount > 0 && <Button disabled={waiting} onClick={() => setRemovingEmpty(true)}>
                Убрать пустые ГМ · {number(emptyCount)}
              </Button>}
              <Button primary disabled={waiting || !canConfirm} onClick={() => setConfirming(true)}>Сохранить привязки</Button>
            </>}
          </div>
        </>}
      </section>

      {confirming && <Dialog title={`Сохранить привязки ${packaging}`} busy={waiting} onClose={() => setConfirming(false)}>
        <div className="stack">
          <p>Проверьте фактический состав. Сохранятся {number(usedCartons.length)} {isOzon ? "ГМ" : "кор."} · {number(itemCount)} шт.</p>
          {!isOzon && emptyCount > 0 && <p className="muted">Кодов без товаров: {number(emptyCount)}. Они исключаются из файла для WB.</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="wb-external-actions">
            <Button disabled={waiting} onClick={() => setConfirming(false)}>Вернуться к составу</Button>
            <Button primary disabled={waiting} onClick={() => void save(true)}>Подтвердить состав</Button>
          </div>
        </div>
      </Dialog>}
      {cartonImport && <Dialog title={`Заменить состав ${packaging}`} onClose={() => setCartonImport(null)}>
        <div className="stack">
          <p>Список кодов и состав {packaging} в форме будут заменены данными из файла «{cartonImport.name}».</p>
          <div className="wb-external-actions">
            <Button onClick={() => setCartonImport(null)}>Отмена</Button>
            <Button primary onClick={() => applyCartons(cartonImport)}>Заменить</Button>
          </div>
        </div>
      </Dialog>}
      {removingEmpty && <Dialog title="Убрать пустые грузоместа" onClose={() => setRemovingEmpty(false)}>
        <div className="stack">
          <p>Удалите лишние грузоместа также в заявке Ozon. Для выгрузки состава по ID понадобится обновлённый шаблон из этой заявки.</p>
          <div className="wb-external-actions">
            <Button onClick={() => setRemovingEmpty(false)}>Отмена</Button>
            <Button primary onClick={() => {
              setCartons(usedCartons);
              setTemplate(undefined);
              setRemovingEmpty(false);
            }}>Убрать пустые ГМ</Button>
          </div>
        </div>
      </Dialog>}
    </div>
  );
}

function CartonContents({ carton, lines, linesBySku, isOzon, mapped, disabled, onChange }: {
  carton: WbExternalCarton;
  lines: WbExternalResolvedLine[];
  linesBySku: ReadonlyMap<string, WbExternalResolvedLine>;
  isOzon: boolean;
  mapped: boolean;
  disabled: boolean;
  onChange: (items: WbExternalLine[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const count = carton.items.reduce((sum, item) => sum + item.qty, 0);
  const place = isOzon ? "грузоместе" : "коробе";
  function update(sku: string, changes: Partial<WbExternalLine>) {
    onChange(carton.items.map((entry) => entry.sku === sku ? { ...entry, ...changes } : entry));
  }
  return (
    <details className="wb-external-carton" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><strong>{isOzon ? `${carton.codeKind === "cargoId" ? "ID" : "ШК ГМ"} ${carton.code}` : carton.code}</strong>
        <span>{carton.items.length ? `${number(count)} шт.` : "Пусто"}</span></summary>
      {open && <div className="wb-external-carton-body">
        {!!carton.items.length && <ul>
          {carton.items.map((item) => (
            <li key={item.sku}>
              <span><strong>{linesBySku.get(item.sku)?.sellerSku ?? item.sku}</strong>
                <small className="muted">{linesBySku.get(item.sku)?.barcode ?? "Штрихкод не найден"}</small>
                {isOzon && mapped && (item.zone || item.expiry) && <small className="muted">
                  {[item.zone, item.expiry && `Годен до ${item.expiry}`].filter(Boolean).join(" · ")}
                </small>}
              </span>
              {mapped ? <span>{number(item.qty)} шт.</span> : <>
                <input className="field" type="number" min="1" max={WB_EXTERNAL_MAX_QUANTITY} step="1" value={item.qty || ""} disabled={disabled}
                  aria-label={`Количество ${item.sku} в ${place} ${carton.code}`}
                  onChange={(event) => update(item.sku, { qty: Number(event.target.value) })} />
                <Button className="wb-external-remove" disabled={disabled} aria-label={`Убрать ${item.sku} из ${isOzon ? "грузоместа" : "короба"} ${carton.code}`}
                  onClick={() => onChange(carton.items.filter(({ sku }) => sku !== item.sku))}><Trash2 size={16} aria-hidden="true" /></Button>
                {isOzon && <div className="wb-external-ozon-row-details">
                  <label>Зона размещения
                    <select className="field" value={item.zone ?? ""} disabled={disabled}
                      onChange={(event) => update(item.sku, { zone: event.target.value || undefined })}>
                      <option value="">Не указана</option>
                      {OZON_PLACEMENT_ZONES.map((zone) => <option key={zone}>{zone}</option>)}
                    </select>
                  </label>
                  <label>Годен до
                    <input className="field" type="date" value={item.expiry ?? ""} disabled={disabled}
                      onChange={(event) => update(item.sku, { expiry: event.target.value || undefined })} />
                  </label>
                </div>}
              </>}
            </li>
          ))}
        </ul>}
        {!mapped && carton.items.length < lines.length && <label className="wb-external-add-article">
          <Plus size={16} aria-hidden="true" />
          <select className="field" value="" aria-label={`Добавить артикул в ${isOzon ? "грузоместо" : "короб"} ${carton.code}`} disabled={disabled}
            onChange={(event) => {
              const sku = event.target.value;
              if (sku) onChange([...carton.items, { sku, qty: 0 }]);
            }}>
            <option value="">Добавить артикул</option>
            {lines.filter((line) => !carton.items.some(({ sku }) => sku === line.sku)).map((line) => (
              <option key={line.sku} value={line.sku}>{line.sellerSku ?? line.sku}{line.title ? ` · ${line.title}` : ""}</option>
            ))}
          </select>
        </label>}
      </div>}
    </details>
  );
}
