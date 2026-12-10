import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Box, ExternalLink, Flame, Printer, TriangleAlert, Trash2, Workflow } from "lucide-react";
import { localAssemblyUrl } from "./localRitmLinks";
import type { SupplyImportLine } from "./supplySpreadsheet";
import { Button } from "./ui";
import { LayoutPreview, type LayoutCheck } from "./LayoutWorkflow";
import { MissingCatalogRoute, missingCatalogRouteGuide, type CatalogRouteChange } from "./MissingCatalogRoute";

type Department = "box" | "roll";
export type RoundingDirection = "down" | "up";
export type RoundingChoice = {
  direction: RoundingDirection;
  quantity: number;
  newQuantity: number;
  sheets?: number;
};
export type StockChange = SupplyImportLine & {
  urgent?: boolean;
  catalogMissing?: boolean;
  extension?: string | null;
  department: Department | null;
  action: "insert" | "increase" | "skip";
  previousQuantity?: number;
  newQuantity?: number;
  issue?: string | null;
  photoUrl?: string;
  machine?: string;
  stockDetails?: { name: string; kind: string; size: string; printFolder: string };
  quantityRule?: { kind: "roll" | "xerox"; multiplicity: number; step: number; sheets?: number | null };
  rounding?: { kind: "roll" | "xerox"; multiplicity: number; choices: RoundingChoice[] };
};
type PriorityControl = {
  urgent: boolean;
  onPriority: (article: string, urgent: boolean) => void;
};

const departments = [
  { id: "box", name: "Бокс", icon: Box },
  { id: "roll", name: "Рулонная печать", icon: Printer },
] as const;
const openTime = 440;
const pulseTime = 1080;
const arrivalTime = 930;
const number = new Intl.NumberFormat("ru-RU");
const format = (value: number) => number.format(value);

function catalogLink(article: string, openCard: boolean) {
  const url = new URL(localAssemblyUrl);
  url.search = new URLSearchParams({
    view: "catalog",
    catalog_q: article,
    catalog_market: "OZON",
    ...(openCard && { catalog_open: "1" }),
  }).toString();
  return url.href;
}

function correction(issue: string) {
  if (/артикул не найден/i.test(issue)) {
    return "Проверьте написание артикула. Если карточки нет, добавьте товар Ozon в справочник.";
  }
  if (/расходятся|разные станки|отлича(е|ю)тся|другом участке/i.test(issue)) {
    return "Сверьте станок и расширение печати в карточках Ozon этого артикула.";
  }
  if (/кратност.*xerox/i.test(issue)) {
    return "Укажите «Листов на изделие» и «Кратность Xerox» в карточке товара.";
  }
  if (/кратност.*рулон/i.test(issue)) return "Заполните «Кратность рулонной печати» в карточке товара.";
  if (/расширени/i.test(issue)) return "Проверьте поле «Расширение печати» в карточке товара.";
  if (/станок/i.test(issue)) return "Укажите оборудование в поле «Станок» в карточке товара.";
  return "Проверьте карточку товара Ozon в справочнике и повторите проверку.";
}

function StockPriorityButton({ article, urgent, disabled, onPriority }: PriorityControl & { article: string; disabled: boolean }) {
  return <button type="button" className="stock-item-priority" disabled={disabled}
    aria-label={`Срочность ${article}`} aria-pressed={urgent} onClick={() => onPriority(article, !urgent)}>
    <Flame size={15} aria-hidden="true" /> {urgent ? "Срочно" : "Обычный"}
  </button>;
}

