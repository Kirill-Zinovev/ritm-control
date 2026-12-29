import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { ArrowDown, Check } from "lucide-react";
import { catalogKey } from "../shared/catalog";
import {
  cartonMergeFingerprint,
  checkCartonMerge,
  mergeCartonCity,
  type MergeDirection,
  type CartonMergeReceipt,
} from "../shared/carton-merge";
import { number, type Carton, type Scope } from "../shared/model";
import { sameCartonScope } from "../shared/carton-scope";
import { Button, NativeSelect } from "./ui";
import { request, type Workspace } from "./useWorkspace";
import { useDirty } from "./DraftGuard";
import "./carton-merge.css";

function fillPercent(fill: number) {
  return fill > 1 + 1e-9 ? Math.ceil(fill * 100) : Math.round(fill * 100);
}

function fillWidth(fill: number) {
  return `${Math.min(100, Math.max(0, fillPercent(fill)))}%`;
}

function CartonFill({
  fill,
  label,
  previousFill,
}: {
  fill: number;
  label: string;
  previousFill?: number;
}) {
  const percent = fillPercent(fill);
  const style: CSSProperties & { "--merge-fill-before"?: string } = {
    width: fillWidth(fill),
  };
  if (previousFill !== undefined)
    style["--merge-fill-before"] = fillWidth(previousFill);
  return (
    <div
      className={
        percent > 100 ? "merge-fill merge-fill-overflow" : "merge-fill"
      }
    >
      <span>{percent}%</span>
      <div
        className="merge-fill-track"
        aria-label={`${label}: ${percent}%`}
        role="img"
      >
        <span
          className={
            previousFill === undefined ? undefined : "merge-fill-settling"
          }
          style={style}
        />
      </div>
    </div>
  );
}

function CartonMetrics({
  carton,
  label,
  previousFill,
}: {
  carton: Pick<Carton, "qty" | "fill"> & { capacityUnknown?: boolean };
  label: string;
  previousFill?: number;
}) {
  return (
    <div className="merge-carton-metrics">
      <strong>{number(carton.qty)} шт.</strong>
      {carton.capacityUnknown ? (
        <span>Норма не задана</span>
      ) : (
        <CartonFill
          fill={carton.fill}
          label={label}
          previousFill={previousFill}
        />
      )}
    </div>
  );
}

