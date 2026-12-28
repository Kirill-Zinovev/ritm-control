import { useEffect, useState, useRef } from "react";
import { Modal } from "./ui";
import { orderStore } from "./supplyDirectionData";
import { localAssemblyUrl } from "./localRitmLinks";
import { shipmentDeadlineDays, shipmentDeadlineInstants } from "./productionForecastModel";
import type { Deadlines } from "../shared/productionPlanning";
import {
  parseSupplyWorkbook,
  parseSupplyText,
  formatSupplyLines,
} from "./supplySpreadsheet";
import type { LiveOrder as Order } from "./livePrinting";
import { saveShipmentAmendment } from "./shipmentAmendmentRequest";
export type EditMode = "meta" | "history" | "batch" | "add" | Order;
type Props = {
  mode: EditMode;
  owner: boolean;
  id: string;
  market: string;
  name: string;
  orders: Order[];
  onRemove?: (o: Order) => void;
  close: () => void;
  saved: (msg: string) => Promise<void>;
};
type Info = {
  imported?: boolean;
  stamp: string;
  name: string;
  market: string;
  shop: string;
  planning: Partial<Deadlines>;
  history: { at: string; actor: string; summary: string[] }[];
};
type Move = {
  id: string;
  stamp: string;
  article: string;
  supplyId: string;
  rowId: string;
  target: string;
  eligible: boolean;
  reasons: string[];
};
const control = "/api/production/control",
  api = "/api/roll-supplies";
async function request<T>(url: string, body?: object): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok === false)
    throw Error(
      data?.message || "Нет подтверждения от сервера. Обновите поставку.",
    );
  return data;
}
const key = (o: Order) => o.sourceId + ":" + o.uid;
const dateLabels = {
  readyAt: "Печать и резка",
  packingAt: "Упаковка",
  shipAt: "Отправка",
} as const;
const message = (e: unknown) =>
  e instanceof Error ? e.message : "Не удалось сохранить";
