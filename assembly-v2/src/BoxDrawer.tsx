import { Check, ChevronDown, Plus } from "lucide-react";
import "./desk-cartons.css";
import { sameCartonScope } from "../shared/carton-scope";
import { StockBoxSelect } from "./StockBoxSelect";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { Position, Supply } from "../shared/model";
import { number } from "../shared/model";
import {
  boxCapacity,
  boxingBlockedReason,
  isCartonOverCapacity,
  placementAmounts,
  workBlockedReason,
  type CartonFitConfirmation,
  type ExcessDestination,
} from "../shared/assembly";
import { cartonMergeFingerprint } from "../shared/carton-merge";
import { cartonPrefix, cartonStoreNumber } from "../shared/carton-number";
import type { Workspace } from "./useWorkspace";
import { Button, Dialog, Empty, NativeSelect, Search } from "./ui";
import { useDirty, useDraftNavigation } from "./DraftGuard";
import { CartonDetails } from "./Cartons";
import { ProductPhoto } from "./ProductPhoto";
import { WarehouseStock } from "./WarehouseStock";
import { CartonMerge } from "./CartonMerge";

const boxTabs = [
  { id: "direction", label: "Короба направления" },
  { id: "warehouse", label: "На склад" },
  { id: "merge", label: "Слияние" },
] as const;

