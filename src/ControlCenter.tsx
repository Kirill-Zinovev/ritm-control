import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Box,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Layers,
  LockKeyhole,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { localAssemblyUrl, localPrintingUrl } from "./localRitmLinks";
import { Modal } from "./ui";
import "./controlCenter.css";

type Dept = "box" | "roll";
type Row = {
  id: string;
  stamp: string;
  article: string;
  market: string;
  shop: string;
  plan: number;
  shipment: string;
  department: Dept;
  target?: Dept;
  current: string;
  expected: string;
  productName: string;
  photoUrl: string;
  size: string;
  sheets: number | null;
  area: number;
  printed?: number;
  cut?: number;
  packed?: number;
  boxed?: number;
  sent?: number;
  layout: string;
  status: string;
  busy: boolean;
  eligible: boolean;
  reasons: string[];
  supplyId: string;
  rowId: string;
  assemblyOk: boolean;
  printOk: boolean;
};
type Log = {
  article: string;
  market: string;
  shop: string;
  at: string;
  text: string;
};
type Report = {
  at: number;
  checkedAt: number;
  issues?: number;
  assemblySync: string;
  sections: { type: Dept | "assembly"; received: number; total: number }[];
  rows: Row[];
  history: Log[];
};
type Review = { row: Row; confirmation?: string; note?: string };
const names = { box: "Бокс", roll: "Рулонная печать", assembly: "Сборка" };
const icons = { box: Box, roll: Layers, assembly: PackageCheck };
const date = (v: number | string) =>
  v
    ? new Date(v).toLocaleString("ru-RU", {
        timeZone: "Europe/Moscow",
        dateStyle: "short",
        timeStyle: "short",
      }) + " МСК"
    : "Нет отметки";
const url = "/api/production/control";
const message = (e: unknown) =>
  e instanceof Error ? e.message : "Не удалось проверить данные";
const normalize = (s: string, m: string) =>
  m === "OZON"
    ? s
        .trim()
        .toUpperCase()
        .replace(/\(OZ\)$/, "")
        .trim()
    : s.trim().toUpperCase();
