import { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  ArrowLeft,
  ArrowRight,
  LayoutGrid,
  List,
  Package,
  ScrollText,
  Search,
  Pencil,
  Download,
  Plus,
} from "lucide-react";
import {
  buildSupplyDirections,
  combineDirectionJobs,
  orderStore,
  directionJobReady,
  directionProgress,
  type DirectionJob,
} from "./supplyDirectionData";
import {
  plannedAreaTotal,
  assemblyPackingTotal,
  supplyPrinted,
  rollCut,
  formatPrintQuantity as fmt,
} from "./liveSupplyProgress";
import { createSupplyWorkbook, saveSupplyWorkbook } from "./supplySpreadsheet";
import { ShipmentEdit, type EditMode } from "./ShipmentEdit";
import type { LiveOrder as Order } from "./livePrinting";
import "./shipmentBrowser.css";

type Props = {
  jobs: DirectionJob[];
  manage: boolean;
  owner: boolean;
  refresh: () => Promise<void>;
  onJob: (id: string) => void;
  ask: (id: string) => void;
  onRemove?: (o: Order) => void;
};
const dept = (o: Order) => (o.sourceId === "box-printing" ? "Бокс" : "Рулон");
const stores = (orders: Order[]) => [
  ...new Set(orders.map(orderStore).filter(Boolean)),
];
const sum = (orders: Order[]) => orders.reduce((s, o) => s + o.quantity, 0);
const area = (orders: Order[]) => {
  const a = plannedAreaTotal(orders);
  return (
    (a.total === null ? "—" : (a.missing ? "≥ " : "") + fmt(a.total) + " м²") +
    (a.missing ? " · без площади " + a.missing : "")
  );
};
const matches = (job: DirectionJob, q: string) =>
  [job.name, ...job.orders.map((o) => o.article)].some((v) =>
    v.toLowerCase().includes(q.trim().toLowerCase()),
  );