export function BoxDrawer({
  initialPositionId,
  onPositionChange,
  supply: directionSupply,
  positions,
  workspace: w,
  inline = false,
  onClose,
  onWork,
}: {
  initialPositionId: string | null;
  onPositionChange?(id: string): void;
  supply: Supply;
  positions: Position[];
  workspace: Workspace;
  inline?: boolean;
  onClose(): void;
  onWork?(positionId: string): void;
}) {
  const state = w.state!;
  const [stockBox, setStockBox] = useState("");
  const [tab, setTab] = useState<(typeof boxTabs)[number]["id"]>("direction");
  const tabsId = useId();
  const warehouse = tab === "warehouse";
  const [employeeId, setEmployeeId] = useState(() => {
    try {
      return sessionStorage.getItem("assembly.v2.employee") || "";
    } catch {
      return "";
    }
  });
  const [positionId, setPositionId] = useState(
    initialPositionId ?? positions.find((p) => p.ready)?.id ?? "",
  );
  const p = positions.find((p) => p.id === positionId);
  const supply =
    state.sourceSupplies?.find((source) => source.id === p?.supplyId) ??
    directionSupply;
  useEffect(() => setStockBox(""), [supply.market, supply.store]);
  const scopeBoxes = state.cartons.filter((c) => sameCartonScope(c, supply));
  const [boxId, setBoxId] = useState(
    () =>
      scopeBoxes.find(
        (c) =>
          c.state === "open" &&
          !c.dispatchId &&
          !c.capacityUnknown &&
          boxCapacity(c.fill, p?.unitsPerBox ?? null) > 0,
      )?.id ?? "",
  );
  const [query, setQuery] = useState("");
  const [newBox, setNewBox] = useState(false);
  const [closed, setClosed] = useState(false);
  const [qty, setQty] = useState("");
  const [excessDestination, setExcessDestination] =
    useState<ExcessDestination>("box");
  const [error, setError] = useState("");
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    drawer.current?.closest(".desk-scroll")?.scrollTo({ top: 0 });
  }, [tab]);
  const saving = useRef(false);
  const safely = useDraftNavigation();
  useDirty(tab === "direction" && !!qty);
  const box = newBox
    ? undefined
    : scopeBoxes.find(
        (c) => c.id === boxId && c.state === "open" && !c.dispatchId,
      );
  const detail = scopeBoxes.find((c) => c.id === detailsId);
  const available = p ? Math.max(0, p.packing - p.boxed) : 0;
  const value = Number(qty);
  const shipmentRemaining = p
    ? Math.max(0, p.plan - p.boxed + (p.warehouseQty || 0))
    : 0;
  const { shipmentQty, warehouseQty, excessQty } = placementAmounts(
    Number.isSafeInteger(value) && value > 0 ? value : 0,
    shipmentRemaining,
    excessDestination,
  );
  const fill =
    (box || newBox) && p?.unitsPerBox
      ? (box?.fill || 0) + shipmentQty / p.unitsPerBox
      : 0;
  const capacity =
    box || newBox
      ? box?.capacityUnknown
        ? 0
        : boxCapacity(box?.fill || 0, p?.unitsPerBox ?? null)
      : 0;
  const placementCapacity =
    excessDestination === "stock" && capacity >= shipmentRemaining
      ? available
      : capacity;
  let prefix = "",
    prefixError = "";
  try {
    prefix = cartonPrefix(supply);
  } catch (e) {
    prefixError =
      e instanceof Error
        ? e.message
        : "Проверьте название и магазин поставки в РИТМ.";
  }
  const blocked = p ? workBlockedReason(p, supply) : "Выберите товар.";
  const itemBlock = p ? boxingBlockedReason(p, supply) : blocked;
  const newBoxBlock =
    blocked ||
    (cartonStoreNumber(supply.store) === null ? itemBlock : prefixError);
  const validQuantity =
    /^\d+$/.test(qty) &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;
  const quantityPrompt = "Введите количество целым числом больше нуля.";
  let placementBlock = closed
    ? "Переключитесь на открытые короба, чтобы добавить товар."
    : itemBlock;
  if (!placementBlock) {
    if (!available) {
      placementBlock = p?.packing
        ? "Вся упаковка уже в коробах. Проверьте состав, если товар нужно переложить."
        : "Сначала запишите упаковку этого товара.";
    } else if (newBox && newBoxBlock) {
      placementBlock = newBoxBlock;
    } else if ((shipmentQty > 0 || !qty) && !box && !newBox) {
      placementBlock = "Выберите открытый короб или нажмите «Новый короб».";
    } else if (!validQuantity) {
      placementBlock = quantityPrompt;
    } else if (value > available) {
      placementBlock = `Упаковано без короба ${number(available)} шт. Уменьшите количество.`;
    } else if (shipmentQty > 0 && box?.capacityUnknown) {
      placementBlock =
        "У товара в этом коробе нет подтверждённой вместимости. Выберите другой короб.";
    } else if (warehouseQty > 0 && !stockBox) {
      placementBlock = "Выберите складской короб для излишка.";
    } else if (
      warehouseQty > 0 &&
      !state.employees.some((e) => e.id === employeeId && e.active)
    ) {
      placementBlock = "Выберите сотрудника для записи товара на склад.";
    }
  }
  const requiresFitConfirmation =
    !placementBlock && shipmentQty > 0 && isCartonOverCapacity(fill);
  const guidance = requiresFitConfirmation
    ? `По норме в коробе есть место для ${number(capacity)} шт. Подтвердите, если ${number(shipmentQty)} шт. физически помещаются.`
    : !qty && placementBlock === quantityPrompt
      ? newBox
        ? "Короб создастся при добавлении первого товара."
        : ""
      : placementBlock;
  const rows = scopeBoxes.filter(
    (c) =>
      (closed ? c.state === "closed" : c.state === "open") &&
      `${c.label} ${c.items.map((i) => i.sku).join(" ")}`
        .toLocaleLowerCase("ru")
        .includes(query.toLocaleLowerCase("ru")),
  );
  const [limit, setLimit] = useState(30);
  function openTab(next: typeof tab) {
    if (next === tab) return;
    setDetailsId(null);
    setTab(next);
  }
  function showClosed(next: boolean) {
    if (closed === next) return;
    safely(() => {
      setClosed(next);
      setDetailsId(null);
      setQty("");
      setLimit(30);
    });
  }
  function close() {
    if (!w.busy) safely(onClose);
  }
  function create() {
    setError("");
    setClosed(false);
    setQuery("");
    setNewBox(true);
    setDetailsId(null);
    setBoxId("");
    setQty("");
    setExcessDestination("box");
    requestAnimationFrame(() => input.current?.focus());
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void add(false);
  }
  async function add(confirmFit: boolean) {
    if (
      !p?.unitsPerBox ||
      placementBlock ||
      w.busy ||
      saving.current ||
      confirmFit !== requiresFitConfirmation
    )
      return;
    saving.current = true;
    setError("");
    try {
      const fitConfirmation: CartonFitConfirmation | undefined = confirmFit
        ? {
            cartonFingerprint: box ? await cartonMergeFingerprint(box) : null,
            shipmentQty,
            unitsPerBox: p.unitsPerBox,
          }
        : undefined;
      const result = await w.command(
        "allocation.place",
        {
          positionId: p.id,
          ...(newBox ? { newCarton: true } : box ? { cartonId: box.id } : {}),
          qty: value,
          excessDestination,
          ...(fitConfirmation ? { fitConfirmation } : {}),
          ...(warehouseQty > 0
            ? {
                employeeId,
                warehouseCartonId: stockBox === "new" ? undefined : stockBox,
                newWarehouseCarton: stockBox === "new",
              }
            : {}),
        },
        warehouseQty > 0
          ? `В направление: ${number(shipmentQty)} шт. На склад: ${number(warehouseQty)} шт.`
          : `Товар добавлен в короб · ${number(value)} шт.`,
        true,
      );
      if (typeof result.warehouseCartonId === "string")
        setStockBox(result.warehouseCartonId);
      setNewBox(false);
      if (result.cartonId) setBoxId(String(result.cartonId));
      setQty("");
      setExcessDestination("box");
      requestAnimationFrame(() => input.current?.focus());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      saving.current = false;
    }
  }
  return (
    <Dialog
      inline={inline}
      title="📦 Короба"
      kicker={`Поставка · ${supply.title}`}
      className={`box-drawer legacy-box-drawer desk-cartons ${warehouse ? "show-warehouse-stock" : ""}${tab === "merge" ? " show-carton-merge" : ""}`}
      busy={w.busy}
      onClose={close}
    >
      <div className="drawer-content" ref={drawer}>
        <div
          className="warehouse-tabs desk-carton-tabs"
          role="tablist"
          aria-label="Назначение коробов"
        >
          {boxTabs.map(({ id, label }, index) => (
            <button
              type="button"
              role="tab"
              key={id}
              id={`${tabsId}-${id}`}
              aria-selected={tab === id}
              aria-controls={tab === id ? `${tabsId}-panel` : undefined}
              tabIndex={tab === id ? 0 : -1}
              disabled={w.busy}
              onClick={() => {
                if (tab !== id) safely(() => openTab(id));
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const offset = e.key === "ArrowRight" ? 1 : -1;
                  const next =
                    (index + offset + boxTabs.length) % boxTabs.length;
                  const nextButton = e.currentTarget.parentElement?.children[
                    next
                  ] as HTMLElement | undefined;
                  safely(() => {
                    openTab(boxTabs[next].id);
                    nextButton?.focus();
                  });
                }
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div
          id={`${tabsId}-panel`}
          role="tabpanel"
          aria-labelledby={`${tabsId}-${tab}`}
          className="desk-carton-content"
        >
          {tab === "merge" ? (
            <CartonMerge cartons={scopeBoxes} scope={supply} workspace={w} />
          ) : warehouse ? (
            <WarehouseStock
              workspace={w}
              supply={supply}
              deskArticle={p?.sku ?? ""}
            />
          ) : (
            <>
              <details
                className="desk-carton-product-picker"
                open={!p || undefined}
              >
                <summary>Сменить товар</summary>
                <NativeSelect
                  label="Товар"
                  id="boxItemSelect"
                  disabled={w.busy}
                  value={positionId}
                  onChange={(e) =>
                    safely(() => {
                      setPositionId(e.target.value);
                      onPositionChange?.(e.target.value);
                      setQty("");
                      setExcessDestination("box");
                      setError("");
                    })
                  }
                >
                  {positions.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku} · {p.name}
                    </option>
                  ))}
                </NativeSelect>
              </details>
              {p ? (
                <>
                  {!inline && (
                    <div className="box-product-card">
                      <ProductPhoto
                        importId={
                          p.photoCatalogImportId ?? p.catalogImportId ?? ""
                        }
                        id={p.catalog?.photoId || null}
                        sourceUrl={p.photoUrl}
                        sku={p.sku}
                        className="box-photo-slot"
                      />
                      <div className="box-product-copy">
                        <strong>{p.sku}</strong>
                        {p.name !== p.sku ? (
                          <span className="box-sku">{p.name}</span>
                        ) : null}
                        <span className="readonly-note">
                          {p.department} ·{" "}
                          {p.unitsPerBox
                            ? `${number(p.unitsPerBox)} шт. / короб`
                            : "Норма короба не задана"}
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="desk-carton-quantities">
                    <span>
                      Упаковано <b>{number(p.packing)}</b> · В коробах{" "}
                      <b>{number(p.boxed)}</b>
                    </span>
                    <strong>Доступно {number(available)} шт.</strong>
                  </div>
                </>
              ) : null}
              <section
                className="box-list-section"
                aria-label={closed ? "Закрытые короба" : "Открытые короба"}
              >
                <div className="desk-carton-tools">
                  <div
                    className="desk-carton-status"
                    role="group"
                    aria-label="Статус короба"
                  >
                    <Button
                      aria-pressed={!closed}
                      disabled={w.busy}
                      onClick={() => showClosed(false)}
                    >
                      Открытые ·{" "}
                      {scopeBoxes.filter((c) => c.state === "open").length}
                    </Button>
                    <Button
                      aria-pressed={closed}
                      disabled={w.busy}
                      onClick={() => showClosed(true)}
                    >
                      Закрытые ·{" "}
                      {scopeBoxes.filter((c) => c.state === "closed").length}
                    </Button>
                  </div>
                  <Button
                    disabled={w.busy || !!newBoxBlock}
                    title={newBoxBlock || undefined}
                    onClick={() => safely(create)}
                  >
                    <Plus size={16} aria-hidden="true" /> Новый короб
                  </Button>
                </div>
                {newBoxBlock && newBoxBlock !== guidance && (
                  <p
                    id="new-box-blocked"
                    className="box-guidance is-error"
                    role="status"
                  >
                    {newBoxBlock}
                  </p>
                )}
                <Search
                  label="Найти номер короба или артикул"
                  value={query}
                  onChange={(q) => {
                    setQuery(q);
                    setLimit(30);
                  }}
                />
                <div className="box-cards">
                  {rows.slice(0, limit).map((c) => {
                    const picked = box?.id === c.id && !closed;
                    const expanded = detailsId === c.id;
                    const percent = Math.round(c.fill * 100);
                    const showDetails = () =>
                      setDetailsId(expanded ? null : c.id);
                    return (
                      <article
                        className={`box-card desk-carton-card${picked ? " is-selected" : ""}`}
                        key={c.id}
                      >
                        <button
                          type="button"
                          className="desk-carton-pick"
                          aria-pressed={closed ? undefined : picked}
                          aria-expanded={closed ? expanded : undefined}
                          disabled={w.busy || (!closed && !!c.dispatchId)}
                          onClick={() => {
                            if (closed) showDetails();
                            else {
                              setBoxId(c.id);
                              setNewBox(false);
                              setError("");
                            }
                          }}
                        >
                          <img
                            src="/carton-desk.png"
                            alt=""
                            className="desk-carton-thumb"
                          />
                          <span className="desk-carton-copy">
                            <strong>{c.label}</strong>
                            <small>
                              {number(c.items.length)} поз. · {number(c.qty)}{" "}
                              шт.
                            </small>
                          </span>
                          <span
                            className="desk-carton-meter"
                            data-overfilled={percent > 100}
                          >
                            <b>
                              {c.capacityUnknown ? "Без нормы" : `${percent}%`}
                            </b>
                            {!c.capacityUnknown && (
                              <progress
                                max={1}
                                value={c.fill}
                                aria-label="Заполнение короба"
                              />
                            )}
                          </span>
                          {picked ? (
                            <Check size={16} aria-label="Выбран" />
                          ) : (
                            <span className={`box-card-badge ${c.state}`}>
                              {c.dispatchId
                                ? "На отгрузку"
                                : closed
                                  ? "Закрыт"
                                  : "Открыт"}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="desk-carton-details-button"
                          onClick={showDetails}
                          aria-expanded={expanded}
                          disabled={w.busy}
                        >
                          {closed ? "Состав короба" : "Состав и закрытие"}{" "}
                          <ChevronDown size={16} aria-hidden="true" />
                        </button>
                        {expanded && detail && (
                          <CartonDetails
                            key={detail.id}
                            inline
                            box={detail}
                            workspace={w}
                            onClose={() => setDetailsId(null)}
                            compact
                          />
                        )}
                      </article>
                    );
                  })}
                </div>
                {!rows.length ? (
                  <Empty
                    title={
                      closed ? "Закрытых коробов нет" : "Открытых коробов нет"
                    }
                  >
                    {query
                      ? "По этому поиску ничего не найдено."
                      : "Откройте новый короб для размещения товара."}
                  </Empty>
                ) : null}
                {rows.length > limit ? (
                  <Button onClick={() => setLimit((n) => n + 30)}>
                    Показать ещё · {rows.length - limit}
                  </Button>
                ) : null}
              </section>
            </>
          )}
          {tab === "direction" && !closed ? (
            <form className="box-action-footer" noValidate onSubmit={submit}>
              <div className="box-placement">
                {newBox && (
                  <p className="box-selected-row">
                    Новый короб <strong>{prefix}…</strong>
                  </p>
                )}
                {guidance && (
                  <p
                    id={
                      newBoxBlock === guidance
                        ? "new-box-blocked"
                        : "box-placement-help"
                    }
                    className={`box-guidance${itemBlock || requiresFitConfirmation ? " is-error" : ""}`}
                    role="status"
                  >
                    {guidance}
                  </p>
                )}
                {excessQty > 0 ? (
                  <>
                    <NativeSelect
                      label="Куда направить излишек?"
                      value={excessDestination}
                      disabled={w.busy}
                      onChange={(e) => {
                        setExcessDestination(
                          e.target.value as ExcessDestination,
                        );
                        setError("");
                      }}
                      hint={
                        warehouseQty > 0
                          ? `В поставку: ${number(shipmentQty)} шт. · На склад: ${number(warehouseQty)} шт.`
                          : `Все ${number(shipmentQty)} шт. — в выбранный короб, включая ${number(excessQty)} шт. сверх плана.`
                      }
                    >
                      <option value="box">В выбранный короб</option>
                      <option value="stock">На склад</option>
                    </NativeSelect>
                  </>
                ) : null}
                {warehouseQty > 0 ? (
                  <>
                    <StockBoxSelect
                      market={supply.market}
                      store={supply.store}
                      value={stockBox}
                      onChange={setStockBox}
                      disabled={w.busy}
                      revision={state.revision}
                    />
                    <NativeSelect
                      label="Кто перемещает на склад"
                      value={employeeId}
                      disabled={w.busy}
                      onChange={(e) => setEmployeeId(e.target.value)}
                    >
                      <option value="">Выберите своё имя</option>
                      {state.employees
                        .filter((e) => e.active)
                        .map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.name}
                          </option>
                        ))}
                    </NativeSelect>
                  </>
                ) : null}
                {p?.ready && available <= 0 && onWork ? (
                  <Button
                    className="box-work-shortcut"
                    disabled={w.busy}
                    onClick={() => safely(() => onWork(p.id))}
                  >
                    Записать упаковку
                  </Button>
                ) : null}
                <div className="box-quantity-field">
                  <label htmlFor="boxQuantityInput">Количество, шт.</label>
                  <input
                    ref={input}
                    className="field"
                    id="boxQuantityInput"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="0"
                    value={qty}
                    readOnly={w.busy}
                    onChange={(e) => setQty(e.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={
                      box || newBox ? "box-error box-capacity" : "box-error"
                    }
                  />
                  <Button
                    disabled={
                      w.busy || available <= 0 || placementCapacity <= 0
                    }
                    onClick={() =>
                      setQty(String(Math.min(available, placementCapacity)))
                    }
                  >
                    Все доступные
                  </Button>
                </div>
                {(box || newBox) && (
                  <>
                    <p className="desk-carton-forecast" id="box-capacity">
                      <span>Заполнение короба</span>
                      <progress
                        max={1}
                        value={fill}
                        aria-label="Заполнение после добавления"
                      />
                      <strong>
                        {Math.round((box?.fill ?? 0) * 100)}% →{" "}
                        {Math.round(fill * 100)}%
                      </strong>
                    </p>
                  </>
                )}
              </div>
              <p className="form-error" role="alert" id="box-error">
                {error}
              </p>
              <Button
                primary
                type={requiresFitConfirmation ? "button" : "submit"}
                className="box-primary-action"
                disabled={w.busy || !!placementBlock}
                aria-describedby={
                  guidance
                    ? newBoxBlock === guidance
                      ? "new-box-blocked"
                      : "box-placement-help"
                    : undefined
                }
                aria-busy={w.busy}
                onClick={
                  requiresFitConfirmation ? () => void add(true) : undefined
                }
              >
                {w.busy
                  ? "Добавляем…"
                  : requiresFitConfirmation
                    ? "Подтвердить и добавить"
                    : newBox
                      ? "Создать и добавить"
                      : "Добавить в короб"}
              </Button>
            </form>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}
