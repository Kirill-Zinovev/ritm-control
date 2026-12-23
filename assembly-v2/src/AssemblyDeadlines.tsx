import { DeskMenu } from "./DeskMenu";
import { CalendarDays, Check, ChevronRight, Package } from "lucide-react";
import {
  deadlineCaption, deadlineClock, deadlineDate, deadlineWeekday, longDeadlineDate,
  type DeadlineState, type SupplyDeadlines,
} from "../shared/supply-deadlines";
import type { Supply } from "../shared/model";
import "./assembly-deadlines.css";

export interface DeadlineShipment {
  supply: Supply;
  deadlines: SupplyDeadlines;
}

export function deadlineTone(deadlines: SupplyDeadlines) {
  return deadlines.rank === 0 ? "overdue" : deadlines.rank === 1 ? "today" : "planned";
}

export function shipmentDate(deadlines: SupplyDeadlines) {
  const shipping = deadlines.stages[3].at;
  return shipping ? `Отправка ${deadlineDate(shipping)}` : "Дата отправки не указана";
}

export function UpcomingDeadlines({ now, items, selected, disabled, onSelect }: {
  now: number;
  items: (DeadlineShipment & { title: string })[];
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return <DeskMenu className="desk-dates" label={<><CalendarDays size={16}/>Ближайшие сроки</>}>
    {close => <section className="desk-deadlines" aria-label="Ближайшие сроки">
      <div className="direction-jobs-heading">
        <strong>Ближайшие сроки</strong>
        <span>{deadlineWeekday.format(now)}, {longDeadlineDate.format(now)}</span>
      </div>
      {!items.length && <p>Ближайших сроков нет</p>}
      {items.map(({ supply, title, deadlines }) => (
        <button type="button" key={supply.id} data-tone={deadlineTone(deadlines)}
          aria-current={supply.id === selected || undefined} disabled={disabled}
          onClick={() => {close(); onSelect(supply.id);}}>
          <span>
            <strong>{title}</strong>
            <small>{shipmentDate(deadlines)}</small>
            <b>{deadlineCaption(deadlines, true)}</b>
            {deadlines.stages.filter(stage =>
              (stage.id === "print" || stage.id === "cut") && stage.state === "done"
            ).map(stage => <small key={stage.id}><Check size={13}/> {stage.label} готова</small>)}
          </span>
          <ChevronRight size={16} aria-hidden="true"/>
        </button>
      ))}
    </section>}
  </DeskMenu>;
}

const statusLabel: Record<DeadlineState, string> = {
  done: "Готово",
  overdue: "Просрочено",
  today: "Сегодня",
  tomorrow: "Завтра",
  planned: "По плану",
  missing: "Срок не задан",
};

export function ShipmentSchedule({ deadlines, title }: { deadlines: SupplyDeadlines; title?: string }) {
  const shipping = deadlines.stages[3];
  return <section className="assembly-schedule" aria-label="Сроки поставки">
    <div className="assembly-schedule-shipping">
      <div className="assembly-schedule-shipping-copy">
        <h2>Отправка</h2>
        {shipping.at ? <>
          <time dateTime={shipping.at}>{longDeadlineDate.format(Date.parse(shipping.at))}</time>
          <span>{deadlineWeekday.format(Date.parse(shipping.at))} · {deadlineClock(shipping.at)} МСК</span>
        </> : <span>Дата отправки не указана</span>}
      </div>
      <div className="assembly-schedule-illustration" aria-hidden="true">
        <CalendarDays size={83} strokeWidth={1.25} />
        <Package size={47} strokeWidth={1.4} />
      </div>
    </div>
    <div className="assembly-schedule-plan">
      <div className="assembly-schedule-head"><h2>Закончить к</h2>{title && <span>{title}</span>}</div>
      <dl className="assembly-schedule-stages">
        {deadlines.stages.slice(0, 3).map(stage => <div key={stage.id}>
          <dt>{stage.label}</dt>
          <dd>
            {stage.at ? <time dateTime={stage.at}>{deadlineDate(stage.at)}, {deadlineClock(stage.at)}</time> : "—"}
            <span className="assembly-deadline-badge" data-tone={stage.state}>{statusLabel[stage.state]}</span>
          </dd>
        </div>)}
      </dl>
    </div>
  </section>;
}