function brand(m: string | null) {
  return (
    <b className={"sb-brand " + (m === "WB" ? "wb" : "")}>{m || "РИТМ"}</b>
  );
}
function Meters({
  orders,
  missing = false,
}: {
  orders: Order[];
  missing?: boolean;
}) {
  return (
    <div className="sb-meters">
      {(["printed", "cutProgress", "packed"] as const).map((field, i) => {
        const p = directionProgress(orders, field),
          n = p.percent ?? p.lowerPercent;
        return (
          <div key={field} title={fmt(p.done) + " из " + fmt(p.plan) + " шт."}>
            <span>{["Печать", "Порезка", "Упаковка"][i]}</span>
            <i>
              <em style={{ width: (n || 0) + "%" }} />
            </i>
            <b>
              {missing || n === null ? "—" : (p.complete ? "" : "≥ ") + n + "%"}
            </b>
          </div>
        );
      })}
    </div>
  );
}
export function ShipmentBrowser({
  jobs,
  manage,
  owner,
  onJob,
  ask,
  onRemove,
  refresh,
}: Props) {
  const groups = useMemo(
    () => buildSupplyDirections(combineDirectionJobs(jobs)),
    [jobs],
  );
  const [city, setCity] = useState(""),
    [selected, setSelected] = useState(""),
    [expanded, setExpanded] = useState(""),
    [shop, setShop] = useState(""),
    [market, setMarket] = useState(""),
    [stage, setStage] = useState(""),
    [part, setPart] = useState(""),
    [q, setQ] = useState(["", "", ""]),
    [mode, setMode] = useState<EditMode>(),
    [error, setError] = useState("");
  const [tiles, setTiles] = useState(
    () => localStorage.getItem("ritm.shipments.view") !== "list",
  );
  const group =
      (selected
        ? groups.find((g) => g.jobs.some((j) => j.id === selected))
        : undefined) || groups.find((g) => g.id === city),
    job = group?.jobs.find((j) => j.id === selected);
  const level = job ? 2 : group ? 1 : 0;
  const query = q[level];
  const search = (
    <label className="sb-search">
      <Search size={16} />
      <input
        aria-label="Поиск по поставкам"
        placeholder={
          [
            "Город, поставка или артикул",
            "Поставка или артикул",
            "Поиск по артикулу",
          ][level]
        }
        value={query}
        onChange={(e) =>
          setQ(q.map((v, i) => (level === i ? e.target.value : v)))
        }
      />
    </label>
  );
  const [dates, setDates] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!manage) return;
    const ctrl = new AbortController();
    fetch("/api/roll-supplies/status", { signal: ctrl.signal })
      .then((r) => r.json())
      .then((data) => {
        if (!ctrl.signal.aborted)
          setDates(
            Object.fromEntries(
              (data.production?.supplies || []).map(
                (s: { id: string; planning?: { shipAt?: string } }) => [
                  s.id,
                  s.planning?.shipAt,
                ],
              ),
            ),
          );
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [manage, jobs]);
  const date = (orders: Order[]) => {
    const first = orders
      .map((o) => dates[o.assemblyShipmentId || ""])
      .filter(Boolean)
      .sort()[0];
    return first
      ? new Date(first).toLocaleDateString("ru-RU", {
          day: "numeric",
          month: "short",
          timeZone: "Europe/Moscow",
        })
      : "";
  };
  useEffect(() => {
    if (!error) return;
    const t = window.setTimeout(() => void refresh().catch(() => {}), 8000);
    return () => clearTimeout(t);
  }, [error]);
  const top = (
    <button
      onClick={() => {
        setCity("");
        setSelected("");
        setShop("");
        setStage("");
        setExpanded("");
      }}
    >
      <ArrowLeft size={16} />
      Направления
    </button>
  );
  if (!group) {
    const visible = groups.filter(
      (g) =>
        (!market || market === g.marketplace) &&
        (g.city.toLowerCase().includes(query.trim().toLowerCase()) ||
          g.jobs.some((j) => matches(j, query))),
    );
    return (
      <section className="sb">
        <header>
          <h2>Направления · {visible.length}</h2>
          {search}
          <select
            aria-label="Маркетплейс"
            value={market}
            onChange={(e) => setMarket(e.target.value)}
          >
            <option value="">Все маркетплейсы</option>
            {[...new Set(groups.map((g) => g.marketplace).filter(Boolean))].map(
              (m) => (
                <option key={m}>{m}</option>
              ),
            )}
          </select>
          <div className="sb-tabs">
            {[false, true].map((t) => (
              <button
                key={String(t)}
                aria-pressed={tiles === t}
                onClick={() => {
                  setTiles(t);
                  localStorage.setItem(
                    "ritm.shipments.view",
                    t ? "tiles" : "list",
                  );
                }}
              >
                {t ? <LayoutGrid size={16} /> : <List size={16} />}
                {t ? "Плитки" : "Таблица"}
              </button>
            ))}
          </div>
        </header>
        <div className={tiles ? "sb-grid" : "sb-list"}>
          {visible.map((g) => {
            const orders = g.jobs.flatMap((j) => j.orders);
            return (
              <button
                key={g.id}
                className="sb-card"
                onClick={() => {
                  setCity(g.id);
                  setSelected("");
                  setQ([query, "", ""]);
                }}
              >
                <div className="sb-title">
                  {brand(g.marketplace)}
                  <div>
                    <strong>
                      {g.city}
                      {g.jobs.some(
                        (j) =>
                          j.name.includes("🔥") ||
                          j.orders.some((o) => o.urgent),
                      )
                        ? " 🔥"
                        : ""}
                    </strong>
                    <small>
                      Поставок {g.jobs.length} · магазинов{" "}
                      {stores(orders).length || "—"}
                    </small>
                  </div>
                </div>
                <div>
                  <b>{fmt(sum(orders))} шт.</b> · {area(orders)}
                  <small>
                    Заданий{" "}
                    {g.jobs.reduce(
                      (s, j) => s + new Set(j.orders.map(dept)).size,
                      0,
                    )}
                  </small>
                </div>
                <Meters
                  orders={orders}
                  missing={g.jobs.some((j) => !!j.missingPositions)}
                />
                <footer>
                  {date(orders)}
                  <b>
                    Открыть <ArrowRight size={15} />
                  </b>
                </footer>
              </button>
            );
          })}
        </div>
        {!visible.length && <p>Нет направлений по этим условиям.</p>}
      </section>
    );
  }
  const scoped = group.jobs
    .map((j) => ({
      ...j,
      orders: j.orders.filter((o) => !shop || orderStore(o) === shop),
    }))
    .filter(
      (j) =>
        j.orders.length &&
        matches(j, query) &&
        (!stage || (stage === "done") === directionJobReady(j)),
    );
  const all = job ? job.orders : scoped.flatMap((j) => j.orders);
  const filtered = all
    .filter(
      (o) =>
        (!part || dept(o) === part) &&
        o.article.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent));
  const ids = [
    ...new Set(all.map((o) => o.assemblyShipmentId).filter(Boolean)),
  ];
  const id = ids.length === 1 ? ids[0] : "";
  const editable =
    manage &&
    id?.startsWith("RITM-SUPPLY-") &&
    all.every((o) => o.assemblyShipmentId === id);
  const open = (j: DirectionJob, d = "") => {
    setSelected(j.id);
    setPart(d);
    setQ([q[0], query, ""]);
    setError("");
  };
  return (
    <section className="sb">
      <nav>
        {top}
        {job && (
          <button
            onClick={() => {
              setCity(group.id);
              setSelected("");
            }}
          >
            / {group.marketplace} {group.city}
          </button>
        )}
      </nav>
      <header>
        {brand(group.marketplace)}
        <h2>{job?.name || group.city}</h2>
        {job && (
          <>
            <button onClick={() => onJob(job.id)}>Задания</button>
            <button onClick={() => ask(job.id)}>Аркадий</button>
            {editable && (
              <>
                <button onClick={() => setMode("history")}>История</button>
                <button className="primary" onClick={() => setMode("meta")}>
                  <Pencil size={15} />
                  Редактировать
                </button>
              </>
            )}
          </>
        )}
      </header>
      <div className="sb-summary">
        <div>
          <small>План {date(all) && " · отправка " + date(all)}</small>
          <strong>{fmt(sum(all))} шт.</strong>
          {area(all)}
        </div>
        <Meters
          orders={all}
          missing={
            job
              ? !!job.missingPositions
              : scoped.some((j) => !!j.missingPositions)
          }
        />
      </div>
      {!job ? (
        <>
          <header>
            <div className="sb-tabs">
              {["", ...stores(group.jobs.flatMap((j) => j.orders)).sort()].map(
                (s) => (
                  <button
                    key={s}
                    aria-pressed={shop === s}
                    onClick={() => setShop(s)}
                  >
                    {s ? "Магазин " + s : "Все магазины"}
                  </button>
                ),
              )}
            </div>
            <select
              aria-label="Готовность"
              value={stage}
              onChange={(e) => setStage(e.target.value)}
            >
              <option value="">Все</option>
              <option value="work">В работе</option>
              <option value="done">Готовые</option>
            </select>
            {search}
          </header>
          <h3>Поставки по внутренним названиям · {scoped.length}</h3>
          {scoped.map((j) => (
            <article key={j.id}>
              <div className="sb-line">
                <button
                  aria-expanded={expanded === j.id}
                  onClick={() => setExpanded(j.id === expanded ? "" : j.id)}
                >
                  {expanded === j.id ? <ChevronDown /> : <ChevronRight />}
                  <b>{j.name}</b>
                </button>
                <div>
                  <b>{fmt(sum(j.orders))} шт.</b>
                  <small>{area(j.orders)}</small>
                </div>
                <Meters orders={j.orders} missing={!!j.missingPositions} />
                <button onClick={() => open(j)}>Открыть →</button>
              </div>
              {expanded === j.id &&
                ["Рулон", "Бокс"].map((d) => {
                  const rows = j.orders.filter((o) => dept(o) === d);
                  return rows.length ? (
                    <div key={d} className="sb-line child">
                      <button onClick={() => open(j, d)}>
                        {d === "Бокс" ? <Package /> : <ScrollText />}
                        {d === "Бокс" ? d : "Рулонная печать"} · {rows.length}{" "}
                        поз.
                      </button>
                      <div>
                        {fmt(sum(rows))} шт.<small>{area(rows)}</small>
                      </div>
                      <Meters orders={rows} />
                    </div>
                  ) : null;
                })}
            </article>
          ))}
        </>
      ) : (
        <>
          <header className="sb-parts">
            {["Рулон", "Бокс"].map((d) => {
              const lines = all.filter((o) => dept(o) === d);
              return (
                <button
                  key={d}
                  aria-pressed={part === d}
                  onClick={() => setPart(part === d ? "" : d)}
                >
                  {d === "Бокс" ? <Package /> : <ScrollText />}
                  {d} · {lines.length} поз. <b>{fmt(sum(lines))} шт.</b>
                  {area(lines)}
                </button>
              );
            })}
          </header>
          <header>
            <h3>Состав поставки</h3>
            <button aria-pressed={!part} onClick={() => setPart("")}>
              Все {all.length}
            </button>
            {search}
            {editable && (
              <>
                <button onClick={() => setMode("batch")}>
                  Массовая правка
                </button>
                <button className="primary" onClick={() => setMode("add")}>
                  <Plus size={16} />
                  Добавить артикулы
                </button>
              </>
            )}
          </header>
          {shop && (
            <small>Открыт полный состав поставки без фильтра магазина.</small>
          )}
          {error && <p role="status">{error}</p>}
          <div className="sb-scroll">
            <table>
              <thead>
                <tr>
                  {[
                    "Артикул",
                    "Участок",
                    "Станок",
                    "План, шт.",
                    "м²",
                    "Печать",
                    "Порезка",
                    "Упаковка",
                    "",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((o) => {
                  const pack = assemblyPackingTotal([o]);
                  return (
                    <tr key={o.sourceId + o.uid}>
                      <td>
                        <button onClick={() => setMode(o)}>
                          {o.photoUrl && (
                            <img src={o.photoUrl} loading="lazy" alt="" />
                          )}
                          {o.article}
                          {o.urgent && " 🔥"}
                        </button>
                      </td>
                      <td>
                        <span
                          className={dept(o) === "Бокс" ? "sb-box" : "sb-roll"}
                        >
                          {dept(o)}
                        </span>
                      </td>
                      <td>
                        {o.machine} · {o.extension}
                      </td>
                      <td>{fmt(o.quantity)}</td>
                      <td>
                        {o.areaKnown === false ? "—" : fmt(o.plannedArea)}
                      </td>
                      {[
                        supplyPrinted(o),
                        rollCut(o),
                        pack.known ? pack.total : null,
                      ].map((n, i) => (
                        <td key={i}>
                          {n == null ? "—" : fmt(n)}
                          <progress value={n ?? 0} max={o.quantity} />
                        </td>
                      ))}
                      <td>
                        <button
                          aria-label={"Открыть " + o.article}
                          onClick={() => setMode(o)}
                        >
                          <Pencil size={16} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <footer>
            Позиций {filtered.length} из {all.length}
            <button
              disabled={!filtered.length}
              onClick={async () => {
                try {
                  saveSupplyWorkbook(
                    await createSupplyWorkbook(filtered),
                    job.name,
                  );
                } catch {
                  setError("Не удалось выгрузить таблицу");
                }
              }}
            >
              <Download size={15} />
              Скачать Excel
            </button>
          </footer>
          {mode && (
            <ShipmentEdit
              mode={mode}
              owner={owner}
              id={editable ? id || "" : ""}
              market={group.marketplace || ""}
              name={job.name}
              orders={mode === "batch" ? filtered : all}
              onRemove={onRemove}
              close={() => setMode(undefined)}
              saved={async (msg) => {
                setMode(undefined);
                setError(msg);
                try {
                  await refresh();
                } catch {
                  setError(msg + " Обновите страницу для сверки.");
                }
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
