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
  directionTileTitle,
  extraSkylines,
  canEditShipment,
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
import type { Deadlines } from "../shared/productionPlanning";
import {
  localPrintingDepartmentUrls,
  localAssemblyUrl,
} from "./localRitmLinks";
import { ShipmentChecks } from "./ShipmentChecks";
import type { ReactNode } from "react";
import { cityAtlas, cityAtlasDataId, cityAtlasFor, dailyCityFact, extendCityAtlas, moscowDayNumber } from "./cityAtlas";
import "./shipmentBrowser.css";

// Original sprite order. The last cell (generic truck) is unused.
const skylines = [
  "Москва",
  "Санкт-Петербург",
  "Казань",
  "Новосибирск",
  "Красноярск",
  "Ростов",
  "Екатеринбург",
  "Уфа",
  "Коледино",
  "Краснодар",
  "Тула",
  "Самара",
  "Рязань",
  "Воронеж",
  "Пермь",
  "Волгоград",
  "Омск",
  "Челябинск",
  "Кострома",
];
function Skyline({ city }: { city: string }) {
  const index = skylines.indexOf(city);
  const extra = extraSkylines.indexOf(city);
  if (index < 0 && extra < 0) {
    // Give new destinations a stable silhouette until a landmark is available.
    const seed = Array.from(city.toUpperCase()).reduce(
      (hash, ch) => Math.imul(hash ^ ch.charCodeAt(0), 16777619), 2166136261,
    );
    return (
      <svg className="sb-sky" viewBox="0 0 180 120" aria-hidden="true" fill="none" stroke="currentColor">
        {Array.from({ length: 12 }, (_, i) => {
          const bits = Math.imul(seed ^ (i + 1), 2654435761) >>> (i % 7);
          const height = 20 + (bits % 53);
          const roof = 3 + ((bits >> 8) & 7);
          return (
            <g key={i} transform={`translate(${i * 15}, 98)`}>
              <path d={`M0 0v-${height}l7 -${roof} 7 ${roof}v${height}M0 -${height}h14`} />
              <path d={`M4 -4v-${height - 8}M10 -4v-${height - 8}`} strokeDasharray="3 3" strokeWidth="2" />
            </g>
          );
        })}
        <path d="M0 98h180M6 102h153M24 106h148" />
      </svg>
    );
  }
  const position = extra >= 0
    ? (extra % 3) * 50 + "% " + Math.floor(extra / 3) * 100 + "%"
    : ((index % 4) * 100) / 3 + "% " + [0, 26, 51, 76, 100][Math.floor(index / 4)] + "%";
  return (
    <span className="sb-sky" aria-hidden="true">
      <span className={extra >= 0 ? "sb-engraving sb-engraving-extra" : "sb-engraving"}
        style={{ maskPosition: "center, " + position }} />
    </span>
  );
}
type Schedule = ReadonlyMap<string, Deadlines>;

