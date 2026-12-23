import { useState } from "react";
import { warehouseCity } from "../shared/warehouse-filter";
import { ManagerPanel } from "./ManagerPanel";
import type { Carton } from "../shared/model";
import { countLabel, number } from "../shared/model";
import type { Workspace } from "./useWorkspace";
import { Button, Dialog, Empty, Field, NativeSelect, Pagination, Search } from "./ui";
import { CartonProduct } from "./CartonProduct";
import { Printer } from "lucide-react";
import { CartonLabel } from "./CartonLabel";
export function CartonDetails({
  box,
  workspace: w,
  onClose,
  onReopened,
  inline=false,
  compact=false,
}: {
  box: Carton;
  workspace: Workspace;
  onClose(): void;
  onReopened?(cartonId: string): void;
  inline?:boolean;
  compact?:boolean;
}) {
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmReopen, setConfirmReopen] = useState<Pick<Carton, "closedAt"> | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [allItems,setAllItems]=useState(false);
  const [printing,setPrinting]=useState(false);
  const current = w.state?.cartons.find((b) => b.id === box.id) ?? box;
  const canReopen = !!onReopened && current.state === "closed" && !current.dispatchId;
  async function close() {
    try {
      await w.command(
        "carton.close",
        {
          cartonId: current.id,
          items: current.items
            .map((i) => ({ id: i.id, qty: i.qty }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        },
        `${current.label} закрыт. Он ещё не отправлен.`,
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function extract() {
    try {
      await w.command(
        "allocation.remove",
        { allocationId: remove, reason },
        "Товар извлечён из короба. История сохранена.",
      );
      setRemove(null);
      setReason("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function reopen() {
    if (!confirmReopen || !canReopen) return;
    setError("");
    try {
      await w.command(
        "carton.reopen",
        { cartonId: current.id, closedAt: confirmReopen.closedAt },
        `${current.label} снова открыт у сборщиков.`,
      );
      setConfirmReopen(null);
      onReopened?.(current.id);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const Surface = inline ? ManagerPanel : Dialog;
  const status = current.state === "open" ? "Открыт" : "Закрыт";
  const items = inline && !allItems ? current.items.slice(0, 3) : current.items;
  const extractButton = (id: string) => (
    <Button
      onClick={() => {
        setRemove(id);
        setReason("");
        setError("");
      }}
      disabled={w.busy}
    >
      Извлечь
    </Button>
  );
  const showMore = inline && current.items.length > 3 && (
    <Button onClick={() => setAllItems(!allItems)}>
      {compact
        ? allItems ? "Свернуть список" : `Показать ещё · ${current.items.length - 3}`
        : allItems ? "Свернуть состав" : `Показать весь состав · ${current.items.length}`}
    </Button>
  );
  const details = (
    <>
      {compact ? <header className="desk-carton-contents-heading">
        <h3>Состав короба · {number(current.items.length)}</h3>
        <span className={`box-card-badge ${current.state}`}>{current.dispatchId ? "На отгрузку" : status}</span>
      </header> : inline ? (
        <>
          <CartonDestination box={current} full />
          <div className="carton-fill-summary">
            <strong>{current.capacityUnknown ? "Вместимость не уточнена" : `Заполнение · ${Math.round(current.fill * 100)}%`}</strong>
            <strong>{number(current.qty)} шт.</strong>
            {!current.capacityUnknown && <progress max={1} value={current.fill} aria-label="Заполнение выбранного короба" />}
          </div>
          <h3 className="carton-composition-heading">Состав короба · {current.items.length}</h3>
        </>
      ) : (
        <>
          <p className="muted">
            {current.market} · {current.store} · {current.destination}
          </p>
          <div className="box-summary">
            <strong>{number(current.qty)} шт.</strong>
            <span>
              {current.capacityUnknown
                ? "Вместимость не уточнена"
                : `Заполнен на ${Math.round(current.fill * 100)}%`}
            </span>
          </div>
        </>
      )}
      {compact ? (
        <ul className="desk-carton-items" aria-label={`Товары в коробе ${current.label}`}>
          {items.map(item => (
            <li key={item.id}>
              <CartonProduct item={item} />
              <strong className="carton-item-quantity">{number(item.qty)} шт.</strong>
              {current.state === "open" && extractButton(item.id)}
            </li>
          ))}
        </ul>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Товар / поставка</th>
                <th>Количество</th>
                {current.state === "open" && <th>Действие</th>}
              </tr>
            </thead>
            <tbody>
              {items.map(item => (
                <tr key={item.id}>
                  <td><CartonProduct item={item} /></td>
                  <td><strong className="carton-item-quantity">{number(item.qty)} шт.</strong></td>
                  {current.state === "open" && <td>{extractButton(item.id)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!compact && showMore}
      {!current.items.length ? (
        <p className="muted">
          В коробе пока нет товаров. Добавьте их на экране сборки.
        </p>
      ) : null}
      {remove ? (
        <form
          className="stack callout"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void extract();
          }}
        >
          <Field
            label="Почему извлекаем товар"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            error={error || undefined}
          />
          <p className="muted">
            Извлечётся выбранное вложение целиком. Упаковка останется
            записанной.
          </p>
          <div className="actions">
            <Button onClick={() => setRemove(null)}>Отмена</Button>
            <Button type="submit" disabled={w.busy || reason.trim().length < 3}>
              Извлечь вложение
            </Button>
          </div>
        </form>
      ) : null}
      {error && !remove ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      {current.state === "open" && !remove && (!inline || confirmClose) ? (
        <div className="stack">
          {confirmClose ? (
            <div className="callout">
              <p>
                Проверьте состав: {number(current.qty)} шт.,{" "}
                {countLabel(current.items.length, [
                  "вложение",
                  "вложения",
                  "вложений",
                ])}
                . После закрытия добавлять товары нельзя. Короб останется на
                складе до отгрузки.
              </p>
              <div className="actions">
                <Button onClick={() => setConfirmClose(false)}>
                  Вернуться к составу
                </Button>
                <Button primary disabled={w.busy} onClick={() => void close()}>
                  Закрыть короб
                </Button>
              </div>
            </div>
          ) : (
            <Button
              primary
              disabled={w.busy || !current.qty}
              onClick={() => setConfirmClose(true)}
            >
              Проверить и закрыть короб
            </Button>
          )}
        </div>
      ) : null}
      {canReopen && <div className="stack">
        {confirmReopen ? <div className="callout">
          <p>Короб снова появится у сборщиков в списке открытых. Содержимое сохранится.</p>
          <div className="actions">
            <Button disabled={w.busy} onClick={() => { setConfirmReopen(null); setError(""); }}>Отмена</Button>
            <Button primary disabled={w.busy} onClick={() => void reopen()}>Открыть короб</Button>
          </div>
        </div> : <Button disabled={w.busy} onClick={() => {
          setError("");
          setConfirmReopen({ closedAt: current.closedAt });
        }}>Открыть для исправления</Button>}
      </div>}
      {onReopened && current.state === "closed" && current.dispatchState === "draft" && (
        <p className="muted">Чтобы открыть короб, сначала отмените подготовленную отгрузку.</p>
      )}
      {inline && (
        <div className={compact ? "desk-carton-contents-actions" : "carton-label-action"}>
          {compact ? showMore : <Button onClick={() => setPrinting(true)}><Printer size={17} />Этикетка короба</Button>}
          {current.state === "open" && !remove && !confirmClose && (
            <Button primary disabled={w.busy || !current.qty} onClick={() => setConfirmClose(true)}>
              Закрыть короб
            </Button>
          )}
        </div>
      )}
      {printing && <CartonLabel box={current} onClose={()=>setPrinting(false)}/>}
    </>
  );
  return compact ? (
    <section className="legacy-carton-details desk-carton-contents" aria-label={`Состав ${current.label}`}>
      {details}
    </section>
  ) : (
    <Surface
      title={inline ? current.label : `${current.label} · ${status}`}
      {...(inline && { badge: <span className={`carton-state ${current.state}`}>{status}</span> })}
      className="legacy-carton-details"
      busy={w.busy}
      onClose={onClose}
    >
      {details}
    </Surface>
  );
}

function shopLabel(store: string) {
  if (!store) return "Магазин не определён";
  return /^\d+$/.test(store) ? `Магазин ${store}` : store;
}

function CartonDestination({ box, full = false }: { box: Carton; full?: boolean }) {
  const city = warehouseCity(box).label;
  return (
    <div className="carton-destination" title={box.destination}>
      <span className={`market-pill ${box.market.toLowerCase()}`}>{box.market}</span>
      <span>{full && box.destination ? box.destination : city} · {shopLabel(box.store)}</span>
    </div>
  );
}

const cartonStates = [["open", "Открытые"], ["closed", "Закрытые"], ["", "Все"]];
const pageSize = 30;

export function Cartons({ workspace: w }: { workspace: Workspace }) {
  const [search, setSearch] = useState("");
  const [city, setCity] = useState("");
  const [market, setMarket] = useState("");
  const [shop, setShop] = useState("");
  const [status, setStatus] = useState("open");
  const [page, setPage] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const state = w.state;
  if (!state) return null;
  const cities = [...new Map(state.cartons.map(box => {
    const city = warehouseCity(box);
    return [city.key, city] as const;
  })).values()].sort((a, b) => a.label.localeCompare(b.label, "ru"));
  const destinations = state.cartons.filter(box =>
    (!city || warehouseCity(box).key === city) && (!market || box.market === market));
  const shops = [...new Set(destinations.map(box => box.store))].sort();
  const query = search.trim().toLocaleLowerCase("ru-RU");
  const matches = destinations.filter(box =>
    (!shop || box.store === shop) &&
    (!query || [box.label, box.destination, ...box.items.map(item => item.sku)].join(" ").toLocaleLowerCase("ru-RU").includes(query)));
  const boxes = matches.filter(box => !status || box.state === status);
  const pg = Math.min(page, Math.max(0, Math.ceil(boxes.length / pageSize) - 1));
  const visible = boxes.slice(pg * pageSize, (pg + 1) * pageSize);
  const selected = openId === "" ? undefined : visible.find(box => box.id === openId) ?? visible[0];

  function selectPage(next: number) {
    setPage(next);
    setOpenId(null);
  }

  return (
    <main className="content manager-cartons">
      <div className="manager-heading">
        <h1>Короба</h1>
        <p className="sr-only">Состав и заполнение коробов, которые ещё не отправлены.</p>
      </div>
      <div className="toolbar">
        <Search label="Номер короба или артикул" value={search} onChange={v => { setSearch(v); selectPage(0); }} />
        <NativeSelect label="Город" value={city} onChange={e => { setCity(e.target.value); setShop(""); selectPage(0); }}>
          <option value="">Все города</option>
          {cities.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
        </NativeSelect>
        <NativeSelect label="Магазин" value={shop} onChange={e => { setShop(e.target.value); selectPage(0); }}>
          <option value="">Все магазины</option>
          {shops.map(s => <option key={s} value={s}>{shopLabel(s)}</option>)}
        </NativeSelect>
        <NativeSelect label="Маркетплейс" value={market} onChange={e => { setMarket(e.target.value); setShop(""); selectPage(0); }}>
          <option value="">Маркетплейс</option><option>OZON</option><option>WB</option>
        </NativeSelect>
      </div>
      <div className="tabs">
        {cartonStates.map(([key, label]) => (
          <button type="button" className="tab" key={key} aria-pressed={status === key}
            onClick={() => { setStatus(key); selectPage(0); }}>{label}</button>
        ))}
      </div>
      {boxes.length ? (
        <div className="cartons-workspace">
          <section className="cartons-list-pane">
            <div className="table-scroll">
              <table className="manager-carton-table">
                <thead>
                  <tr><th>Короб</th><th>Направление</th><th>Товаров</th><th>Заполнение</th></tr>
                </thead>
                <tbody>
                  {visible.map(box => (
                    <tr key={box.id} className={selected?.id === box.id ? "is-selected" : ""}
                      onClick={event => {
                        setOpenId(box.id);
                        const panel = event.currentTarget.closest(".cartons-workspace");
                        if (window.matchMedia("(max-width: 1050px)").matches) {
                          requestAnimationFrame(() => panel?.querySelector(".manager-detail")?.scrollIntoView({ block: "start" }));
                        }
                      }}>
                      <td>
                        <button type="button" className="text-action carton-select" aria-pressed={selected?.id === box.id}>{box.label}</button>
                        {box.dispatchId ? <small>На отгрузке</small> : !status && <small>{box.state === "open" ? "Открыт" : "Закрыт"}</small>}
                      </td>
                      <td><CartonDestination box={box} /></td>
                      <td className="numeric" title={countLabel(box.items.length, ["вложение", "вложения", "вложений"])}>{number(box.qty)} шт.</td>
                      <td>
                        {box.capacityUnknown ? "Норма не уточнена" : (
                          <div className="carton-fill">
                            <progress max={1} value={box.fill} aria-label={`Заполнение ${box.label}`} />
                            {Math.round(box.fill * 100)}%
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={pg} size={pageSize} total={boxes.length} onChange={selectPage} />
          </section>
          {selected && <CartonDetails key={selected.id} inline box={selected} workspace={w} onClose={() => setOpenId("")}
            onReopened={id => {
              const index = matches.filter(box => box.state === "open" || box.id === id).findIndex(box => box.id === id);
              setStatus("open");
              setPage(Math.max(0, Math.floor(index / pageSize)));
              setOpenId(id);
            }} />}
        </div>
      ) : (
        <Empty title="Коробов по выбранным фильтрам нет">
          <Button onClick={() => { setSearch(""); setCity(""); setMarket(""); setShop(""); setStatus(""); selectPage(0); }}>Сбросить фильтры</Button>
        </Empty>
      )}
    </main>
  );
}