function rename(name: string, market: string, shop: string) {
  const rest = name
    .replace(/(?:WB|OZON|ОЗОН|ВБ|WILDBERRIES)/giu, "")
    .replace(
      /\(?\s*(?:магазин\s*[12](?!\d)|(?<!\d)[12]\s*(?:[-‑–]\s*)?(?:й|ый)?\s*магазин)\s*\)?/giu,
      " ",
    )
    .trim();
  return market + " " + rest + " (" + shop + " магазин)";
}
export function ShipmentEdit({
  mode,
  id,
  market,
  name,
  owner,
  orders,
  onRemove,
  close,
  saved,
}: Props) {
  const row = typeof mode === "object" ? mode : undefined;
  const [info, setInfo] = useState<Info>(),
    [title, setTitle] = useState(name),
    [shop, setShop] = useState(""),
    [mp, setMp] = useState(market.toUpperCase()),
    [dates, setDates] = useState(() => shipmentDeadlineDays());
  const [qty, setQty] = useState(row ? String(row.quantity) : ""),
    [priority, setPriority] = useState(row ? String(!!row.urgent) : "keep"),
    [urgent, setUrgent] = useState(false),
    [selected, setSelected] = useState<string[]>([]),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [waiting, setWaiting] = useState(false),
    [error, setError] = useState(""),
    [move, setMove] = useState<Move>(),
    [token, setToken] = useState("");
  const retry = useRef({ data: "", id: "" });
  const saving = useRef(false);
  useEffect(() => {
    let stale = false;
    if (id)
      request<Info>(api, { action: "shipmentInfo", shipmentId: id })
        .then((v) => {
          if (stale) return;
          setInfo(v);
          setTitle(v.name.replace(/🔥/gu, "").trim());
          setUrgent(v.name.includes("🔥"));
          setShop(v.shop);
          setMp(v.market);
          setDates(shipmentDeadlineDays(v.planning));
        })
        .catch((e) => {
          if (!stale) setError(message(e));
        });
    return () => {
      stale = true;
    };
  }, [id]);
  async function perform(fn: () => Promise<void>) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setWaiting(false);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      saving.current = false;
      setWaiting(false);
      setBusy(false);
    }
  }
  async function amend(payload: object) {
    if (!info) throw Error("Сначала загрузите поставку.");
    const requestBody = {
      action: "amendShipment", shipmentId: id, stamp: info.stamp,
      explicitWriteApproval: true, ...payload,
    };
    const data = JSON.stringify(requestBody);
    if (retry.current.data !== data) retry.current = { data, id: crypto.randomUUID() };
    return saveShipmentAmendment<{ layoutPending?: boolean }>({
      ...requestBody, operationId: retry.current.id,
    }, { onWaiting: () => setWaiting(true) });
  }
  async function transfer() {
    if (!row) return;
    const dest = row.sourceId === "box-printing" ? "roll" : "box";
    const found =
      move ||
      (await request<{ rows: Move[] }>(control)).rows.find(
        (r) =>
          r.article === row.article &&
          r.supplyId ===
            (row.printingSupplyId || row.spreadsheetId + ":" + row.sheetId) &&
          r.rowId === (row.printingPositionId || row.uid + ":" + row.row),
      );
    if (!found || found.target !== dest)
      throw Error(
        "В справочнике нет подтверждённого маршрута на другой участок. Проверьте карточку товара.",
      );
    if (!found.eligible)
      throw Error(
        found.reasons.join(" · ") ||
          "Перенос недоступен. Проверьте расхождения.",
      );
    const result = await request<{ status: string; confirmation: string }>(
      control,
      {
        id: found.id,
        stamp: found.stamp,
        action: token ? "apply" : "preview",
        confirmation: token || undefined,
      },
    );
    if (!token && result.status === "ready" && result.confirmation) {
      setMove(found);
      setToken(result.confirmation);
      return;
    }
    if (!["applied", "already-applied"].includes(result.status)) {
      setToken("");
      setMove(undefined);
      throw Error("Перенос не подтверждён. Повторите проверку.");
    }
    await saved("Перенос подтверждён. Обновляем состав.");
  }
  async function submit() {
    if (!info) return;
    const payload =
      mode === "meta"
        ? {
            meta: {
              name: title,
              market: mp,
              shop,
              urgent,
              planning: shipmentDeadlineInstants(dates, info.planning),
            },
          }
        : mode === "add"
          ? { add: parseSupplyText(text) }
          : {
              changes: (row
                ? [row]
                : orders.filter((o) => selected.includes(key(o)))
              ).map((o) => ({
                sourceId: o.sourceId,
                uid: o.uid,
                before: o.quantity,
                article: o.article,
                quantity: qty ? Number(qty) : o.quantity,
                urgent: priority === "keep" ? !!o.urgent : priority === "true",
              })),
            };
    const result = await amend(payload);
    await saved(
      "Изменения сохранены в РИТМе. Ожидается подтверждение участков." +
        (result.layoutPending ? " Проверьте задания в Макетах." : ""),
    );
  }
  const target =
    row?.sourceId === "box-printing" ? "в рулонную печать" : "в Бокс";
  return (
    <Modal
      open
      title={
        typeof mode === "object"
          ? mode.article
          : {
              meta: "Редактировать поставку",
              add: "Добавить артикулы",
              batch: "Массовая правка",
              history: "История правок",
            }[mode]
      }
      className="sb-modal"
      onClose={() => {
        if (!busy) close();
      }}
    >
      <div className="sb sb-edit">
        <small>{name}</small>
        {row && (
          <>
            <p>
              {row.machine} · {row.extension} · план {row.quantity} шт.
            </p>
            <a
              target="_blank"
              rel="noreferrer"
              href={
                localAssemblyUrl +
                "?" +
                new URLSearchParams({
                  view: "catalog",
                  catalog_q: row.article,
                  catalog_market: mp,
                  catalog_store: orderStore(row) || shop,
                  catalog_open: "1",
                })
              }
            >
              Открыть товар в справочнике ↗
            </a>
          </>
        )}
        {info && (
          <fieldset disabled={busy || !!token}>
            {mode === "history" &&
              (!info.history.length ? (
                <p>Правок через редактор пока нет.</p>
              ) : (
                info.history.map((v) => (
                  <article key={v.at}>
                    <b>
                      {new Date(v.at).toLocaleString("ru-RU", {
                        timeZone: "Europe/Moscow",
                      })}{" "}
                      МСК · {v.actor}
                    </b>
                    {v.summary.map((s, i) => (
                      <div key={i}>{s}</div>
                    ))}
                  </article>
                ))
              ))}
            {mode === "meta" && (
              <>
                <header>
                  <label>
                    Маркетплейс
                    <select
                      value={mp}
                      onChange={(e) => {
                        setMp(e.target.value);
                        setTitle(rename(title, e.target.value, shop));
                      }}
                    >
                      <option>WB</option>
                      <option>OZON</option>
                    </select>
                  </label>
                  <label>
                    Магазин
                    <select
                      value={shop}
                      onChange={(e) => {
                        setShop(e.target.value);
                        setTitle(rename(title, mp, e.target.value));
                      }}
                    >
                      <option disabled value="">
                        Укажите магазин
                      </option>
                      <option>1</option>
                      <option>2</option>
                    </select>
                  </label>
                </header>
                <label>
                  Внутреннее название с городом
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={urgent}
                    onChange={(e) => setUrgent(e.target.checked)}
                  />{" "}
                  Срочная поставка
                </label>
                {info && (mp !== info.market || shop !== info.shop) && (
                  <p role="alert">Изменятся привязки товаров и коробов. Проверьте и замените этикетки перед отправкой. Работа и количество в коробах сохранятся.</p>
                )}
                <b>Сроки по Москве</b>
                {(Object.keys(dateLabels) as (keyof Deadlines)[]).map((k) => (
                  <label key={k}>
                    {dateLabels[k]}
                    <input
                      type="date"
                      value={dates[k]}
                      onChange={(e) =>
                        setDates({ ...dates, [k]: e.target.value })
                      }
                    />
                  </label>
                ))}
                {(shop !== info.shop || mp !== info.market) && (
                  <p>
                    Проверим карточки всех товаров, маршруты и работу Сборки.
                    При конфликте изменения не сохранятся.
                  </p>
                )}
              </>
            )}
            {mode === "add" && (
              <>
                <label>
                  Excel · артикул и количество
                  <input
                    type="file"
                    accept=".xlsx"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f)
                        void perform(async () =>
                          setText(
                            formatSupplyLines(
                              await parseSupplyWorkbook(await f.arrayBuffer()),
                            ),
                          ),
                        );
                    }}
                  />
                </label>
                <label>
                  Или вставьте по одной позиции на строку
                  <textarea
                    rows={8}
                    placeholder="KV0003.A7612    60"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                </label>
                <small>
                  Станок, участок и расширение возьмём из справочника.
                </small>
              </>
            )}
            {mode === "batch" && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.length === orders.length}
                    onChange={(e) =>
                      setSelected(e.target.checked ? orders.map(key) : [])
                    }
                  />{" "}
                  Выбрать все в текущем списке · {selected.length} из {orders.length}
                </label>
                <div className="sb-checks">
                  {orders.map((o) => (
                    <label key={key(o)}>
                      <input
                        type="checkbox"
                        checked={selected.includes(key(o))}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, key(o)]
                              : selected.filter((s) => s !== key(o)),
                          )
                        }
                      />{" "}
                      {o.article} · {o.quantity} шт.{o.urgent ? " 🔥" : ""}
                    </label>
                  ))}
                </div>
              </>
            )}
            {(row || mode === "batch") && (
              <>
                <label>
                  {row
                    ? "Количество, шт."
                    : "Новое количество для каждого выбранного артикула"}
                  <input
                    type="number"
                    min="1"
                    value={qty}
                    placeholder="Без изменения"
                    onChange={(e) => setQty(e.target.value)}
                  />
                </label>
                <label>
                  Срочность
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value)}
                  >
                    {!row && <option value="keep">Без изменения</option>}
                    <option value="true">🔥 Срочно</option>
                    <option value="false">Обычная</option>
                  </select>
                </label>
              </>
            )}
          </fieldset>
        )}
        {error && <p role="alert">{error}</p>}
        {waiting && <p role="status">Ожидаем завершения другой записи. Сохранение продолжится автоматически…</p>}
        {row && owner && info?.imported && (
          <div>
            <p>Перед первым переносом нужно сверить старую поставку с Печатью и Сборкой. Состав и тиражи сохранятся.</p>
            <button disabled={busy || qty !== String(row.quantity) || priority !== String(!!row.urgent)}
              onClick={() => perform(async () => {
                await amend({adopt:true});
                await saved("Поставка подключена. Откройте артикул для проверки переноса.");
              })}>Подключить поставку для переноса</button>
          </div>
        )}
        {row && owner && info && !info.imported && (
          <div>
            {token && (
              <p>
                Перенести {row.article} {target} по справочнику? Тираж останется{" "}
                {row.quantity} шт.
              </p>
            )}
            <button
              disabled={
                busy ||
                qty !== String(row.quantity) ||
                priority !== String(!!row.urgent)
              }
              onClick={() => perform(transfer)}
            >
              {token ? "Подтвердить перенос" : "Проверить перенос " + target}
            </button>
          </div>
        )}
        <footer>
          <button disabled={busy} onClick={close}>
            Закрыть
          </button>
          {row && onRemove && !token && (
            <button
              disabled={busy}
              onClick={() => {
                close();
                onRemove(row);
              }}
            >
              Снять с плана
            </button>
          )}
          {id && mode !== "history" && !token && (
            <button
              className="primary"
              disabled={
                !info ||
                busy ||
                (!!row && !qty) ||
                (mode === "batch" && !selected.length) ||
                (mode === "add" && !text.trim())
              }
              onClick={() => perform(submit)}
            >
              {waiting ? "Ожидаем запись…" : busy ? "Сохраняем…" : "Сохранить"}
            </button>
          )}
        </footer>
      </div>
    </Modal>
  );
}