function StockIssue({ row, urgent, disabled, onEdit, onRemove, onCatalogRoute, onPriority }: PriorityControl & {
  row: StockChange;
  disabled: boolean;
  onEdit: (article: string, field?: "article" | "quantity") => void;
  onRemove: (article: string) => void;
  onCatalogRoute: (choice: CatalogRouteChange) => void;
}) {
  const issue = row.issue || "Не удалось определить участок.";
  const unknown = row.catalogMissing || /артикул не найден/i.test(issue);
  // Stock requests are Ozon-only and do not have a store selector.
  const reason = /^Укажите кратность рулонной/i.test(issue)
    ? "Не указана кратность рулонной печати."
    : issue.replace(/\s*Укажите магазин или проверьте карточку\./i, "")
      .replace(/\bAssembly\b|РИТМ Сборки/g, "«RITM Сборка»");
  const actions = (
    <div className="stock-routing-item-actions">
      <StockPriorityButton article={row.article} urgent={urgent} disabled={disabled} onPriority={onPriority} />
      {unknown && <Button type="button" disabled={disabled} onClick={() => onEdit(row.article)}>Исправить артикул</Button>}
      <a href={catalogLink(row.article, !unknown)} target="_blank" rel="noreferrer">Справочник <ExternalLink size={13} aria-hidden="true" /></a>
      <button type="button" className="stock-remove" disabled={disabled} aria-label={`Убрать ${row.article} из списка`} onClick={() => onRemove(row.article)}><Trash2 size={16} aria-hidden="true" /></button>
    </div>
  );
  return (
    <li className={row.catalogMissing ? "stock-routing-issue stock-routing-issue--missing" : "stock-routing-issue"}>
      <div className="stock-routing-item-head">
        <strong>{row.article}</strong><span>{format(row.quantity)} шт.</span>
        {row.catalogMissing && actions}
      </div>
      {row.catalogMissing ? (
        <MissingCatalogRoute article={row.article} disabled={disabled} onChange={onCatalogRoute} />
      ) : (
        <>
          <p><strong>{reason}</strong></p>
          <p>{correction(issue)}</p>
          {actions}
        </>
      )}
    </li>
  );
}

function StockRoutingItem({ row, urgent, chosen, disabled, onChoose, onEdit, onRemove, onCatalogRoute, onPriority }: PriorityControl & {
  row: StockChange;
  chosen?: RoundingChoice;
  disabled: boolean;
  onChoose: (article: string, direction: RoundingDirection) => void;
  onEdit: (article: string, field?: "article" | "quantity") => void;
  onRemove: (article: string) => void;
  onCatalogRoute: (choice: CatalogRouteChange) => void;
}) {
  const rule = row.quantityRule;
  const ruleText = rule?.kind === "xerox"
    ? `Кратность Xerox ${format(rule.multiplicity)} · шаг плана ${format(rule.step)} шт.`
    : rule ? `Кратность ${format(rule.step)} шт.` : null;
  return (
    <li className="stock-routing-item" data-urgent={urgent}>
      <div className="stock-routing-item-head">
        <div>
          <strong>{row.article}</strong>
          {row.stockDetails?.name && <small className="stock-catalog-detail">{row.stockDetails.name}</small>}
        </div>
        <span className="stock-routing-quantity">{row.rounding && !chosen ? "К округлению" : chosen?.quantity === 0 ? "0 шт." : `${format(chosen?.quantity ?? row.quantity)} шт.`}</span>
        <div className="stock-routing-item-actions">
          <StockPriorityButton article={row.article} urgent={urgent} disabled={disabled} onPriority={onPriority} />
          <button type="button" className="stock-remove" disabled={disabled} aria-label={`Убрать ${row.article} из списка`} title="Убрать из списка" onClick={() => onRemove(row.article)}><Trash2 size={16} aria-hidden="true" /></button>
        </div>
      </div>
      {row.catalogMissing && row.department && row.machine && row.extension && (
        <MissingCatalogRoute article={row.article} disabled={disabled} onChange={onCatalogRoute}
          selected={{ article: row.article, department: row.department, machine: row.machine, extension: row.extension }} />
      )}
      {row.rounding ? (
        <div className="stock-routing-rounding">
          <strong>{ruleText ?? `Кратность ${format(row.rounding.multiplicity)}`}</strong>
          <p>Запрошено {format(row.quantity)} шт.{!chosen && " Выберите количество."}</p>
          {row.rounding.choices.length ? (
            <div className="stock-routing-choices" role="group" aria-label={`Округление ${row.article}`}>
              {row.rounding.choices.map(choice => {
                const Icon = choice.direction === "down" ? ArrowDown : ArrowUp;
                const difference = choice.quantity - row.quantity;
                return (
                  <button type="button" key={choice.direction} className="stock-rounding-choice" disabled={disabled}
                    aria-pressed={chosen?.direction === choice.direction}
                    onClick={() => onChoose(row.article, choice.direction)}>
                    <strong><Icon size={13} aria-hidden="true" /> {format(choice.newQuantity)} шт.</strong>
                    <small>{difference > 0 ? "+" : "−"}{format(Math.abs(difference))} шт.{choice.sheets !== undefined && ` · ${format(choice.sheets)} лист.`}{choice.quantity === 0 && " · без добавления"}</small>
                  </button>
                );
              })}
            </div>
          ) : <Button type="button" disabled={disabled} onClick={() => onEdit(row.article, "quantity")}>Изменить количество</Button>}
        </div>
      ) : ruleText && <small className="stock-catalog-detail">{ruleText}{rule?.sheets != null && ` · ${format(rule.sheets)} лист.`}</small>}
    </li>
  );
}