async function request<T>(body?: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    signal: signal ?? AbortSignal.timeout(60000),
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data)
    throw Error(
      data?.message || "Сервер не подтвердил операцию. Обновите сводку.",
    );
  return data;
}
function History({ items }: { items: Log[] }) {
  return (
    <div className="cc-log">
      {items.length === 0 && <p>Записей в доступной истории нет.</p>}
      {items.map((e, i) => (
        <div key={i}>
          <Clock3 size={16} />
          <div>
            <small>
              {date(e.at)} · {e.market} · Магазин {e.shop || "—"}
            </small>
            <b>{e.article}</b> {e.text}
          </div>
        </div>
      ))}
    </div>
  );
}
function Card({
  r,
  history,
  close,
}: {
  r: Row;
  history: Log[];
  close: () => void;
}) {
  const params = new URLSearchParams({
    view: "catalog",
    catalog_q: r.article,
    catalog_market: r.market,
    catalog_store: r.shop || "",
    catalog_open: "1",
  });
  const entries = history.filter(
    (e) =>
      e.market === r.market &&
      String(e.shop) === r.shop &&
      normalize(e.article, e.market) === normalize(r.article, r.market),
  );
  const [failed, setFailed] = useState(false);
  const qty = (n?: number) => (n == null ? "Нет данных" : n + " / " + r.plan);
  const stages = [
    ["Макет", r.layout],
    [names[r.department], qty(r.printed)],
    [r.department === "roll" ? "Резчик" : "Порезка в Боксе", qty(r.cut)],
    ["Упаковка", qty(r.packed)],
    ["В коробах", qty(r.boxed)],
    ["Отправлено", qty(r.sent)],
  ];
  return (
    <Modal
      open
      onClose={close}
      title={r.article}
      description={r.shipment}
      className="cc-modal"
    >
      <div className="cc-content">
        <div className="cc-product">
          {r.photoUrl && !failed ? (
            <a href={r.photoUrl} target="_blank" rel="noreferrer">
              <img
                src={r.photoUrl}
                alt={r.article}
                onError={() => setFailed(true)}
              />
            </a>
          ) : (
            <span>Нет фото</span>
          )}
          <div>
            <h3>{r.productName || r.article}</h3>
            <p>
              {r.market} · Магазин {r.shop || "не определён"} · {r.plan} шт.
            </p>
            <p>
              {r.current} → {r.expected}
            </p>
            <p>
              Размер {r.size || "—"} · Листов {r.sheets || "—"} · План{" "}
              {r.area > 0
                ? r.area.toLocaleString("ru-RU") + " м²"
                : "без площади"}
            </p>
            <a
              href={localAssemblyUrl + "?" + params}
              target="_blank"
              rel="noreferrer"
            >
              Открыть в справочнике ↗
            </a>
          </div>
        </div>
        {(!r.assemblyOk || !r.printOk) && (
          <p role="alert">
            Связь с участком или тираж не подтверждены. Проверьте данные.
          </p>
        )}
        <h3>Статус по участкам · {r.status}</h3>
        <div className="cc-stages">
          {stages.map(([label, value]) => (
            <div key={label}>
              <small>{label}</small>
              <b>{value}</b>
            </div>
          ))}
        </div>
        <h3>История изменений артикула</h3>
        <small>
          Переносы и изменения из последних 3 000 записей справочника.
        </small>
        <History items={entries} />
      </div>
    </Modal>
  );
}
export default function ControlCenter() {
  const [data, setData] = useState<Report>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(true),
    [notice, setNotice] = useState("");
  const [tab, setTab] = useState("Сводка"),
    [filter, setFilter] = useState("Все"),
    [query, setQuery] = useState(""),
    [reason, setReason] = useState(""),
    [dept, setDept] = useState(""),
    [supply, setSupply] = useState("");
  const [page, setPage] = useState(0),
    [chosen, setChosen] = useState<string[]>([]),
    [card, setCard] = useState<Row>(),
    [review, setReview] = useState<Review[]>(),
    [progress, setProgress] = useState("");
  const active = useRef<AbortController | null>(null);
  async function load() {
    active.current?.abort();
    const controller = (active.current = new AbortController());
    setBusy(true);
    setError("");
    setChosen([]);
    setPage(0);
    try {
      const report = await request<Report>(
        undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]),
      );
      if (!Array.isArray(report.rows))
        throw Error("Обновление сервера ещё не включено.");
      if (!controller.signal.aborted) setData(report);
    } catch (e) {
      if (!controller.signal.aborted) setError(message(e));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    return () => active.current?.abort();
  }, []);
  const check = (
    <button
      className="button primary"
      disabled={busy}
      onClick={() => {
        setNotice("");
        void load();
      }}
    >
      <RefreshCw size={17} />
      {busy ? "Проверяю…" : "Проверить всё"}
    </button>
  );
  if (!data)
    return (
      <section className="panel cc-panel" role="status">
        {error || "Сверяю справочник, Сборку и Печать…"} {check}
      </section>
    );
  const issues = data.rows.filter((r) => r.reasons.length);
  const categories = [...new Set(issues.flatMap((r) => r.reasons))];
  const counts = (f: string) =>
    f === "Можно исправить"
      ? issues.filter((r) => r.eligible)
      : f === "В работе"
        ? issues.filter((r) => r.busy)
        : f === "Вручную"
          ? issues.filter((r) => !r.eligible && !r.busy)
          : f === "Весь состав"
            ? data.rows
            : issues;
  const results = counts(filter).filter(
    (r) =>
      (!reason || r.reasons.includes(reason)) &&
      (!dept || dept === r.department) &&
      (!supply || supply === r.shipment) &&
      [r.article, r.shipment, r.productName]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const selected = results.filter((r) => r.eligible && chosen.includes(r.id));
  const pickable = results.filter((r) => r.eligible);
  function reset() {
    setPage(0);
    setChosen([]);
  }
  function go(t: string, why = "") {
    reset();
    setTab(t);
    setReason(why);
    setFilter("Все");
    setQuery("");
    setSupply("");
    setDept("");
  }
  async function process(batch: Review[], apply: boolean) {
    setBusy(true);
    setNotice("");
    const next: Review[] = [];
    for (const [i, item] of batch.entries()) {
      const { row, confirmation } = item;
      setProgress(
        (apply ? "Перенос" : "Проверка") +
          " " +
          (i + 1) +
          " из " +
          batch.length,
      );
      try {
        const reply = await request<{ status: string; confirmation: string }>({
          id: row.id,
          stamp: row.stamp,
          action: apply ? "apply" : "preview",
          confirmation,
        });
        if (
          !(apply ? ["applied", "already-applied"] : ["ready"]).includes(
            reply.status,
          ) ||
          !reply.confirmation
        )
          throw Error("Нет подтверждения");
        next.push({ row, confirmation: reply.confirmation });
      } catch (e) {
        next.push({ row, note: message(e) });
        if (apply) break;
      }
    }
    setProgress("");
    setBusy(false);
    if (!apply) {
      setReview(next);
      return;
    }
    setReview(undefined);
    const failure = next.find((x) => x.note);
    setNotice(
      "Перенос подтверждён для " +
        next.filter((x) => x.confirmation).length +
        " из " +
        batch.length +
        ". " +
        (failure
          ? failure.row.article +
            " · " +
            failure.note +
            " Остальные действия остановлены."
          : "После обмена со Сборкой повторите проверку."),
    );
    await load();
  }
  const offset = page * 12;
  const ready = review?.filter((x) => x.confirmation) ?? [];
  return (
    <div className="cc">
      <div className="cc-bar">
        <span>Проверено {date(data.at)}</span>
        <a
          className="button secondary"
          href={localAssemblyUrl}
          target="_blank"
          rel="noreferrer"
        >
          RITM Сборка <ArrowUpRight size={16} />
        </a>
        <a
          className="button secondary"
          href={localPrintingUrl}
          target="_blank"
          rel="noreferrer"
        >
          RITM Печать <ArrowUpRight size={16} />
        </a>
        {check}
      </div>
      <div className="cc-tabs">
        {["Сводка", "Расхождения", "История", "Обслуживание"].map((t) => (
          <button
            key={t}
            aria-pressed={tab === t}
            onClick={() => go(t)}
            disabled={busy}
          >
            {t}
            {t === "Расхождения" && <b>{issues.length}</b>}
          </button>
        ))}
      </div>
      {error && (
        <div role="alert" className="cc-note">
          Не удалось обновить. Показана предыдущая проверка. {error}
        </div>
      )}
      {(progress || notice) && (
        <div role="status" className="cc-note">
          {progress || notice}
        </div>
      )}
      {data.assemblySync !== "synced" && (
        <div className="cc-note">
          Сборка не подтвердила полный обмен. Замечаний по отчёту —{" "}
          {data.issues ?? "нет данных"}
        </div>
      )}
      {tab === "Сводка" && (
        <>
          <div className="cc-kpis">
            {data.sections.map((s) => {
              const Icon = icons[s.type];
              const ok =
                s.total === s.received &&
                (s.type !== "assembly" || data.assemblySync === "synced");
              return (
                <section
                  className={"panel cc-panel" + (!ok ? " cc-warn" : "")}
                  key={s.type}
                >
                  <h3>
                    <Icon />
                    {names[s.type]}
                  </h3>
                  <strong>
                    {s.received} из {s.total}
                  </strong>
                  <span>
                    {ok ? (
                      <CheckCircle2 size={17} />
                    ) : (
                      <TriangleAlert size={17} />
                    )}
                    {!s.total
                      ? "Нет поставок"
                      : ok
                        ? "Поставки получены"
                        : "Нужна сверка"}
                  </span>
                </section>
              );
            })}
            <button
              className={"panel cc-panel" + (issues.length ? " cc-warn" : "")}
              onClick={() => go("Расхождения")}
            >
              <h3>
                <TriangleAlert />
                Расхождения
              </h3>
              <strong>{issues.length}</strong>
              <span>{counts("Можно исправить").length} можно исправить</span>
            </button>
          </div>
          <div className="cc-grid">
            <section className="panel cc-panel">
              <h2>Требуют внимания</h2>
              {!categories.length && (
                <p>Расхождений по проверенным позициям нет.</p>
              )}
              {categories.map((c) => (
                <button
                  key={c}
                  className="cc-link"
                  onClick={() => go("Расхождения", c)}
                >
                  {c}
                  <b>{issues.filter((r) => r.reasons.includes(c)).length}</b>
                  <ChevronRight size={18} />
                </button>
              ))}
              <small>
                Проверено позиций — {data.rows.length}. У одной позиции может
                быть несколько причин.
              </small>
              <button
                className="button primary"
                onClick={() => go("Расхождения")}
              >
                Открыть расхождения <ArrowRight size={17} />
              </button>
            </section>
            <section className="panel cc-panel">
              <h2>Последние действия</h2>
              <History items={data.history.slice(0, 4)} />
              <button
                className="button secondary"
                onClick={() => go("История")}
              >
                Вся история →
              </button>
            </section>
          </div>
        </>
      )}
      {tab === "Расхождения" && (
        <section className="panel cc-panel">
          <div className="cc-filters">
            <input
              type="search"
              aria-label="Артикул или поставка"
              placeholder="Артикул или поставка"
              value={query}
              onChange={(e) => {
                reset();
                setQuery(e.target.value);
              }}
            />
            <select
              value={supply}
              aria-label="Поставка"
              onChange={(e) => {
                reset();
                setSupply(e.target.value);
              }}
            >
              <option value="">Все поставки</option>
              {[...new Set(data.rows.map((r) => r.shipment))]
                .sort()
                .map((v) => (
                  <option key={v}>{v}</option>
                ))}
            </select>
            <select
              value={dept}
              aria-label="Участок"
              onChange={(e) => {
                reset();
                setDept(e.target.value);
              }}
            >
              <option value="">Все участки</option>
              <option value="roll">Рулонная печать</option>
              <option value="box">Бокс</option>
            </select>
            <select
              value={reason}
              aria-label="Причина"
              onChange={(e) => {
                reset();
                setReason(e.target.value);
              }}
            >
              <option value="">Все причины</option>
              {categories.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </div>
          <div className="cc-tabs compact">
            {[
              "Все",
              "Можно исправить",
              "В работе",
              "Вручную",
              "Весь состав",
            ].map((t) => (
              <button
                key={t}
                aria-pressed={filter === t}
                onClick={() => {
                  reset();
                  setFilter(t);
                  setReason("");
                }}
              >
                {t} <b>{counts(t).length}</b>
              </button>
            ))}
          </div>
          <div className="cc-scroll">
            <table>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Выбрать все доступные по фильтру"
                      checked={
                        !!pickable.length && selected.length === pickable.length
                      }
                      disabled={busy || !pickable.length || !!error}
                      onChange={(e) =>
                        setChosen(
                          e.target.checked ? pickable.map((r) => r.id) : [],
                        )
                      }
                    />
                  </th>
                  <th>Артикул / поставка</th>
                  <th>Сейчас</th>
                  <th></th>
                  <th>В справочнике</th>
                  <th>Статус</th>
                </tr>
              </thead>
              <tbody>
                {results.slice(offset, offset + 12).map((r) => (
                  <tr
                    key={r.id}
                    className={chosen.includes(r.id) ? "picked" : ""}
                  >
                    <td>
                      {r.eligible ? (
                        <input
                          type="checkbox"
                          aria-label={"Выбрать " + r.article}
                          disabled={busy || !!error}
                          checked={chosen.includes(r.id)}
                          onChange={(e) =>
                            setChosen(
                              e.target.checked
                                ? [...chosen, r.id]
                                : chosen.filter((id) => id !== r.id),
                            )
                          }
                        />
                      ) : (
                        <LockKeyhole
                          size={16}
                          aria-label="Перенос недоступен"
                        />
                      )}
                    </td>
                    <td>
                      <button className="cc-sku" onClick={() => setCard(r)}>
                        {r.article}
                      </button>
                      <small>
                        {r.shipment} · {r.plan} шт.
                      </small>
                    </td>
                    <td>
                      {r.department === "roll" ? "Рулон" : "Бокс"} · {r.current}
                      <small>{r.reasons.join(" · ")}</small>
                    </td>
                    <td>
                      <ArrowRight size={17} />
                    </td>
                    <td>
                      {r.target
                        ? (r.target === "roll" ? "Рулон" : "Бокс") + " · "
                        : ""}
                      {r.expected}
                      {r.reasons.includes("Нет площади") && (
                        <small>
                          {r.size || "Нет размера"} · Листов {r.sheets || "—"}{" "}
                          {!r.busy && (
                            <a
                              href={
                                "?page=printing-parameters&" +
                                new URLSearchParams({
                                  supply: r.supplyId,
                                  row: r.rowId,
                                })
                              }
                            >
                              Проверить площадь
                            </a>
                          )}
                        </small>
                      )}
                    </td>
                    <td>
                      <span
                        className={
                          "cc-pill" +
                          (r.busy ? " active" : r.eligible ? " ready" : "")
                        }
                      >
                        {r.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!results.length && <p>По выбранным условиям позиций нет.</p>}
          <div className="cc-bar">
            <span>
              {results.length ? offset + 1 : 0}–
              {Math.min(results.length, offset + 12)} из {results.length}
            </span>
            <button
              className="button secondary"
              disabled={!page}
              onClick={() => setPage(page - 1)}
            >
              Назад
            </button>
            <button
              className="button secondary"
              disabled={offset + 12 >= results.length}
              onClick={() => setPage(page + 1)}
            >
              Далее
            </button>
          </div>
          <div className="cc-bar cc-footer">
            <b>Выбрано {selected.length}</b>
            <span>
              <ShieldCheck size={18} /> Тиражи не изменятся
            </span>
            <button
              className="button primary"
              disabled={!selected.length || busy || !!error}
              onClick={() =>
                void process(
                  selected.map((row) => ({ row })),
                  false,
                )
              }
            >
              Проверить изменения →
            </button>
          </div>
        </section>
      )}
      {tab === "История" && (
        <section className="panel cc-panel">
          <h2>Изменения справочника и переносы</h2>
          <small>Показаны переносы и последние 3 000 изменений карточек.</small>
          <input
            placeholder="Поиск по артикулу"
            aria-label="История артикула"
            value={query}
            onChange={(e) => {
              reset();
              setQuery(e.target.value);
            }}
          />
          <History
            items={data.history
              .filter((e) =>
                e.article.toLowerCase().includes(query.trim().toLowerCase()),
              )
              .slice(0, offset + 24)}
          />
          {data.history.filter((e) =>
            e.article.toLowerCase().includes(query.trim().toLowerCase()),
          ).length >
            offset + 24 && (
            <button
              className="button secondary"
              onClick={() => setPage(page + 1)}
            >
              Показать ещё
            </button>
          )}
        </section>
      )}
      {tab === "Обслуживание" && (
        <section className="panel cc-panel">
          <h2>Состояние обмена</h2>
          <p>
            Проверка Сборки · {date(data.checkedAt)} ·{" "}
            {data.assemblySync === "synced"
              ? "Синхронизировано"
              : "Нужна проверка"}
          </p>
          {data.sections.map((s) => (
            <p key={s.type}>
              {names[s.type]} · Получено поставок {s.received} из {s.total}
            </p>
          ))}
          <p>
            Проверка сравнивает активные позиции, тиражи и привязки. Задания в
            работе защищены от переноса.
          </p>
          <a className="button secondary" href="?page=sources">
            Источники данных →
          </a>
        </section>
      )}
      {card && (
        <Card
          r={card}
          history={data.history}
          close={() => setCard(undefined)}
        />
      )}
      {review && (
        <Modal
          open
          onClose={() => {
            if (!busy) setReview(undefined);
          }}
          title="Проверка переноса"
          description="Изменятся только маршруты доступных заданий. Количество останется прежним."
          className="cc-modal"
        >
          <div className="cc-content">
            {review.map(({ row: r, note }) => (
              <div key={r.id} className="cc-review">
                <b>
                  {r.article} · {r.plan} шт.
                </b>{" "}
                {r.shipment}
                <small>
                  {r.current} → {r.expected}
                </small>
                {note && <p role="alert">Пропущено · {note}</p>}
              </div>
            ))}
            <div className="cc-bar">
              <span>
                {progress ||
                  "Доступно " + ready.length + " из " + review.length}
              </span>
              <button
                disabled={busy}
                className="button secondary"
                onClick={() => setReview(undefined)}
              >
                Отмена
              </button>
              <button
                className="button primary"
                disabled={busy || !ready.length}
                onClick={() => void process(ready, true)}
              >
                Перенести · {ready.length}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
