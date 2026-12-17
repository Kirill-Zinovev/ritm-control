import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  Check,
  CircleCheck,
  CircleX,
  PackageCheck,
  Plus,
  Printer,
  RefreshCw,
  ScanBarcode,
  Search,
  X,
  ZoomIn,
} from "lucide-react";
import { catalogKey, type CatalogPage } from "../../shared/catalog";
import { missingLabelFields } from "../../shared/product-label-fields";
import {
  moscowDay,
  outcomes,
  returnCard,
  returnEmployees,
  returnQuery,
  sheetCount,
  type ReturnCard,
  type ReturnCommand,
  type ReturnEmployee,
} from "../../shared/returns";
import { Barcode } from "../CatalogProductPreview";
import { catalogRequest, type WithCatalogThumbnail } from "../catalog-client";
import { generateProductLabel } from "../generate-product-label";
import { ProductPhoto } from "../ProductPhoto";
import { Button, Dialog } from "../ui";
import { Boxes, BoxContents, Productivity } from "./ReturnWarehouse";
import { useReturns } from "./useReturns";
import "./returns.css";

type Card = WithCatalogThumbnail<ReturnCard>;
const tabs = ["Приёмка", "Мои короба", "Выработка"] as const;
type Tab = (typeof tabs)[number];

function Photo({ card }: { card: Card }) {
  return (
    <ProductPhoto
      importId={card.importId}
      id={card.photoId}
      sku={card.sku}
      sourceUrl={card.photoUrl}
      thumbnailUrl={card.thumbnailUrl || undefined}
    />
  );
}

async function printBarcode(card: Card) {
  const popup = window.open("", "_blank");
  if (!popup) throw new Error("Разрешите всплывающие окна для печати.");
  popup.opener = null;
  try {
    const doc = popup.document;
    doc.title = "ШК · " + card.sku;
    const style = doc.createElement("style");
    style.textContent = "@page{size:58mm 40mm;margin:0}body{margin:0}img{display:block;width:58mm;height:40mm}";
    doc.head.append(style);
    const image = doc.createElement("img");
    image.alt = card.sku;
    const url = URL.createObjectURL(await generateProductLabel(card));
    image.src = url;
    doc.body.append(image);
    try {
      await image.decode();
    } finally {
      URL.revokeObjectURL(url);
    }
    popup.focus();
    popup.print();
  } catch (e) {
    popup.close();
    throw e;
  }
}