function composition(source: Carton, target: Carton | undefined) {
  const rows = new Map<
    string,
    { key: string; sku: string; sourceQty: number; targetQty: number }
  >();
  for (const [items, side] of [
    [source.items, "sourceQty"],
    [target?.items ?? [], "targetQty"],
  ] as const) {
    for (const item of items) {
      const key = catalogKey(item.sku);
      const row = rows.get(key) ?? {
        key,
        sku: item.sku,
        sourceQty: 0,
        targetQty: 0,
      };
      row[side] += item.qty;
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      Number(b.sourceQty > 0) - Number(a.sourceQty > 0) ||
      a.sku.localeCompare(b.sku, "ru", { numeric: true }),
  );
}

export function CartonMerge({
  cartons,
  scope,
  workspace,
}: {
  cartons: Carton[];
  scope: Scope;
  workspace: Workspace;
}) {
  const shopKey = (direction: Pick<MergeDirection, "market" | "store">) => direction.market + ":" + direction.store;
  const [directions, setDirections] = useState<MergeDirection[]>([]);
  const [city, setCity] = useState(() => mergeCartonCity(scope).key);
  const [shop, setShop] = useState(() => shopKey(scope));
  const [lookup, setLookup] = useState("");
  const [targetCity,setTargetCity] = useState(() => mergeCartonCity(scope).key);
  const [targetShop,setTargetShop] = useState(() => shopKey(scope));
  const [targetCartons,setTargetCartons] = useState<Carton[] | null>(null);
  const [targetBusy,setTargetBusy] = useState(false);
  const [targetError,setTargetError] = useState("");
  const [clusterConfirmed,setClusterConfirmed] = useState(false);
  const [reloadDirection,setReloadDirection] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    request<{directions: MergeDirection[]}>("/api/cartons/merge-directions", {signal: controller.signal})
      .then(result => setDirections(result.directions))
      .catch(error => {if (!controller.signal.aborted) setLookupError(error instanceof Error ? error.message : "Не удалось загрузить направления.");});
    return () => controller.abort();
  }, []);

  const [otherCartons, setOtherCartons] = useState<Carton[] | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [selectedSkus, setSelectedSkus] = useState<ReadonlySet<string>>();
  const [quantityDrafts, setQuantityDrafts] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [receipt, setReceipt] = useState<
    | (CartonMergeReceipt & {
        previousSourceFill: number;
        previousTargetFill: number;
      })
    | null
  >(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const saving = useRef(false);
  useDirty(quantityDrafts.size > 0 || selectedSkus !== undefined);
  const helpId = useId();
  const cities = [...new Map(directions.map(d => [d.city,d.label])).entries()];
  const shops = directions.filter(d => d.city === city);
  const chosenDirection = shops.find(d => shopKey(d) === shop);
  const open = (otherCartons ?? cartons).filter((box) => box.state === "open" && !box.dispatchId);
  const donors = open.filter((box) => box.qty > 0);
  const source = donors.find((box) => box.id === sourceId);
  const targetShops = directions.filter(d=>d.city===targetCity && (!source || (d.market===source.market && d.store===source.store)));
  const targetDirection = targetShops.find(d=>shopKey(d)===targetShop);
  const allTargets = (targetCartons ?? cartons).filter(box=>box.state==="open" && !box.dispatchId);
  const targets = source ? allTargets.filter(box=>box.market===source.market&&box.store===source.store) : allTargets;
  const target = targets.find(box=>box.id===targetId);
  const crossCluster = !!source && !!target && !sameCartonScope(source,target);
  const sourceMetrics = receipt
    ? (receipt.sourceRemaining ?? { qty: 0, fill: 0 })
    : source;
  const targetMetrics = receipt ?? target;
  const rows = source && !receipt ? composition(source, target) : [];
  const available = new Map(
    rows
      .filter((row) => row.sourceQty > 0)
      .map((row) => [row.key, row.sourceQty]),
  );
  const sourceSkus = [...available.keys()];
  const selectedCount = selectedSkus
    ? sourceSkus.filter((key) => selectedSkus.has(key)).length
    : sourceSkus.length;
  const selection =
    selectedSkus || quantityDrafts.size > 0
      ? new Map(
          [...(selectedSkus ?? sourceSkus)].map((key) => {
            const draft = quantityDrafts.get(key);
            const qty =
              draft === undefined
                ? (available.get(key) ?? 0)
                : /^\d+$/.test(draft)
                  ? Number(draft)
                  : NaN;
            return [key, qty];
          }),
        )
      : undefined;
  const check = checkCartonMerge(source, target, selection, true);
  const overCapacity = check.allowed && check.requiresFitConfirmation;
  const busy =
    submitting || lookupBusy || targetBusy ||
    workspace.busy ||
    workspace.loading ||
    workspace.selectionPending;
  const guidance = check.allowed
    ? ""
    : !targets.length
      ? "Выберите направление с открытыми коробами."
      : !donors.length
        ? "В открытых коробах пока нет товара."
        : check.message;

  function directionUrl(direction: Pick<MergeDirection, "city" | "market" | "store">) {
    return "/api/cartons/merge-scope?" + new URLSearchParams({city:direction.city,market:direction.market,store:direction.store});
  }
  useEffect(() => {
    if (!chosenDirection) return;
    const controller = new AbortController();
    setLookupBusy(true);
    setOtherCartons([]);
    setLookupError("");
    request<{cartons: Carton[]}>(directionUrl(chosenDirection), {signal: controller.signal})
      .then(result => {if (!controller.signal.aborted) setOtherCartons(result.cartons);})
      .catch(error => {if (!controller.signal.aborted) setLookupError(error instanceof Error ? error.message : "Не удалось загрузить короба.");})
      .finally(() => {if (!controller.signal.aborted) setLookupBusy(false);});
    return () => controller.abort();
  }, [chosenDirection,reloadDirection]);

  useEffect(() => {
    if (!targetDirection) {setTargetCartons([]);setTargetBusy(false);return;}
    const controller = new AbortController();
    setTargetBusy(true);
    setTargetCartons([]);
    setTargetError("");
    request<{cartons: Carton[]}>(directionUrl(targetDirection), {signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setTargetCartons(result.cartons);})
      .catch(error=>{if(!controller.signal.aborted)setTargetError(error instanceof Error ? error.message : "Не удалось загрузить короба получателя.");})
      .finally(()=>{if(!controller.signal.aborted)setTargetBusy(false);});
    return ()=>controller.abort();
  },[targetDirection,reloadDirection]);
  useEffect(()=>setClusterConfirmed(false),[sourceId,targetId,source?.destination,target?.destination,selection?.size,quantityDrafts,selectedSkus]);

  function pickTargetCity(value: string) {
    setTargetCity(value);
    const candidates= directions.filter(d=>d.city===value&&(!source||(d.market===source.market&&d.store===source.store)));
    setTargetShop(candidates.some(d=>shopKey(d)===targetShop)?targetShop:candidates.length===1?shopKey(candidates[0]):"");
    setTargetId("");
    setTargetCartons([]);
    setReceipt(null);
    setError("");
  }
  function pickTargetShop(value: string) {
    setTargetShop(value);
    setTargetId("");
    setTargetCartons([]);
    setReceipt(null);
    setError("");
  }

  function pickCity(value: string) {
    currentDirection();
    setCity(value);
    const candidates = directions.filter(d=>d.city===value);
    setShop(candidates.some(d=>shopKey(d)===shop) ? shop : candidates.length===1 ? shopKey(candidates[0]) : "");
    setOtherCartons([]);
  }

  function pickShop(value: string) {
    currentDirection();
    setShop(value);
    setOtherCartons([]);
  }

  async function findDirection() {
    if (!lookup.trim() || busy) return;
    setLookupBusy(true);
    setLookupError("");
    try {
      const result = await request<{cartons: Carton[]}>("/api/cartons/merge-scope?label=" + encodeURIComponent(lookup.trim()));
      setOtherCartons(result.cartons);
      if (result.cartons[0]) {
        setCity(mergeCartonCity(result.cartons[0]).key);
        setShop(shopKey(result.cartons[0]));
        setReloadDirection(n=>n+1);
      }
      setSourceId("");
      setTargetId("");
      setReceipt(null);
      setSelectedSkus(undefined);
      setQuantityDrafts(new Map());
      setError("");
    } catch (reason) {
      setLookupError(reason instanceof Error ? reason.message : "Не удалось найти короб.");
    } finally { setLookupBusy(false); }
  }

  function currentDirection() {
    setOtherCartons(null);
    setLookup("");
    setLookupError("");
    setSourceId("");
    setTargetId("");
    setReceipt(null);
    setSelectedSkus(undefined);
    setQuantityDrafts(new Map());
    setError("");
  }

  function selectSkus(skus?: ReadonlySet<string>) {
    setSelectedSkus(skus);
    setError("");
  }

  function toggleSku(key: string, checked: boolean) {
    const next = new Set(
      sourceSkus.filter((sku) => !selectedSkus || selectedSkus.has(sku)),
    );
    if (checked) next.add(key);
    else next.delete(key);
    selectSkus(next);
  }

  function editQuantity(key: string, value: string) {
    setQuantityDrafts((current) => {
      const next = new Map(current);
      if (value === String(available.get(key))) next.delete(key);
      else next.set(key, value);
      return next;
    });
    setError("");
  }

  async function merge() {
    if (!source || !target || !check.allowed || busy || saving.current || (crossCluster&&!clusterConfirmed)) return;
    saving.current = true;
    setSubmitting(true);
    setError("");
    try {
      const [sourceFingerprint, targetFingerprint] = await Promise.all([
        cartonMergeFingerprint(source, !!selection),
        cartonMergeFingerprint(target, !!selection),
      ]);
      const result = await workspace.command(
        "carton.merge",
        {
          sourceCartonId: source.id,
          cartonId: target.id,
          sourceFingerprint,
          targetFingerprint,
          fitConfirmed: overCapacity,
          ...(crossCluster && {crossClusterConfirmed:clusterConfirmed}),
          ...(selection && {
            quantities: [...selection]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([sku, qty]) => ({ sku, qty })),
          }),
        },
        `${number(check.movedQty)} шт. перенесено в ${target.label}`,
      );
      const saved = result as CartonMergeReceipt;
      setReceipt({
        ...saved,
        previousSourceFill: source.fill,
        previousTargetFill: target.fill,
      });
      // Reload both independently selected directions after the confirmed write.
      setReloadDirection(n=>n+1);
      if (!saved.sourceRemaining?.qty) setSourceId("");
      setSelectedSkus(undefined);
      setQuantityDrafts(new Map());
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Не удалось объединить короба. Проверьте их состав и повторите.",
      );
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  }

  return (
    <section className="carton-merge" aria-label="Слияние коробов направления">
      <div className="merge-body">
        <div className="merge-heading"><strong>Слияние коробов</strong>{crossCluster&&<span>Между кластерами</span>}</div>
        <div className={receipt ? "merge-choices merge-stacked is-saved" : "merge-choices merge-stacked"}>
          <div className="merge-carton">
            <div className="merge-card-header"><img className="desk-carton-thumb" src="/carton-desk.png" alt=""/><strong>Откуда</strong><span>Открытые · {open.length}</span></div>
            <div className="merge-card-fields">
              <NativeSelect label="Город" value={city} disabled={busy} onChange={event=>pickCity(event.target.value)}>
                {!cities.some(([key])=>key===city)&&<option value={city}>{mergeCartonCity(scope).label}</option>}
                {cities.map(([key,label])=><option key={key} value={key}>{label}</option>)}
              </NativeSelect>
              <NativeSelect label="Маркетплейс / магазин" value={shop} disabled={busy||!shops.length} onChange={event=>pickShop(event.target.value)}>
                <option value="">Выберите магазин</option>
                {shops.map(d=><option key={shopKey(d)} value={shopKey(d)}>{d.market} · Магазин {d.store} ({d.count})</option>)}
              </NativeSelect>
              <NativeSelect label="Номер короба" value={source?.id??""} disabled={busy||!donors.length} onChange={event=>{
                setSourceId(event.target.value);setReceipt(null);selectSkus();setQuantityDrafts(new Map());
                const next=donors.find(box=>box.id===event.target.value);
                if(next&&target&&(next.market!==target.market||next.store!==target.store)){setTargetId("");setTargetShop(shopKey(next));}
              }}>
                <option value="">{receipt?.sourceLabel??"Выберите короб"}</option>
                {donors.filter(box=>box.id!==targetId).map(box=><option key={box.id} value={box.id}>{box.label} · {number(box.qty)} шт.</option>)}
              </NativeSelect>
            </div>
            {sourceMetrics&&<CartonMetrics carton={sourceMetrics} label="Заполнение исходного короба" previousFill={receipt?.previousSourceFill}/>}
            <details className="merge-find"><summary>Найти по номеру</summary>
              <form className="merge-direction-actions" onSubmit={event=>{event.preventDefault();void findDirection();}}>
                <input aria-label="Номер короба" value={lookup} onChange={event=>setLookup(event.target.value)} placeholder="Например, 2кра8" disabled={busy}/>
                <Button type="submit" disabled={busy||!lookup.trim()}>Найти</Button>
              </form>
            </details>
            {lookupError&&<p role="alert" className="form-error">{lookupError}</p>}
          </div>
          <ArrowDown className="merge-arrow" size={23} aria-hidden="true"/>
          <div className="merge-carton merge-carton-target">
            <div className="merge-card-header"><img className="desk-carton-thumb" src="/carton-desk.png" alt=""/><strong>Куда</strong><span>Открытые · {targets.length}</span></div>
            <div className="merge-card-fields">
              <NativeSelect label="Город" value={targetCity} disabled={busy} onChange={event=>pickTargetCity(event.target.value)}>
                {!cities.some(([key])=>key===targetCity)&&<option value={targetCity}>{mergeCartonCity(scope).label}</option>}
                {cities.map(([key,label])=><option key={key} value={key}>{label}</option>)}
              </NativeSelect>
              <NativeSelect label="Маркетплейс / магазин" value={targetShop} disabled={busy||!targetShops.length} onChange={event=>pickTargetShop(event.target.value)}>
                <option value="">Выберите магазин</option>
                {targetShops.map(d=><option key={shopKey(d)} value={shopKey(d)}>{d.market} · Магазин {d.store} ({d.count})</option>)}
              </NativeSelect>
              <NativeSelect label="Номер короба" value={target?.id??""} disabled={busy||!targets.length} onChange={event=>{setTargetId(event.target.value);setReceipt(null);setError("");}}>
                <option value="">{receipt?.targetLabel??"Выберите короб"}</option>
                {targets.filter(box=>box.id!==sourceId).map(box=><option key={box.id} value={box.id}>{box.label} · {number(box.qty)} шт.</option>)}
              </NativeSelect>
            </div>
            {targetMetrics&&<CartonMetrics carton={targetMetrics} label="Заполнение короба-получателя" previousFill={receipt?.previousTargetFill}/>}
            {targetError&&<p role="alert" className="form-error">{targetError}</p>}
          </div>
          {receipt && (
            <span className="merge-flight" aria-hidden="true">
              {number(receipt.movedQty)} шт.
            </span>
          )}
        </div>
        {receipt ? (
          <div className="merge-summary merge-saved" role="status">
            <Check size={21} aria-hidden="true" />
            <div>
              <strong>
                Переложено {number(receipt.movedQty)} шт. в{" "}
                {receipt.targetLabel}
              </strong>
              <p>
                {receipt.sourceRemaining?.qty
                  ? `В ${receipt.sourceLabel} осталось ${number(receipt.sourceRemaining.qty)} шт.`
                  : `${receipt.sourceLabel} освободился.`}{" "}
                В {receipt.targetLabel} теперь {number(receipt.qty)} шт.
              </p>
              {receipt.fitConfirmed && (
                <p>Фактическая вместимость подтверждена.</p>
              )}
              <p>
                После закрытия короба новый состав будет в отгрузке и Excel.
              </p>
            </div>
            {receipt.sourceRemaining?.qty && source ? (
              <Button
                className="merge-next"
                disabled={busy}
                onClick={() => setReceipt(null)}
              >
                Выбрать ещё артикулы
              </Button>
            ) : null}
          </div>
        ) : null}
        {source && !receipt && (
          <div className="merge-composition">
            <div className="merge-composition-header">
              <div>
                <h3>Артикулы к переносу</h3>
                <p>
                  Выбрано {selectedCount} из {sourceSkus.length}
                </p>
              </div>
              <div className="merge-sku-buttons">
                <Button
                  disabled={busy || !selectedSkus}
                  onClick={() => selectSkus()}
                >
                  Выбрать все
                </Button>
                <Button
                  disabled={busy || selectedCount === 0}
                  onClick={() => selectSkus(new Set())}
                >
                  Снять выбор
                </Button>
              </div>
            </div>
            <table aria-label="Артикулы и количества после переноса">
              <colgroup>
                <col className="merge-sku-column" />
                <col />
                <col className="merge-quantity-column" />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Артикул</th>
                  <th scope="col">В исходном</th>
                  <th scope="col">Переносим</th>
                  <th scope="col">В получателе</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const checked = selectedSkus?.has(row.key) ?? true;
                  const moved = checked
                    ? (selection?.get(row.key) ?? row.sourceQty)
                    : 0;
                  const invalid =
                    row.sourceQty > 0 &&
                    checked &&
                    (!Number.isSafeInteger(moved) ||
                      moved < 1 ||
                      moved > row.sourceQty);
                  return (
                    <tr key={row.key}>
                      <th scope="row">
                        {row.sourceQty > 0 ? (
                          <label className="merge-sku-control">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              aria-label={`Перенести ${row.sku}`}
                              onChange={(event) =>
                                toggleSku(row.key, event.target.checked)
                              }
                            />
                            <span>{row.sku}</span>
                          </label>
                        ) : (
                          row.sku
                        )}
                      </th>
                      <td>{number(row.sourceQty)}</td>
                      <td>
                        {row.sourceQty > 0 ? (
                          <input
                            className="merge-quantity"
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={row.sourceQty}
                            step={1}
                            value={
                              checked
                                ? (quantityDrafts.get(row.key) ?? row.sourceQty)
                                : 0
                            }
                            disabled={busy || !checked}
                            aria-label={`Количество для ${row.sku}`}
                            aria-invalid={invalid || undefined}
                            onChange={(event) =>
                              editQuantity(row.key, event.target.value)
                            }
                          />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td data-increase={!!target && !invalid && moved > 0}>
                        <strong>
                          {target && !invalid
                            ? number(row.targetQty + moved)
                            : "—"}
                        </strong>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!receipt && target && check.allowed && (
          <p className="merge-export-note">
            После закрытия {target.label} этот состав попадёт в отгрузку и
            Excel.
          </p>
        )}
      </div>

      {!receipt && (
        <div className="box-action-footer merge-actions">
          {source && target && check.allowed && (
            <dl
              className={`desk-merge-totals${overCapacity ? " is-over-capacity" : ""}`}
              aria-label="После переноса"
            >
              <div>
                <dt>Переносим</dt>
                <dd>{number(check.movedQty)} шт.</dd>
              </div>
              <div>
                <dt>В {source.label} останется</dt>
                <dd>{number(check.sourceRemaining.qty)} шт.</dd>
              </div>
              <div>
                <dt>{target.label} · заполнение</dt>
                <dd>
                  {fillPercent(target.fill)}% → {fillPercent(check.fill)}%
                </dd>
              </div>
            </dl>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {(overCapacity || !!guidance) && (
            <p
              id={helpId}
              className={`box-guidance${overCapacity || (source && target) ? " is-error" : ""}`}
            >
              {overCapacity
                ? "По расчёту короб переполнится. Подтвердите только после проверки, что весь товар физически помещается."
                : guidance}
            </p>
          )}
          {crossCluster && source && target && check.allowed && (
            <label className="merge-cluster-confirm">
              <input type="checkbox" checked={clusterConfirmed} disabled={busy} onChange={event=>setClusterConfirmed(event.target.checked)}/>
              <span><strong>Перенос между кластерами</strong><br/>Товар поедет в {mergeCartonCity(target).label}. План и выработка исходной поставки сохранятся.</span>
            </label>
          )}
          <Button
            primary
            type="button"
            className="box-primary-action"
            disabled={busy || !check.allowed || (crossCluster && !clusterConfirmed)}
            aria-busy={submitting}
            aria-describedby={overCapacity || guidance ? helpId : undefined}
            onClick={() => void merge()}
          >
            {submitting
              ? "Сохраняем слияние…"
              : overCapacity
                ? "Подтвердить, что помещается"
                : check.allowed && check.sourceRemaining.qty > 0
                  ? "Перенести выбранное"
                  : "Подтвердить слияние"}
          </Button>
        </div>
      )}
    </section>
  );
}
