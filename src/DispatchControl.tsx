import { useEffect, useMemo, useRef, useState } from "react";
import type { Workbook } from "exceljs";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  CaretDown,
  Clock3,
  Cube,
  DownloadSimple,
  MagnifyingGlass,
  Printer,
  Scissors,
  Truck,
  Warning,
} from "./icons";
import type { LivePrinting } from "./livePrinting";
import { num } from "./model";
import {
  dispatchExportRows,
  dispatchStageQuantities,
  matchesDispatchStages,
  type DispatchControlRow,
  type DispatchStage,
} from "./dispatchControlData";
import { useDispatchControl } from "./useDispatchControl";
import "./dispatchControl.css";

const all = "";
const pageSize = 40;
const stages = {
  planned: {
    label: "Ожидает печати",
    detail: "Ожидает печати",
    Icon: Clock3,
    order: 0,
  },
  print: { label: "Печать", detail: "На печати", Icon: Printer, order: 1 },
  cut: { label: "Порезка", detail: "На порезке", Icon: Scissors, order: 2 },
  pack: { label: "Упаковка", detail: "На упаковке", Icon: Cube, order: 3 },
  ready: {
    label: "Готово к отправке",
    detail: "К отправке",
    Icon: Truck,
    order: 4,
  },
} satisfies Record<
  DispatchStage,
  { label: string; detail: string; Icon: typeof Printer; order: number }
>;
const stageKeys = Object.keys(stages) as DispatchStage[];
type StageFilter = DispatchStage | "sent";
const stageOptions: StageFilter[] = [...stageKeys, "sent"];
const stageLabel = (stage: StageFilter) =>
  stage === "sent" ? "Отправлено" : stages[stage].label;

const moscowTime = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Moscow",
});
const departureTime = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Moscow",
});
const normalize = (value: string) =>
  value.trim().toLocaleLowerCase("ru-RU").replace(/ё/g, "е");
const compare = (left: string, right: string) =>
  left.localeCompare(right, "ru-RU", { numeric: true });
const count = (value: number, forms: [string, string, string]) =>
  `${num(value)} ${forms[value % 100 >= 11 && value % 100 <= 14 ? 2 : value % 10 === 1 ? 0 : value % 10 >= 2 && value % 10 <= 4 ? 1 : 2]}`;
const quantityLabel = (value: number) => `${num(value)} шт.`;
const storeLabel = (store: string) =>
  /^\d+$/.test(store) ? `Магазин ${store}` : store || "Магазин не подтверждён";
const departureLabel = (sentAt?: string) =>
  sentAt && Number.isFinite(Date.parse(sentAt))
    ? departureTime.format(new Date(sentAt))
    : "Дата не указана";

function options(values: Iterable<readonly [string, string]>, current: string) {
  const available = new Map(values);
  if (current !== all && !available.has(current))
    available.set(current, current);
  return [...available]
    .filter(([value]) => value !== all)
    .sort((a, b) => compare(a[1], b[1]));
}

function initialSupplyFilter(selection: string) {
  if (selection === "all") return all;
  const sheet = /^sheet:(roll|box)-printing:(\d+)$/.exec(selection);
  return sheet
    ? `RITM-${sheet[1].toUpperCase()}-${sheet[2]}`
    : selection.replace(/^shipment:/, "");
}

function StageCell({ row }: { row: DispatchControlRow }) {
  if (!row.stage) return <span aria-label="Нет данных об этапе">—</span>;
  const { Icon, label } = stages[row.stage];
  const quantities = dispatchStageQuantities(row);
  const parts = stageKeys.filter((stage) => quantities[stage] > 0);
  return (
    <div className="dispatch-control-stage-cell">
      <span className={`dispatch-control-stage is-${row.stage}`}>
        <Icon size={15} aria-hidden="true" />
        {label}
      </span>
      {parts.length > 1 ? (
        <small>
          {parts
            .map(
              (stage) =>
                `${stages[stage].detail} ${quantityLabel(quantities[stage])}`,
            )
            .join(" · ")}
        </small>
      ) : (
        row.stage === "ready" && <small>Готово к отправке</small>
      )}
    </div>
  );
}