function Intake({ employee, tab, onTab }: { employee: ReturnEmployee; tab: Tab; onTab: (next: Tab) => void }) {
  const [day, setDay] = useState(moscowDay);
  const { state, error, refresh } = useReturns(tab === "Приёмка" ? moscowDay() : day, employee);
  const box = state?.boxes.find((item) => item.current);
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Card[]>([]);
  const [searching, setSearching] = useState(false);
  const [card, setCard] = useState<Card>();
  const [checked, setChecked] = useState<number[]>([]);
  const [labelled, setLabelled] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [message, setMessage] = useState("");
  const [warning, setWarning] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ReturnCommand>();
  const [retry, setRetry] = useState<ReturnCommand>();
  const count = sheetCount(card || null);
  const missing = card ? missingLabelFields(card) : [];
  const code = returnQuery(query);
  function reset(value: string) {
    setQuery(value);
    setMatches([]);
    setSearching(returnQuery(value).length >= 2);
    setCard(undefined);
    setChecked([]);
    setLabelled(false);
    setWarning("");
    setMessage("");
  }
  useEffect(() => {
    if (code.length < 2 || card) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await catalogRequest<CatalogPage>(
          "/api/catalog?q=" + encodeURIComponent(code),
          undefined,
          request.signal,
        );
        if (request.signal.aborted) return;
        const cards: Card[] = result.items;
        const exact = cards.filter((row) => [row.sku, row.barcode].some((s) => s && catalogKey(s) === code));
        if (result.total === 1 && exact.length === 1) setCard(exact[0]);
        else if (result.total === cards.length && exact.length === 1 && catalogKey(exact[0].barcode) === code)
          setCard(exact[0]);
        else setMatches(cards);
      } catch (e) {
        if (!request.signal.aborted) setWarning(e instanceof Error ? e.message : "Не удалось открыть справочник.");
      } finally {
        if (!request.signal.aborted) setSearching(false);
      }
    }, 220);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [code, card, query]);
  function command(action: ReturnCommand["action"]): ReturnCommand {
    return {
      requestId: crypto.randomUUID(),
      employee,
      action,
      carton: box ? Number(box.id) : null,
      version: box?.version ?? 0,
      code: action === "close" ? "" : code,
      card: action !== "close" && card ? returnCard(card) : null,
      checked: action === "close" ? [] : checked,
      labelled,
    };
  }
  async function save(input: ReturnCommand) {
    if (busy) return;
    setBusy(true);
    setConfirm(undefined);
    setWarning("");
    setMessage("");
    try {
      const result = await fetch("/api/returns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const answer = await result.json();
      if (!result.ok || !answer.ok) {
        if (result.status < 500) {
          setRetry(undefined);
          refresh();
          setWarning(answer.error || "Обновите данные.");
          return;
        }
        throw Error();
      }
      setRetry(undefined);
      if (input.action !== "close") reset("");
      setMessage(
        input.action === "close"
          ? "ВОЗ" + input.carton + " закрыт. Короб доступен на складе."
          : (input.card?.sku || input.code) + " · " + outcomes[input.action] + " · 1 шт.",
      );
      refresh();
      requestAnimationFrame(() => field.current?.focus());
    } catch {
      setRetry(input);
      setWarning("Нет подтверждения записи. Повторите запрос — товар не задвоится.");
    } finally {
      setBusy(false);
    }
  }
  const locked = busy || !!retry;
  const blocked = locked || !!error || !state;
  if (tab !== "Приёмка")
    return (
      <section className="rv-panel">
        <div className="rv-bar">
          <h2>{tab}</h2>
          <label>
            {tab === "Мои короба" ? "Дата закрытия" : "Дата работы"}, МСК{" "}
            <input type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
          </label>
          <Button onClick={refresh}>
            <RefreshCw size={17} />
            Обновить
          </Button>
        </div>
        {error && <p role="alert">{error}</p>}
        {state ? (
          tab === "Мои короба" ? (
            <Boxes boxes={state.boxes} />
          ) : (
            <Productivity lines={state.lines} />
          )
        ) : (
          !error && <p role="status">Загружаем…</p>
        )}
      </section>
    );
  return (
    <>
      {(message || warning || error) && (
        <div role={warning || error ? "alert" : "status"} className="rv-message">
          {warning || error || message}
          {retry ? (
            <Button disabled={busy} onClick={() => void save(retry)}>
              Повторить запрос
            </Button>
          ) : error ? (
            <Button onClick={refresh}>Обновить</Button>
          ) : null}
        </div>
      )}
      <div className="rv-columns">
        <section className="rv-panel rv-intake">
          <div className="rv-search">
            <Search />
            <input
              autoFocus
              ref={field}
              disabled={locked}
              maxLength={150}
              aria-label="Артикул или штрихкод"
              placeholder="Артикул или штрихкод"
              autoComplete="off"
              value={query}
              onChange={(e) => reset(e.target.value)}
            />
            {query && (
              <button
                aria-label="Очистить"
                disabled={locked}
                onClick={() => {
                  reset("");
                  field.current?.focus();
                }}
              >
                <X />
              </button>
            )}
            <button
              aria-label="Сканировать в поле поиска"
              onClick={() => {
                field.current?.focus();
                field.current?.select();
              }}
            >
              <ScanBarcode />
            </button>
          </div>
          <div className="rv-review">
            <button disabled={blocked || !code || searching} onClick={() => setConfirm(command("review"))}>
              {card ? "На проверку" : "Не нашли товар? На проверку"}
            </button>
          </div>
          {!card ? (
            searching ? (
              <p role="status">Ищем в справочнике…</p>
            ) : matches.length ? (
              <div className="rv-matches">
                <h3>Выберите товар и магазин</h3>
                {matches.map((item) => (
                  <button
                    key={item.id}
                    disabled={locked}
                    onClick={() => {
                      setCard(item);
                      setQuery(item.sku);
                      setMatches([]);
                    }}
                  >
                    <Photo card={item} />
                    <span>
                      <b>{item.sku}</b> · {item.market} · Магазин {item.store}
                      <small>{item.name}</small>
                      {item.barcode}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="rv-empty">
                <ScanBarcode size={58} />
                <h2>{code.length < 2 ? "Найдите товар" : "Товар не найден"}</h2>
                <p>
                  {code.length < 2
                    ? "Введите артикул с листа или отсканируйте штрихкод."
                    : "Проверьте артикул или отложите товар на проверку."}
                </p>
              </div>
            )
          ) : (
            <>
              <div className="rv-product">
                <div>
                  <button className="rv-photo" aria-label="Увеличить фото" onClick={() => setZoom(true)}>
                    <Photo card={card} />
                    <ZoomIn />
                  </button>
                  <span className="rv-source">
                    <CircleCheck size={18} />
                    Из справочника РИТМ
                  </span>
                </div>
                <div className="rv-details">
                  <h2>{card.sku}</h2>
                  <div className="rv-market">
                    <b className={card.market.toLowerCase()}>{card.market}</b>Магазин {card.store || "не указан"}
                  </div>
                  <p>{card.name}</p>
                  <div className="rv-spec">
                    {[
                      ["Размер", card.size],
                      ["Упаковка", card.packaging],
                      ["Листов", count],
                    ].map(([label, v]) => (
                      <div key={label}>
                        {label}
                        <strong>{v || "—"}</strong>
                      </div>
                    ))}
                  </div>
                  <div className="rv-bar">
                    <h3>Комплектность</h3>
                    <b>{count ? checked.length + " из " + count : "Нет данных"}</b>
                  </div>
                  {!count && <p role="alert">Уточните число листов в справочнике или отправьте на проверку.</p>}
                  <div className="rv-sheets">
                    {Array.from({ length: count }, (_, i) => i + 1).map((n) => (
                      <button
                        disabled={locked}
                        key={n}
                        aria-pressed={checked.includes(n)}
                        onClick={() =>
                          setChecked((prev) => (prev.includes(n) ? prev.filter((v) => v !== n) : [...prev, n]))
                        }
                      >
                        <span>{checked.includes(n) && <Check size={16} />}</span>Лист {n}
                      </button>
                    ))}
                  </div>
                  <div className="rv-label">
                    <strong>Внутренний ШК товара</strong>
                    <div className="rv-bar">
                      <Barcode value={card.barcode} />
                      <Button
                        disabled={locked || !!missing.length}
                        onClick={async () => {
                          setBusy(true);
                          setWarning("");
                          try {
                            await printBarcode(card);
                          } catch (e) {
                            setWarning(e instanceof Error ? e.message : "Ошибка печати.");
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Printer size={20} />
                        Печать ШК
                      </Button>
                    </div>
                    {missing.length ? (
                      <small role="alert">Не заполнено — {missing.join(", ")}</small>
                    ) : (
                      <label className="rv-check">
                        <input
                          type="checkbox"
                          disabled={locked}
                          checked={labelled}
                          onChange={(e) => setLabelled(e.target.checked)}
                        />
                        ШК наклеен на товар
                      </label>
                    )}
                  </div>
                </div>
              </div>
              <div className="rv-actions">
                <Button
                  className="rv-warn"
                  disabled={blocked || (!!count && checked.length === count)}
                  onClick={() => setConfirm(command("incomplete"))}
                >
                  <AlertTriangle size={20} />
                  Некомплект
                </Button>
                <Button danger disabled={blocked} onClick={() => setConfirm(command("defect"))}>
                  <CircleX size={20} />
                  Брак
                </Button>
                <Button
                  primary
                  disabled={blocked || !count || checked.length !== count || !labelled || !!missing.length}
                  onClick={() => void save(command("accept"))}
                >
                  <Plus />
                  Добавить в {box?.label ?? "новый короб"} · 1 шт.
                </Button>
              </div>
            </>
          )}
        </section>
        <section className="rv-panel rv-current">
          <div className="rv-bar">
            <h2>Текущий короб</h2>
            <button aria-label="Обновить короб" onClick={refresh} disabled={locked}>
              <RefreshCw size={18} />
            </button>
          </div>
          {state ? (
            box ? (
              <>
                <div className="rv-banner">
                  <Box size={46} />
                  <strong>{box.label}</strong>
                  <b>Открыт</b>
                  <strong>{box.qty} шт.</strong>
                </div>
                <h3>Состав короба</h3>
                <BoxContents box={box} />
                <div className="rv-footer">
                  <Button disabled={blocked} onClick={() => setConfirm(command("close"))}>
                    <PackageCheck />
                    Закрыть короб
                  </Button>
                </div>
              </>
            ) : (
              <div className="rv-empty">
                <Box size={60} />
                <h3>Новый короб</h3>
                <p>При добавлении первого товара короб получит свободный номер ВОЗ.</p>
                <Button onClick={() => onTab("Мои короба")}>Мои короба</Button>
              </div>
            )
          ) : (
            !error && <p>Загружаем короб…</p>
          )}
        </section>
      </div>
      {zoom && card && (
        <Dialog title={card.sku} className="rv-zoom" onClose={() => setZoom(false)}>
          <Photo card={card} />
        </Dialog>
      )}
      {confirm && (
        <Dialog
          title={confirm.action === "close" ? "Закрыть ВОЗ" + confirm.carton + "?" : "Подтвердите результат"}
          onClose={() => setConfirm(undefined)}
        >
          <p>
            {confirm.action === "close"
              ? confirm.version + " шт. Короб попадёт в отчёт склада. Следующий короб откроется с первым товаром."
              : (confirm.card?.sku || confirm.code) +
                " · " +
                outcomes[confirm.action] +
                ". Товар останется вне короба."}
          </p>
          {confirm.action === "incomplete" && !!count && (
            <p>
              Отсутствуют листы{" "}
              {Array.from({ length: count }, (_, i) => i + 1)
                .filter((n) => !checked.includes(n))
                .join(", ")}
            </p>
          )}
          <div className="actions">
            <Button onClick={() => setConfirm(undefined)}>Назад</Button>
            <Button primary disabled={blocked} onClick={() => void save(confirm)}>
              Подтвердить
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

export default function Returns({ onBack }: { onBack: () => void }) {
  const [employee, setEmployee] = useState<ReturnEmployee>();
  const [tab, setTab] = useState<Tab>("Приёмка");
  return (
    <div className="rv rv-desk">
      <header>
        <div className="rv-nav">
          <button onClick={onBack} title="Перейти в Сборку">
            <b>RITM</b> Возвраты
          </button>
          {employee ? (
            <>
              <nav aria-label="Возвраты">
                {tabs.map((t) => (
                  <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
                    {t}
                  </button>
                ))}
              </nav>
              <button
                onClick={() => {
                  setEmployee(undefined);
                  setTab("Приёмка");
                }}
              >
                <span aria-hidden="true" className="rv-avatar">
                  {employee[0]}
                </span>
                {employee} · Сменить
              </button>
              <button onClick={onBack}>В Сборку</button>
            </>
          ) : (
            <button onClick={onBack}>
              <ArrowLeft size={18} />В Сборку
            </button>
          )}
        </div>
        <h1>{tab === "Приёмка" ? "Приёмка возвратов" : tab}</h1>
      </header>
      <main>
        {employee ? (
          <Intake key={employee} employee={employee} tab={tab} onTab={setTab} />
        ) : (
          <section className="rv-panel rv-staff">
            <h2>Кто принимает возвраты?</h2>
            {returnEmployees.map((person) => (
              <button
                key={person}
                onClick={() => {
                  setEmployee(person);
                  setTab("Приёмка");
                }}
              >
                <span aria-hidden="true" className="rv-avatar">
                  {person[0]}
                </span>
                {person}
              </button>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}