function useRoutingMotion(
  stage: RefObject<HTMLDivElement | null>,
  form: RefObject<HTMLDivElement | null>,
  review: RefObject<HTMLElement | null>,
  groupCount: number,
) {
  const [reducedMotion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [arrived, setArrived] = useState(reducedMotion ? groupCount : 0);
  const [traveling, setTraveling] = useState(-1);
  const [paths, setPaths] = useState<string[]>([]);

  useLayoutEffect(() => {
    const layout = stage.current;
    const input = form.current;
    const panel = review.current;
    if (!layout || !input || !panel || !groupCount) return;
    const measure = () => {
      const base = layout.getBoundingClientRect();
      const source = input.getBoundingClientRect();
      const field = input.querySelector("textarea")?.getBoundingClientRect() ?? source;
      const stacked = panel.getBoundingClientRect().top >= source.bottom - 1;
      const x0 = (stacked ? source.left : source.right) - base.left;
      const y0 = (stacked ? source.bottom - 16 : (field.top + field.bottom) / 2) - base.top;
      const next = Array.from(panel.querySelectorAll(".stock-routing-lane-head"), element => {
        const target = element.getBoundingClientRect();
        const x1 = target.left - base.left - 1;
        const y1 = (target.top + target.bottom) / 2 - base.top;
        const mid = (x0 + x1) / 2;
        return stacked
          ? `M ${x0} ${y0} Q 3 ${y0} 3 ${y0 + 8} L 3 ${y1 - 7} Q 3 ${y1} ${x1} ${y1}`
          : `M ${x0} ${y0} C ${mid} ${y0} ${mid} ${y1} ${x1} ${y1}`;
      });
      setPaths(previous => previous.every((path, index) => path === next[index]) && previous.length === next.length ? previous : next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    observer.observe(input);
    observer.observe(panel);
    measure();
    if (reducedMotion) return () => observer.disconnect();

    const timers: number[] = [];
    for (let index = 0; index < groupCount; index++) {
      const start = openTime + index * pulseTime;
      timers.push(window.setTimeout(() => {
        measure();
        setTraveling(index);
      }, start));
      timers.push(window.setTimeout(() => setArrived(index + 1), start + arrivalTime));
    }
    timers.push(window.setTimeout(() => setTraveling(-1), openTime + groupCount * pulseTime));
    return () => {
      observer.disconnect();
      timers.forEach(timer => window.clearTimeout(timer));
    };
  }, [stage, form, review, groupCount, reducedMotion]);
  return { paths, arrived, traveling };
}

export default function StockRoutingPreview({ changes, layoutCheck, stage, form, choiceFor, onChoose, onEdit, onRemove, onSave, onCatalogRoute, defaultUrgent, onPriority, onMarkAllUrgent, busy, pending }: {
  changes: StockChange[];
  layoutCheck?: LayoutCheck;
  stage: RefObject<HTMLDivElement | null>;
  form: RefObject<HTMLDivElement | null>;
  choiceFor: (row: StockChange) => RoundingChoice | undefined;
  onChoose: (article: string, direction: RoundingDirection) => void;
  onEdit: (article: string, field?: "article" | "quantity") => void;
  onRemove: (article: string) => void;
  onSave: () => void;
  onCatalogRoute: (choice: CatalogRouteChange) => void;
  defaultUrgent: boolean;
  onPriority: PriorityControl["onPriority"];
  onMarkAllUrgent: () => void;
  busy: boolean;
  pending: boolean;
}) {
  const review = useRef<HTMLElement>(null);
  const skipped = changes.filter(row => row.action === "skip" || !row.department);
  const missingCards = skipped.filter(row => row.catalogMissing);
  const otherIssues = skipped.filter(row => !row.catalogMissing);
  const isUrgent = (row: StockChange) => row.urgent ?? defaultUrgent;
  const groups = departments.map(department => ({
    ...department,
    rows: changes.filter(row => row.action !== "skip" && row.department === department.id)
      .sort((a, b) => Number(isUrgent(b)) - Number(isUrgent(a))),
  })).filter(group => group.rows.length > 0);
  const { paths, arrived, traveling } = useRoutingMotion(stage, form, review, groups.length);
  useEffect(() => {
    const anchor = matchMedia("(max-width: 1050px)").matches ? review.current : stage.current;
    if (!anchor) return;
    const { top } = anchor.getBoundingClientRect();
    if (top < 10 || top > window.innerHeight * 0.55) {
      anchor.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    }
  }, [stage]);
  const visible = arrived === groups.length;
  const planned = (row: StockChange) => row.rounding ? choiceFor(row)?.quantity ?? 0 : row.quantity;
  const readyRows = groups.flatMap(group => group.rows).filter(row => planned(row) > 0);
  const additions = readyRows.reduce((total, row) => total + planned(row), 0);
  const awaiting = groups.flatMap(group => group.rows).filter(row => row.rounding && !choiceFor(row)).length;
  const disabled = busy || pending;
  const renderIssue = (row: StockChange) => <StockIssue key={row.article} row={row} disabled={disabled}
    urgent={isUrgent(row)} onPriority={onPriority} onEdit={onEdit} onRemove={onRemove} onCatalogRoute={onCatalogRoute} />;
  return (
    <section className="stock-routing-review" ref={review} id="stock-routing-review" aria-label="Проверка заявки">
      <h3><span className="stock-heading-icon"><Workflow size={21} aria-hidden="true" /></span>Проверка заявки</h3>
      <div className="stock-routing-priority-actions">
        <p className="stock-routing-priority-hint">Нажмите на огонёк, чтобы изменить срочность артикула.</p>
        <Button type="button" className="stock-bulk-priority" disabled={disabled || changes.every(isUrgent)} onClick={onMarkAllUrgent}>
          <Flame size={16} aria-hidden="true" /> Отметить все срочными
        </Button>
      </div>
      <LayoutPreview check={layoutCheck} />
      {groups.map((group, index) => (
        <section key={group.id} className={`stock-routing-lane stock-routing-lane--${group.id}`} data-arrived={index < arrived}>
          <header className="stock-routing-lane-head">
            <group.icon size={18} aria-hidden="true" /><h4>{group.name}</h4>
            <span>{index < arrived ? `${format(group.rows.reduce((total, row) => total + planned(row), 0))} шт.` : "—"}</span>
          </header>
          {index < arrived && (
            <ul className="stock-routing-items">
              {group.rows.map(row => (
                <StockRoutingItem key={row.article} row={row} chosen={choiceFor(row)} disabled={disabled}
                  urgent={isUrgent(row)} onPriority={onPriority}
                  onChoose={onChoose} onEdit={onEdit} onRemove={onRemove} onCatalogRoute={onCatalogRoute} />
              ))}
            </ul>
          )}
        </section>
      ))}
      {visible && skipped.length > 0 && (
        <section className="stock-routing-issues">
          <h4><TriangleAlert size={18} aria-hidden="true" /> Требуют исправления <span>{format(skipped.length)}</span></h4>
          {missingCards.length > 0 && <>
            <p><strong>Без карточки · {format(missingCards.length)}</strong> {missingCatalogRouteGuide}</p>
            <ul>{missingCards.map(renderIssue)}</ul>
          </>}
          {otherIssues.length > 0 && <>
            <p><strong>Другие ошибки · {format(otherIssues.length)}</strong> Позиции с ошибками справочника будут пропущены.</p>
            <ul>{otherIssues.map(renderIssue)}</ul>
          </>}
        </section>
      )}
      <div className="stock-routing-result" role="status">
        {visible && <strong>К добавлению · {format(readyRows.length)} поз. · {format(additions)} шт.</strong>}
        {visible && awaiting > 0 && <span>Выберите округление для отмеченных позиций.</span>}
        {visible && missingCards.length > 0 && <span>К распределению · {format(missingCards.length)} поз.</span>}
      </div>
      {visible && (
        <Button type="button" kind="primary" disabled={busy || (!pending && (missingCards.length > 0 || awaiting > 0 || !additions))} onClick={onSave}>
          {busy ? "Сохраняем…" : pending ? "Проверить сохранение" : "Создать заявку"}
        </Button>
      )}
      {stage.current && (traveling >= 0 || arrived > 0) && createPortal(<svg className="stock-routing-paths" aria-hidden="true">
        {paths.map((path, index) => (
          <g key={groups[index].id} data-department={groups[index].id}>
            <path className="stock-routing-track" d={path} />
            {traveling === index && <path className="stock-routing-pulse" d={path} pathLength={100} />}
          </g>
        ))}
      </svg>, stage.current)}
    </section>
  );
}