function DispatchMetric({ label, amount }: { label: string; amount: string }) {
  return (
    <div className="dispatch-control-metric">
      <dt>{label}</dt>
      <dd>{amount}</dd>
    </div>
  );
}

function DispatchStageFilter({
  value,
  onChange,
}: {
  value: StageFilter[];
  onChange: (value: StageFilter[]) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function dismissOutside(event: Event) {
      if (
        details.current?.open &&
        !details.current.contains(event.target as Node)
      ) {
        details.current.open = false;
      }
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, []);

  return (
    <details
      ref={details}
      className="dispatch-control-stage-filter"
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.currentTarget.open) {
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary>
        <span>
          {value.length === 0
            ? "Все этапы"
            : value.length === 1
              ? stageLabel(value[0])
              : `Этапы · ${value.length}`}
        </span>
        <CaretDown size={16} aria-hidden="true" />
      </summary>
      <div
        className="dispatch-control-stage-options"
        role="group"
        aria-label="Этапы"
      >
        <button
          type="button"
          aria-pressed={value.length === 0}
          onClick={() => onChange([])}
        >
          Все этапы
        </button>
        {stageOptions.map((stage) => (
          <label key={stage}>
            <input
              type="checkbox"
              checked={value.includes(stage)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...value, stage]
                    : value.filter((item) => item !== stage),
                )
              }
            />
            {stageLabel(stage)}
          </label>
        ))}
      </div>
    </details>
  );
}

function DepartureDates({ row }: { row: DispatchControlRow }) {
  if (!row.isSent) return "—";
  return (
    <ul className="dispatch-control-departure-dates">
      {row.cartons.map((carton) => (
        <li key={carton.id}>
          {row.cartons.length > 1 && <span>{carton.label} · </span>}
          {carton.sentAt ? (
            <time dateTime={carton.sentAt}>
              {departureLabel(carton.sentAt)}
            </time>
          ) : (
            departureLabel()
          )}
        </li>
      ))}
    </ul>
  );
}

type ExportSnapshot = {
  direction: string;
  checked: string;
  stale: boolean;
  shipped: boolean;
};

