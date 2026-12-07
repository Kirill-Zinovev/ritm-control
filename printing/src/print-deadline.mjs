const timeZone = 'Europe/Moscow';
const calendarDay = new Intl.DateTimeFormat('ru-RU', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
const shortDate = new Intl.DateTimeFormat('ru-RU', {timeZone, day:'2-digit', month:'2-digit'});
const longDate = new Intl.DateTimeFormat('ru-RU', {timeZone, day:'numeric', month:'long'});
const clock = new Intl.DateTimeFormat('ru-RU', {timeZone, hour:'2-digit', minute:'2-digit', hourCycle:'h23'});

export function printDeadlineDisplay(supply, now = Date.now()) {
  const dateTime = supply?.printDeadline;
  if (supply?.kind === 'stock' || typeof dateTime !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/iu.test(dateTime)) return null;
  const instant = Date.parse(dateTime);
  if (!Number.isFinite(instant)) return null;
  const {total, printed} = supply.progress ?? {};
  const finished = supply.status === 'completed' || (total > 0 && printed === total);
  const overdue = !finished && instant <= now;
  const today = !finished && !overdue && calendarDay.format(instant) === calendarDay.format(now);
  const time = clock.format(instant);
  return {
    dateTime,
    tone:overdue ? 'overdue' : today ? 'today' : 'neutral',
    shortLabel:overdue ? `Просрочено · ${shortDate.format(instant)}, ${time}`
      : today ? `Сегодня до ${time}` : `${shortDate.format(instant)} до ${time}`,
    fullLabel:`${longDate.format(instant)}, ${time} МСК`,
  };
}