type Props = {
  jobs: DirectionJob[];
  supplies?: {
    id: string;
    planning?: Deadlines;
    parts: { department: string; sheetId: number; documentId?: string }[];
  }[];
  imported?: Props["supplies"];
  selected: string;
  setSelected: (id: string) => void;
  overview: ReactNode;
  journal: ReactNode;
  tools: ReactNode;
  deleteAction: ReactNode;
  manage: boolean;
  owner: boolean;
  refresh: () => Promise<void>;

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
  dates,
  missing = false,
}: {
  orders: Order[];
  dates: Schedule;
  missing?: boolean;
}) {
  return (
    <div className="sb-meters">
      {(["printed", "cutProgress", "packed"] as const).map((field, i) => {
        const p = directionProgress(orders, field),
          n = p.percent ?? p.lowerPercent;
        const late = orders.some((o) => {
          const plan = dates.get(o.assemblyShipmentId || "");
          const due = field === "packed" ? plan?.packingAt : plan?.readyAt;
          if (!due || !(Date.parse(due) < Date.now())) return false;
          const item = directionProgress([o], field);
          return item.complete && item.done < item.plan;
        });
        return (
          <div
            data-late={late}
            key={field}
            title={fmt(p.done) + " из " + fmt(p.plan) + " шт."}
          >
            <span>
              {["Печать", "Порезка", "Упаковка"][i]}
              {late && <small>Срок прошёл</small>}
            </span>
            <i>
              <em style={{ width: (missing ? 0 : n || 0) + "%" }} />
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
  supplies,
  manage,
  owner,
  selected,
  setSelected,
  overview,
  journal,
  tools,
  deleteAction,
  imported,
  ask,
  onRemove,
  refresh,
}: Props) {
  const groups = useMemo(() => buildSupplyDirections(jobs), [jobs]);
  const [atlasDay, setAtlasDay] = useState(() => moscowDayNumber());
  const [atlasHistory, setAtlasHistory] = useState(() =>
    extendCityAtlas(cityAtlas, document.getElementById(cityAtlasDataId)?.textContent || ""),
  );
  useEffect(() => {
    const controller = new AbortController();
    if (window.location.origin === "https://zzz:8671") {
      void fetch("/api/city-atlas", {
        cache: "no-store", credentials: "same-origin",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      }).then(async response => {
        if (!response.ok) return;
        const data = await response.text();
        if (!controller.signal.aborted) setAtlasHistory(previous => extendCityAtlas(previous, data));
      }).catch(() => { /* An offline content service cannot block the working interface. */ });
    }
    void fetch("/index.html", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const html = new DOMParser().parseFromString(await response.text(), "text/html");
        const data = html.getElementById(cityAtlasDataId)?.textContent;
        if (data && !controller.signal.aborted) setAtlasHistory(previous => extendCityAtlas(previous, data));
      }).catch(() => { /* Keep the locally available history during a network failure. */ });
    return () => controller.abort();
  }, [atlasDay]);
  useEffect(() => {
    const updateDay = () => setAtlasDay(moscowDayNumber());
    const timer = window.setInterval(updateDay, 30_000);
    document.addEventListener("visibilitychange", updateDay);
    window.addEventListener("focus", updateDay);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updateDay);
      window.removeEventListener("focus", updateDay);
    };
  }, []);
  const [city, setCity] = useState(""),
    [expanded, setExpanded] = useState(""),
    [shop, setShop] = useState(""),
    [market, setMarket] = useState(""),
    [stage, setStage] = useState(""),
    [part, setPart] = useState(""),
    [areaOnly, setAreaOnly] = useState(false),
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
  useEffect(() => {
    setMode(undefined);
    setError("");
  }, [selected]);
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
  const dates = useMemo(() => {
    const map = new Map<string, Deadlines>();
    for (const supply of supplies || [])
      if (supply.planning) map.set(supply.id, supply.planning);
    return map;
  }, [supplies]);
  const date = (orders: Order[]) => {
    const first = orders
      .map((o) => dates.get(o.assemblyShipmentId || "")?.shipAt)
      .filter((d): d is string => !!d && Number.isFinite(Date.parse(d)))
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
        <div className="sb-banner">
          <h2>Направления</h2>
          <span>
            Направлений · {visible.length}　 Маркетплейсов ·{" "}
            {new Set(visible.map((g) => g.marketplace).filter(Boolean)).size}
          </span>
        </div>
        <header>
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
            const title = tiles ? directionTileTitle(g.city) : g.city;
            const atlas = tiles ? cityAtlasFor(g.city, g.jobs.map(j => j.name)) : undefined;
            return (
              <button
                key={g.id}
                className={"sb-card" + (atlas ? " sb-card-atlas" : "")}
                onClick={() => {
                  setCity(g.id);
                  setSelected("");
                  setQ([query, "", ""]);
                }}
              >
                {tiles && <Skyline city={title} />}
                {atlas && (
                  <span className="sb-city-medallion" title={atlas.facts[0].text}>
                    <strong>{atlas.facts[0].value}</strong>
                    <span>{atlas.dateLabel}</span>
                  </span>
                )}
                <div className="sb-title">
                  {brand(g.marketplace)}
                  <div>
                    <strong>
                      {title}
                      {g.jobs.some(
                        (j) =>
                          j.name.includes("🔥") ||
                          j.orders.some((o) => o.urgent),
                      )
                        ? " 🔥"
                        : ""}
                    </strong>
                    <small>
                      Поставок {g.jobs.length}
                      {!tiles && ` · магазинов ${stores(orders).length || "—"}`}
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
                  dates={dates}
                  orders={orders}
                  missing={g.jobs.some((j) => !!j.missingPositions)}
                />
                <footer>
                  {!tiles && date(orders)}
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
        (!areaOnly || o.areaKnown === false) &&
        (!part || dept(o) === part) &&
        o.article.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent));
  const ids = [
    ...new Set(all.map((o) => o.assemblyShipmentId).filter(Boolean)),
  ];
  const id = ids.length === 1 ? ids[0] : "";
  const active = supplies?.find((s) => s.id === id);
  const legacy = imported?.find((s) => s.id === id);
  const editable = manage && !!job && canEditShipment(job, active ?? legacy);
  const deadline = active?.planning;
  const hasRoll = all.some((o) => dept(o) === "Рулон"),
    hasBox = all.some((o) => dept(o) === "Бокс");
  const missingArea = all.filter((o) => o.areaKnown === false).length;
  const open = (j: DirectionJob, d = "") => {
    setSelected(j.id);
    setAreaOnly(false);
    setPart(d);
    setQ([q[0], query, ""]);
    setError("");
  };
  const cityFact = !job ? dailyCityFact(group.city, atlasDay, group.jobs.map(j => j.name), atlasHistory) : undefined;
  return (
    <section className="sb">
      <div className={"sb-banner sb-destination" + (cityFact ? " sb-destination-atlas" : "")}>
        <div className="sb-landscape" aria-hidden="true">
          <svg className="sb-route" viewBox="0 0 480 150" preserveAspectRatio="none">
            <path fill="currentColor" opacity=".09" d="M0 128Q72 53 162 89T325 83T480 57V150H0Z" />
            <path fill="currentColor" opacity=".13" d="M0 135Q92 90 177 118T361 106T480 92V150H0Z" />
            <path stroke="currentColor" strokeDasharray="3 5" fill="none" d="M0 131C49 114 46 89 103 104S164 138 216 123" />
            <circle cx="103" cy="104" r="4" fill="currentColor" />
            <circle cx="103" cy="104" r="9" stroke="currentColor" fill="none" opacity=".55" />
          </svg>
          <Skyline city={directionTileTitle(group.city)} />
        </div>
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
        </header>
        <span>
          {job ? "Позиций · " + all.length : "Поставок · " + scoped.length}　{" "}
          {fmt(sum(all))} шт.　 {area(all)}{" "}
          {date(all) && " · Отправка " + date(all)}
        </span>
        {cityFact && (
          <aside className="sb-atlas-fact" aria-label="Из истории города">
            <svg className="sb-atlas-frame" viewBox="0 0 500 124" preserveAspectRatio="none" aria-hidden="true">
              <path d="M16 2H484Q486 12 498 16V108Q486 112 484 122H16Q14 112 2 108V16Q14 12 16 2Z" />
              <path d="M20 6H480Q483 16 494 20V104Q483 108 480 118H20Q17 108 6 104V20Q17 16 20 6Z" />
            </svg>
            <svg className="sb-atlas-compass" viewBox="0 0 48 48" aria-hidden="true">
              <circle cx="24" cy="24" r="13" fill="none" stroke="currentColor" strokeWidth=".7" opacity=".58"/>
              <path d="M24 2L27 19L46 24L27 27L24 46L21 27L2 24L21 21Z" fill="none" stroke="currentColor" strokeWidth="1.1"/>
              <path d="M24 2L24 24L21 21Z M46 24L24 24L27 21Z M24 46L24 24L27 27Z M2 24L24 24L21 27Z" fill="currentColor" opacity=".65"/>
              <circle cx="24" cy="24" r="2" fill="currentColor"/>
            </svg>
            <div className="sb-atlas-content">
              <span className="sb-atlas-label">{group.city === "Коледино" ? "Из истории села" : "Из истории города"}</span>
              <div className="sb-atlas-detail">
                <strong className={cityFact.value.length > 5 ? "sb-atlas-value sb-atlas-value-word" : "sb-atlas-value"}>{cityFact.value}</strong>
                <span>{cityFact.text}</span>
              </div>
            </div>
          </aside>
        )}
      </div>
      <div className="sb-summary">
        {job && (
          <>
            {hasRoll && (
              <a
                href={localPrintingDepartmentUrls.roll}
                target="_blank"
                rel="noreferrer"
              >
                Рулон ↗
              </a>
            )}
            {hasBox && (
              <a
                href={localPrintingDepartmentUrls.box}
                target="_blank"
                rel="noreferrer"
              >
                Бокс ↗
              </a>
            )}
            <a href={localAssemblyUrl} target="_blank" rel="noreferrer">
              Сборка ↗
            </a>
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
        {job && owner && (
          <ShipmentChecks
            key={JSON.stringify([
              job.id,
              ...all.map((o) => [
                o.uid,
                o.sourceId,
                o.quantity,
                o.article,
                o.shop,
              ]),
            ])}
            orders={all}
            missing={job.missingPositions}
          />
        )}
        {!job && (
          <Meters
            dates={dates}
            orders={all}
            missing={scoped.some((j) => !!j.missingPositions)}
          />
        )}
      </div>
      {job && (
        <div className="live-supply-detail sb-production" key={job.id}>
          {deadline && (
            <div className="sb-deadlines">
              {(
                [
                  ["Печать", deadline.readyAt],
                  ["Порезка", deadline.readyAt],
                  ["Упаковка", deadline.packingAt],
                  ["Отправка", deadline.shipAt],
                ] as const
              ).map(([label, date]) => (
                <div key={label}>
                  <small>{label} · МСК</small>
                  <b>
                    {date && Number.isFinite(Date.parse(date))
                      ? new Date(date).toLocaleString("ru-RU", {
                          timeZone: "Europe/Moscow",
                          dateStyle: "short",
                          timeStyle: "short",
                        })
                      : "Срок не задан"}
                  </b>
                </div>
              ))}
            </div>
          )}
          {overview}
          {journal}
          {manage && !editable && (
            <small role="note">
              {legacy
                ? "Нужно сверить состав и привязки импортированной поставки."
                : !supplies
                  ? "Нет подтверждения из реестра поставок. Редактирование недоступно."
                  : "Не все позиции привязаны к одной активной поставке РИТМа. Редактирование недоступно."}{" "}
              Доступные действия можно посмотреть по клику на артикул.
            </small>
          )}
        </div>
      )}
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
          {!scoped.length && <p>Нет поставок по этим условиям.</p>}
          <div className="sb-ledger">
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
                  <Meters
                    dates={dates}
                    orders={j.orders}
                    missing={!!j.missingPositions}
                  />
                  <button onClick={() => open(j)}>Открыть →</button>
                </div>
                <div className="sb-expand" inert={expanded !== j.id}>
                  <div>
                    {["Рулон", "Бокс"].map((d) => {
                      const rows = j.orders.filter((o) => dept(o) === d);
                      return rows.length ? (
                        <div key={d} className="sb-line child">
                          <button onClick={() => open(j, d)}>
                            {d === "Бокс" ? <Package /> : <ScrollText />}
                            {d === "Бокс" ? d : "Рулонная печать"} ·{" "}
                            {rows.length} поз.
                          </button>
                          <div>
                            {fmt(sum(rows))} шт.<small>{area(rows)}</small>
                          </div>
                          <Meters dates={dates} orders={rows} />
                        </div>
                      ) : null;
                    })}
                  </div>
                </div>
              </article>
            ))}
          </div>
        </>
      ) : (
        <>
          <header className="sb-parts">
            <h3>Состав поставки</h3>
            <button aria-pressed={!part} onClick={() => setPart("")}>
              Все {all.length}
            </button>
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
            {search}
            {(missingArea > 0 || areaOnly) && (
              <button
                aria-pressed={areaOnly}
                onClick={() => setAreaOnly(!areaOnly)}
              >
                Без площади ({missingArea})
              </button>
            )}
            {editable && (
              <>
                <button
                  disabled={!filtered.length}
                  onClick={() => setMode("batch")}
                >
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
                          <span>
                            {o.article}
                            {o.urgent && " 🔥"}
                            {o.productName && (
                              <small title={o.productName}>
                                {o.productName}
                              </small>
                            )}
                          </span>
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
                          {n == null ? "—" : fmt(n) + " / " + fmt(o.quantity)}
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
          <details className="live-supply-detail sb-tools" key={job.id}>
            <summary>Операции по участкам · массовый перенос и CSV</summary>
            {tools}
          </details>
          {manage && <div className="sb-remove">{deleteAction}</div>}
          {mode && (editable || typeof mode === "object") && (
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