function addDispatchSheet(
  workbook: Workbook,
  rows: DispatchControlRow[],
  { checked, stale }: ExportSnapshot,
  shipped: boolean,
) {
  const sheet = workbook.addWorksheet(
    shipped ? "Отправленные артикулы" : "Неотправленные артикулы",
    {
      views: [{ state: "frozen", ySplit: 1 }],
    },
  );
  const columns = [
    { header: "Артикул", key: "article", width: 21 },
    { header: "Направление", key: "direction", width: 22 },
    { header: "Поставка", key: "supply", width: 38 },
    { header: "Магазин", key: "store", width: 22 },
    { header: "План, шт.", key: "plan", width: 15 },
    { header: "Отправлено, шт.", key: "sent", width: 21 },
    { header: "Осталось, шт.", key: "remaining", width: 18 },
    { header: "Этап", key: "stage", width: 24 },
    { header: "Где сейчас", key: "location", width: 40 },
    { header: "Короба и количество", key: "cartons", width: 43 },
    { header: "В работе, шт.", key: "work", width: 18 },
    { header: "Ожидает печати, шт.", key: "planned", width: 24 },
    { header: "На печати, шт.", key: "print", width: 18 },
    { header: "На порезке, шт.", key: "cut", width: 18 },
    { header: "На упаковке, шт.", key: "pack", width: 18 },
    { header: "К отправке, шт.", key: "ready", width: 22 },
    { header: "Примечание", key: "note", width: 45 },
    { header: "Обновлено (МСК)", key: "checked", width: 22 },
  ];
  sheet.columns = shipped
    ? [
        ...columns.filter((column) =>
          [
            "article",
            "direction",
            "supply",
            "store",
            "sent",
            "cartons",
          ].includes(column.key),
        ),
        { header: "Дата отправки (МСК)", key: "departure", width: 38 },
        { header: "Обновлено (МСК)", key: "checked", width: 22 },
      ]
    : columns;
  for (const row of rows) {
    sheet.addRow({
      article: row.article,
      direction: row.direction,
      supply: row.supplyName,
      store: storeLabel(row.store),
      plan: row.plan,
      sent: row.sent,
      remaining: row.remaining,
      stage: row.stage ? stages[row.stage].label : null,
      location: row.location || "Место не подтверждено",
      cartons: row.cartons
        .map((carton) => `${carton.label} — ${quantityLabel(carton.quantity)}`)
        .join("; "),
      ...(shipped && {
        departure: row.cartons
          .map((carton) => `${carton.label} · ${departureLabel(carton.sentAt)}`)
          .join("\n"),
      }),
      work: row.remaining === null ? null : row.workQty,
      planned: row.remaining === null ? null : row.plannedQty,
      print: row.remaining === null ? null : row.printQty,
      cut: row.remaining === null ? null : row.cutQty,
      pack: row.remaining === null ? null : row.packQty,
      ready: row.remaining === null ? null : row.readyQty,
      note: [
        row.issue || (row.remaining === null ? "Нет данных об остатке." : ""),
        stale ? "Данные могли измениться после обновления." : "",
      ]
        .filter(Boolean)
        .join(" "),
      checked,
    });
  }
  sheet.getColumn("article").numFmt = "@";
  sheet.getRow(1).height = 26;
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF173252" },
    };
    cell.alignment = { vertical: "middle" };
  });
  for (const key of shipped
    ? ["supply", "cartons", "departure"]
    : ["supply", "location", "cartons", "note"]) {
    sheet.getColumn(key).alignment = { vertical: "top", wrapText: true };
  }
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: sheet.rowCount, column: sheet.columnCount },
  };
}

