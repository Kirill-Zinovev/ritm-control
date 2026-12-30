import { displayKind } from "../shared/product-groups";
import {
  useState,
  useEffect,
  useRef,
  useCallback,
  type FormEvent,
} from "react";
import { Box, Check, Factory, Scissors } from "lucide-react";
import { operationLabels, type Operation } from "../shared/model";
import {
  allowance,
  type StockPage,
  type StockRow,
} from "../shared/stock-queue";
import { request, type Workspace } from "./useWorkspace";
import { useDirty, useDraftNavigation } from "./DraftGuard";
import { WarehouseStock } from "./WarehouseStock";
import { ProductPhoto } from "./ProductPhoto";
import { DeskProductHeader } from "./DeskProductHeader";
import { useFeedback } from "./Feedback";

const group = (r: StockRow) =>
  r.legacy
    ? "Архив"
    : r.packing >= r.plan
      ? "Готовые"
      : allowance(r, "packing")
        ? "К упаковке"
        : allowance(r, "cut")
          ? "К резке"
          : "Ожидают";
const groups = ["К упаковке", "К резке", "Ожидают", "Готовые"];
export function useStockDesk(open: boolean) {
  const [summary, setSummary] = useState<number>();
  const [page, setPage] = useState<StockPage>(),
    [error, setError] = useState("");
  const [selected, setSelected] = useState(""),
    [section, setSection] = useState("В работе"),
    [search, setSearch] = useState("");
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++serial.current;
    try {
      if (!open) {
        const data = await request<{ count: number }>("/api/stock-queue?summary=1");
        if (token === serial.current) { setSummary(data.count); setError(""); }
        return;
      }
      const data = await request<StockPage>("/api/stock-queue");
      if (token === serial.current) {
        setPage(data);
        setSummary(undefined);
        setError("");
      }
    } catch (e) {
      if (token === serial.current) setError((e as Error).message);
    }
  }, [open]);
  useEffect(() => {
    if (!open) setPage(undefined);
    void refresh();
    const tick = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(tick, 30000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      ++serial.current;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [refresh]);
  const batches = new Map<string, StockRow[]>();
  for (const r of page?.rows ?? []) {
    const rows = batches.get(r.batch) ?? [];
    rows.push(r);
    batches.set(r.batch, rows);
  }
  const list = [...batches.values()]
    .sort((a, b) => b[0].created.localeCompare(a[0].created))
    .flatMap((rows) => [
      rows.filter((row) => row.legacy),
      rows.filter((row) => !row.legacy),
    ].filter((part) => part.length));
  const status = (rows: StockRow[]) =>
    rows.every((r) => r.legacy)
      ? "Архив"
      : rows.every((r) => r.packing >= r.plan)
        ? "Завершённые"
        : "В работе";
  const count = (s: string) => list.filter((rows) => status(rows) === s).length;
  const visible = list.filter(
    (rows) =>
      status(rows) === section &&
      rows.some((r) =>
        (r.title + " " + r.sku)
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
      ),
  );
  const selectedPart = list.find((part) =>
    part[0].batch === selected && part[0].legacy === (section === "Архив"),
  );
  const rows = selectedPart ?? visible[0] ?? [];
  useEffect(() => {
    if (!selected && rows.length) setSelected(rows[0].batch);
  }, [rows, selected]);
  const safely = useDraftNavigation();
  const sidebar = (
    <nav className="stock-nav">
      <strong>Заявки на запас</strong>
      <input
        placeholder="Заявка или артикул"
        value={search}
        onChange={(e) => {
          const v = e.target.value;
          safely(() => {
            setSearch(v);
            setSelected("");
          });
        }}
      />
      {["В работе", "Завершённые", "Архив"].map((s) => (
        <button
          key={s}
          aria-pressed={section === s}
          onClick={() =>
            safely(() => {
              setSection(s);
              setSelected("");
            })
          }
        >
          {s} · {count(s)}
        </button>
      ))}
      <hr />
      {visible.map((items) => (
        <button
          className="stock-batch"
          key={items[0].batch}
          aria-pressed={rows === items}
          onClick={() => safely(() => setSelected(items[0].batch))}
        >
          {items[0].title}
          <small>
            {items.length} поз. · {status(items)}
          </small>
        </button>
      ))}
    </nav>
  );
  return {
    page,
    rows,
    sidebar,
    error,
    refresh,
    count: error ? "—" : page ? count("В работе") : summary ?? "—",
    section,
    finish: (id: string) => {
      setSelected(id);
      setSection("Завершённые");
    },
  };
}
type Desk = ReturnType<typeof useStockDesk>;
export function StockDesk({ desk: d, w }: { desk: Desk; w: Workspace }) {
  const [id, select] = useState(""),
    [filter, setFilter] = useState("Все"),
    [q, query] = useState(""),
    [kind, setKind] = useState("");
  const safely = useDraftNavigation();
  const visible = d.rows.filter(
    (r) =>
      (!kind || displayKind(r) === kind) &&
      (filter === "Все" || group(r) === filter) &&
      (r.sku + " " + r.name).toLowerCase().includes(q.trim().toLowerCase()),
  );
  const row = d.rows.find((r) => r.id === id) ?? visible[0];
  useEffect(() => {
    if (!id && row) select(row.id);
  }, [row, id]);
  const fx = useFeedback();
  const title = d.rows[0]?.title;
  return (
    <>
      <main className="legacy-main stock-center">
        <div className="stock-heading">
          <h1>{title || "Запасы склада"}</h1>
          <button onClick={() => void d.refresh()}>Обновить</button>
        </div>
        {d.error && <p role="alert">{d.error}</p>}
        {!title ? (
          <p>
            {d.page
              ? "В этом разделе заявок нет"
              : d.error
                ? "Проверьте связь с РИТМом"
                : "Загружаем заявки…"}
          </p>
        ) : (
          <>
            <div className="stock-heading">
              <input
                placeholder="Артикул или название"
                value={q}
                onChange={(e) => {
                  const v = e.target.value;
                  safely(() => {
                    query(v);
                    select("");
                  });
                }}
              />
              <select
                value={kind}
                aria-label="Вид товара"
                onChange={(e) => {
                  const v = e.target.value;
                  safely(() => {
                    setKind(v);
                    select("");
                  });
                }}
              >
                <option value="">Все виды</option>
                {[...new Set(d.rows.map(displayKind).filter(Boolean))].map(
                  (k) => (
                    <option key={k}>{k}</option>
                  ),
                )}
              </select>
            </div>
            <div className="stock-heading">
              {(d.rows[0].legacy ? ["Все"] : ["Все", ...groups]).map((s) => (
                <button
                  key={s}
                  aria-pressed={s === filter}
                  onClick={() =>
                    safely(() => {
                      setFilter(s);
                      select("");
                    })
                  }
                >
                  {s} ·{" "}
                  {d.rows.filter((r) => s === "Все" || group(r) === s).length}
                </button>
              ))}
            </div>
            <div className="stock-table">
              <div className="stock-line">
                <b>Товар</b>
                <b>План</b>
                <b>Печать</b>
                <b>Резка</b>
                <b>Упаковка</b>
                <b>Остаток</b>
              </div>
              {visible.map((r) => (
                <button
                  className="stock-line"
                  key={r.id}
                  aria-pressed={row === r}
                  onClick={() =>
                    safely(() => {
                      select(r.id);
                      if (window.innerWidth < 1240)
                        document.querySelector(".inspector")?.scrollIntoView();
                    })
                  }
                >
                  <StockTitle r={r} />
                  <b>{r.plan}</b>
                  <span>{r.printed ?? "—"}</span>
                  <span>
                    {r.department === "box"
                      ? "В боксе"
                      : r.cut === null
                        ? "—"
                        : r.manual + r.machine}
                  </span>
                  <span>
                    {r.legacy ? "—" : r.packing}
                    <small>{group(r)}</small>
                  </span>
                  <strong className="remaining-cell">
                    {r.legacy ? "—" : r.plan - r.packing || <Check />}
                  </strong>
                </button>
              ))}
              {!visible.length && <p>Нет позиций по фильтру</p>}
            </div>
          </>
        )}
      </main>
      <aside className="inspector">
        {fx.effect}
        <div className="desk-scroll">
          {row ? (
            <StockForm key={row.id} r={row} w={w} d={d} saved={fx.show} />
          ) : (
            <p>Выберите заявку слева</p>
          )}
        </div>
      </aside>
    </>
  );
}

function StockTitle({ r, inspector = false }: { r: StockRow; inspector?: boolean }) {
  const details = [r.market, "Магазин " + (r.store || "?"), r.department === "roll" ? "Рулон" : "Бокс"].join(" · ");
  if (inspector) return <DeskProductHeader sku={r.sku} name={r.name} details={details}
    importId={r.catalogImportId} photoId={r.photoId} />;
  return (
    <span className="desk-product">
      <ProductPhoto sku={r.sku} importId={r.catalogImportId} id={r.photoId} />
      <span>
        <b>{r.sku}</b>
        <span>{r.name}</span>
        <small>{details}</small>
      </span>
    </span>
  );
}

function StockForm({
  r,
  w,
  d,
  saved,
}: {
  r: StockRow;
  w: Workspace;
  d: Desk;
  saved: (n: number, s: string, o: string) => void;
}) {
  const [employee, setEmployee] = useState(() => {
    try {
      return sessionStorage.getItem("assembly.v2.employee") || "";
    } catch {
      return "";
    }
  });
  const [op, operation] = useState<Operation>(
      allowance(r, "cut") ? "cut" : "packing",
    ),
    [qty, amount] = useState(""),
    [box, carton] = useState(""),
    [tab, show] = useState("Работа"),
    [error, fail] = useState(""),
    [pending, wait] = useState(false);
  const safe = useDraftNavigation();
  useDirty(!!qty);
  const boxes =
    d.page?.boxes.filter((b) => b.market === r.market && b.store === r.store) ??
    [];
  const available = allowance(r, op);
  const valid =
    !pending &&
    !w.busy &&
    !d.error &&
    employee &&
    Number.isSafeInteger(+qty) &&
    +qty > 0 &&
    +qty <= available &&
    (op !== "packing" || box === "new" || boxes.some((b) => b.id === box));
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    wait(true);
    fail("");
    try {
      await w.command(
        "warehouse.receive",
        {
          stockRequestId: r.id,
          employeeId: employee,
          operation: op,
          qty: +qty,
          available,
          entryId: r.entryId,
          catalogImportId: r.catalogImportId,
          warehouseCartonId: box === "new" ? "" : box,
          newWarehouseCarton: box === "new",
        },
        "Работа записана",
      );
      saved(+qty, r.sku, operationLabels[op]);
      amount("");
      carton("");
      if (
        op === "packing" &&
        +qty === available &&
        d.rows.every((x) => x === r || x.packing >= x.plan)
      )
        d.finish(r.batch);
      await d.refresh();
    } catch (e) {
      fail((e as Error).message);
      await d.refresh();
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <StockTitle r={r} inspector />
      <div className="desk-tabs">
        {["Работа", "Короба", "История"].map((t) => (
          <button
            key={t}
            aria-pressed={tab === t}
            disabled={pending}
            onClick={() =>
              safe(() => {
                show(t);
                amount("");
              })
            }
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "Короба" ? (
        r.legacy ? (
          <p>Старая заявка · только просмотр</p>
        ) : (
          <WarehouseStock workspace={w} />
        )
      ) : tab === "История" ? (
        <>
          {!r.history.length && <p>Связанных записей нет</p>}
          {r.history.map((e) => (
            <p key={e.id}>
              {operationLabels[e.operation]} · {e.qty} шт.{" "}
              {e.canceled ? "Отменено" : ""}
              <br />
              {e.employee} · {new Date(e.at).toLocaleString("ru")} {e.label}
            </p>
          ))}
        </>
      ) : r.warning ? (
        <p>{r.warning}</p>
      ) : r.packing >= r.plan ? (
        <p className="desk-done">✓ Упаковано · {r.packing} шт.</p>
      ) : (
        <form className="stock-form" onSubmit={save}>
          <label>
            Сотрудник
            <select
              required
              value={employee}
              onChange={(e) => {
                setEmployee(e.target.value);
                try {
                  sessionStorage.setItem(
                    "assembly.v2.employee",
                    e.target.value,
                  );
                } catch {
                  /* optional */
                }
              }}
            >
              <option value="">Выберите сотрудника</option>
              {w.state?.employees
                .filter((e) => e.active)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
            </select>
          </label>
          <div className="desk-tabs">
            {(["cut", "assembly", "packing"] as const).map((o, i) => {
              const Icon = [Factory, Scissors, Box][i];
              return (
                <button
                  key={o}
                  type="button"
                  disabled={o !== "packing" && r.department === "box"}
                  aria-pressed={op === o}
                  onClick={() => {
                    operation(o);
                    amount("");
                  }}
                >
                  <Icon size={18} />
                  {operationLabels[o]}
                </button>
              );
            })}
          </div>
          <strong>
            {r.printed !== r.plan
              ? "Ожидаем печать"
              : available
                ? "Доступно · " + available + " шт."
                : op === "packing"
                  ? "Сначала завершите резку"
                  : "Резка завершена"}
          </strong>
          <label>
            Выполнено, шт.
            <input
              type="number"
              min={1}
              max={available}
              value={qty}
              onChange={(e) => amount(e.target.value)}
            />
          </label>
          {op === "packing" && (
            <label>
              Складской короб
              <select
                required
                value={box}
                onChange={(e) => carton(e.target.value)}
              >
                <option value="">Выберите короб</option>
                {boxes.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
                <option value="new">+ Новый короб</option>
              </select>
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <button className="desk-save" disabled={!valid}>
            {pending ? "Сохраняем…" : "Сохранить работу"}
          </button>
        </form>
      )}
    </>
  );
}