async function exportExcel(
  rows: DispatchControlRow[],
  snapshot: ExportSnapshot,
) {
  const [{ default: ExcelJS }, { downloadWorkbook }] = await Promise.all([
    import("exceljs"),
    import("./warehouseExcel"),
  ]);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "РИТМ";
  addDispatchSheet(workbook, rows, snapshot, snapshot.shipped);
  const direction = snapshot.direction.replace(/[<>:"/\\|?*]/g, "").trim();
  const category = snapshot.shipped ? "отправленные" : "неотправленные";
  await downloadWorkbook(
    workbook,
    `РИТМ-${category}-${direction || "все-направления"}.xlsx`,
  );
}

export function DispatchControl({
  live,
  productionLoading,
  productionError,
  initialSupply,
}: {
  live: LivePrinting | null;
  productionLoading: boolean;
  productionError: string;
  initialSupply: string;
}) {
  const {
    rows: remainingRows,
    sentRows,
    loading,
    error,
    updatedAt,
    stale,
    reload,
    historyUrl,
  } = useDispatchControl(live);
  const [direction, setDirection] = useState(all);
  const [supply, setSupply] = useState(() =>
    initialSupplyFilter(initialSupply),
  );
  const [store, setStore] = useState(all);
  const [query, setQuery] = useState("");
  const [selectedStages, setSelectedStages] = useState<StageFilter[]>([]);
  const includeSent = selectedStages.includes("sent");
  const includeRemaining =
    !selectedStages.length || selectedStages.some((stage) => stage !== "sent");
  const shipped = includeSent && !includeRemaining;
  const mixed = includeSent && includeRemaining;
  const rows = useMemo(
    () =>
      mixed
        ? [...remainingRows, ...sentRows]
        : shipped
          ? sentRows
          : remainingRows,
    [mixed, shipped, remainingRows, sentRows],
  );
  const [limit, setLimit] = useState(pageSize);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");

  const forDirection = useMemo(
    () => rows.filter((row) => !direction || row.direction === direction),
    [rows, direction],
  );
  const forSupply = useMemo(
    () => forDirection.filter((row) => !supply || row.supplyId === supply),
    [forDirection, supply],
  );
  const visible = useMemo(() => {
    const search = normalize(query);
    const remainingStages = selectedStages.filter((stage) => stage !== "sent");
    return forSupply
      .filter(
        (row) =>
          row.remaining !== 0 &&
          (!store || row.store === store) &&
          (!selectedStages.length ||
            (row.isSent
              ? includeSent
              : matchesDispatchStages(row, remainingStages))) &&
          (!search ||
            normalize(
              `${row.article} ${row.cartons.map((carton) => carton.label).join(" ")}`,
            ).includes(search)),
      )
      .sort(
        (left, right) =>
          (left.stage ? stages[left.stage].order : stageKeys.length) -
            (right.stage ? stages[right.stage].order : stageKeys.length) ||
          (right.remaining ?? 0) - (left.remaining ?? 0) ||
          compare(left.article, right.article) ||
          compare(left.supplyName, right.supplyName),
      );
  }, [forSupply, includeSent, query, selectedStages, store]);
  const exportRows = dispatchExportRows(visible, shipped);
  const unconfirmedCount = shipped
    ? 0
    : visible.filter((row) => !row.isSent && row.remaining === null).length;
  const totals = visible.reduce(
    (values, row) => {
      if (row.isSent) {
        values.sent += row.sent ?? 0;
      } else if (row.remaining === null) {
        values.incomplete = true;
      } else {
        values.remaining += row.remaining;
        values.work += row.workQty;
        values.ready += row.readyQty;
        values.stageIncomplete ||= row.workQty + row.readyQty < row.remaining;
      }
      return values;
    },
    {
      sent: 0,
      remaining: 0,
      work: 0,
      ready: 0,
      incomplete: false,
      stageIncomplete: false,
    },
  );
  const checked =
    updatedAt && Number.isFinite(Date.parse(updatedAt))
      ? moscowTime.format(new Date(updatedAt))
      : "";
  const incomplete = totals.incomplete || !checked;
  const pending = productionLoading || loading;
  const warning = error || productionError;
  const hasPrevious = !!checked && (!!stale || !!warning || !!live?.stale);
  const label = (value: number, partial = incomplete) =>
    partial
      ? value
        ? `≥ ${quantityLabel(value)}`
        : "—"
      : quantityLabel(value);
  const title = mixed
    ? "Позиции по этапам"
    : shipped
      ? "Отправлено"
      : "Не отправлено";

  async function download() {
    if (!exportRows.length || !checked || exporting) return;
    setExporting(true);
    setExportError("");
    try {
      await exportExcel(exportRows, {
        direction,
        checked,
        stale: hasPrevious,
        shipped,
      });
    } catch {
      setExportError("Не удалось скачать Excel. Попробуйте ещё раз.");
    } finally {
      setExporting(false);
    }
  }

  function resetFilters() {
    setDirection(all);
    setSupply(all);
    setStore(all);
    setQuery("");
    setSelectedStages([]);
    setLimit(pageSize);
  }

  return (
    <section
      className={`dispatch-control${shipped ? " is-shipped" : mixed ? " is-mixed" : ""}`}
      aria-label="Контроль отгрузки"
    >
      <div
        className="dispatch-control-filters"
        role="group"
        aria-label="Фильтры по поставкам"
      >
        <select
          aria-label="Направление"
          value={direction}
          onChange={(event) => {
            setDirection(event.target.value);
            setSupply(all);
            setStore(all);
            setLimit(pageSize);
          }}
        >
          <option value={all}>Все направления</option>
          {options(
            rows.map((row) => [row.direction, row.direction]),
            direction,
          ).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <select
          aria-label="Поставка"
          value={supply}
          onChange={(event) => {
            setSupply(event.target.value);
            setStore(all);
            setLimit(pageSize);
          }}
        >
          <option value={all}>Все поставки</option>
          {options(
            forDirection.map((row) => [row.supplyId, row.supplyName]),
            supply,
          ).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <select
          aria-label="Магазин"
          value={store}
          onChange={(event) => {
            setStore(event.target.value);
            setLimit(pageSize);
          }}
        >
          <option value={all}>Все магазины</option>
          {options(
            forSupply.map((row) => [row.store, storeLabel(row.store)]),
            store,
          ).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <div className="dispatch-control-export">
          <button
            type="button"
            className="button primary dispatch-control-download"
            disabled={!exportRows.length || !checked || exporting}
            onClick={() => void download()}
          >
            <DownloadSimple size={19} aria-hidden="true" />
            <span>
              {exporting ? "Готовим файл…" : "Скачать Excel"}
              <small>
                {shipped ? "Отправлено" : "Не отправлено"} ·{" "}
                {count(exportRows.length, ["позиция", "позиции", "позиций"])}
              </small>
            </span>
          </button>
        </div>
      </div>
      {(warning || hasPrevious) && (
        <div className="production-alert" role="status">
          <Warning size={17} aria-hidden="true" />
          <span>{warning || "Показаны данные последнего обновления."}</span>
          {error && (
            <button
              type="button"
              className="button secondary"
              disabled={loading}
              onClick={reload}
            >
              Обновить
            </button>
          )}
        </div>
      )}
      {exportError && (
        <p className="production-alert" role="alert">
          {exportError}
        </p>
      )}
      {!shipped && checked && unconfirmedCount > 0 && (
        <p className="dispatch-control-export-note">
          Перед выгрузкой нужно сверить остаток по{" "}
          {num(unconfirmedCount)} поз.
        </p>
      )}
      <dl
        className="dispatch-control-summary"
        aria-label="Итоги отгрузки по текущим фильтрам"
      >
        {includeRemaining && (
          <>
            <DispatchMetric
              label="Осталось отправить"
              amount={label(totals.remaining)}
            />
            <DispatchMetric
              label="В работе"
              amount={label(totals.work, incomplete || totals.stageIncomplete)}
            />
            <DispatchMetric
              label="Готово к отправке"
              amount={label(totals.ready, incomplete || totals.stageIncomplete)}
            />
          </>
        )}
        {includeSent && (
          <DispatchMetric
            label="Отправлено"
            amount={label(totals.sent, !checked)}
          />
        )}
        <div className="dispatch-control-source">
          <span>
            {pending
              ? "Загружаем данные РИТМ Сборки…"
              : checked
                ? `РИТМ Сборка · обновлено ${checked}`
                : "Отгрузка не подтверждена"}
            <button
              type="button"
              className="dispatch-control-refresh"
              aria-label="Обновить данные об отгрузке"
              title="Обновить данные об отгрузке"
              disabled={!live || loading}
              onClick={reload}
            >
              <ArrowsClockwise size={15} aria-hidden="true" />
            </button>
          </span>
        </div>
      </dl>
      <div className="dispatch-control-panel">
        <div className="dispatch-control-heading">
          <div className="dispatch-control-title">
            <h2>{title}</h2>
            <span>
              {count(visible.length, ["позиция", "позиции", "позиций"])}
            </span>
          </div>
          <div
            className="dispatch-control-table-filters"
            role="group"
            aria-label="Фильтры по артикулам"
          >
            <label className="dispatch-control-search">
              <MagnifyingGlass size={17} aria-hidden="true" />
              <input
                type="search"
                aria-label="Найти артикул или короб"
                placeholder="Найти артикул или короб"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setLimit(pageSize);
                }}
              />
            </label>
            <DispatchStageFilter
              value={selectedStages}
              onChange={(next) => {
                setSelectedStages(next);
                setLimit(pageSize);
              }}
            />
          </div>
        </div>
        {visible.length ? (
          <div
            className="dispatch-control-scroll"
            role="region"
            aria-label={
              mixed
                ? "Таблица по этапам отгрузки"
                : shipped
                  ? "Подтверждённые отправки"
                  : "Таблица остатков к отгрузке"
            }
            tabIndex={0}
          >
            <table className="dispatch-control-table">
              <thead>
                <tr>
                  <th scope="col">Артикул</th>
                  <th scope="col">Поставка</th>
                  <th scope="col">
                    {shipped ? "Отправлено, шт." : "Отправлено / план"}
                  </th>
                  {!shipped && <th scope="col">Осталось</th>}
                  <th scope="col">Этап</th>
                  <th scope="col">
                    {mixed
                      ? "Где сейчас / короба"
                      : shipped
                        ? "Отправленные короба"
                        : "Где сейчас"}
                  </th>
                  {includeSent && <th scope="col">Дата отправки (МСК)</th>}
                </tr>
              </thead>
              <tbody>
                {visible.slice(0, limit).map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.article}</th>
                    <td>
                      {row.supplyName}
                      <small>{storeLabel(row.store)}</small>
                    </td>
                    <td className="dispatch-control-sent">
                      {row.isSent && row.sent !== null ? (
                        <strong className="dispatch-control-shipped-quantity">
                          {quantityLabel(row.sent)}
                        </strong>
                      ) : (
                        <>
                          {row.sent === null ? "—" : num(row.sent)} /{" "}
                          {num(row.plan)}
                        </>
                      )}
                    </td>
                    {!shipped && (
                      <td className="dispatch-control-remaining">
                        {row.isSent ? (
                          "—"
                        ) : row.remaining === null ? (
                          <small>Нет данных</small>
                        ) : (
                          <strong>{quantityLabel(row.remaining)}</strong>
                        )}
                      </td>
                    )}
                    <td>
                      {row.isSent ? (
                        <span className="dispatch-control-stage is-sent">
                          <Truck size={15} aria-hidden="true" />
                          Отправлено
                        </span>
                      ) : (
                        <StageCell row={row} />
                      )}
                    </td>
                    <td className="dispatch-control-location">
                      {row.isSent ? (
                        <ul
                          className="dispatch-control-shipped-cartons"
                          aria-label="Короба и количество по артикулу"
                        >
                          {row.cartons.map((carton) => (
                            <li key={carton.id}>
                              <Cube size={14} aria-hidden="true" />
                              <span>{carton.label}</span>
                              <strong>{quantityLabel(carton.quantity)}</strong>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <>
                          {row.location || "Место не подтверждено"}
                          {row.cartons.length > 0 && (
                            <small>
                              {row.cartons
                                .map(
                                  (carton) =>
                                    `${carton.label} · ${quantityLabel(carton.quantity)}`,
                                )
                                .join(", ")}
                            </small>
                          )}
                          {row.issue && row.issue !== row.location && (
                            <small>{row.issue}</small>
                          )}
                        </>
                      )}
                    </td>
                    {includeSent && (
                      <td>
                        <DepartureDates row={row} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="dispatch-control-empty" role="status">
            <strong>
              {pending
                ? "Загружаем отгрузки…"
                : !checked
                  ? "Данные об отгрузке пока недоступны"
                  : mixed
                    ? "По этим фильтрам позиций нет"
                    : shipped
                      ? "По этим фильтрам подтверждённых отправок нет"
                      : "По этим фильтрам неотправленных позиций нет"}
            </strong>
            {checked &&
              (direction ||
                supply ||
                store ||
                query ||
                selectedStages.length > 0) && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={resetFilters}
                >
                  Сбросить фильтры
                </button>
              )}
          </div>
        )}
        <div className="dispatch-control-footer">
          <span>Данные об отгрузке · РИТМ Сборка</span>
          {visible.length > limit && (
            <button
              type="button"
              className="button secondary"
              onClick={() => setLimit((previous) => previous + pageSize)}
            >
              Показать ещё · {num(visible.length - limit)}
            </button>
          )}
          {historyUrl && (
            <a href={historyUrl} target="_blank" rel="noreferrer">
              История отгрузок <ArrowSquareOut size={15} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>
    </section>
  );
}
