export const layoutTaskLabels = Object.freeze({
  designer: 'У дизайнера',
  review: 'На проверке',
  approved: 'Макет готов',
  disabled: 'Макет отключён',
});

const layoutOwners = {designer:'Кирилл Хохлов',review:'Константин Быков'};
const legacyLabels = {available:'Есть макет',missing:'Нет макета',unknown:'Не проверено','not-required':'Макет не требуется'};
const normalize = value => String(value ?? '').normalize('NFC').trim().toLocaleUpperCase('ru-RU');
const layoutDayFormat = new Intl.DateTimeFormat('sv-SE',{
  year:'numeric', month:'2-digit', day:'2-digit', timeZone:'Europe/Moscow',
});

// A transfer can leave one source link per department. Keep all links for filters.
export function layoutSourceList(row) {
  const seen = new Set();
  const names = [];
  for (const source of row.sources || []) {
    const name = (source.name || '').normalize('NFC').trim().replace(/\s+/gu, ' ');
    if (!name) continue;
    if (source.kind === 'supply') {
      const key = name.toLocaleLowerCase('ru');
      if (seen.has(key)) continue;
      seen.add(key);
    }
    names.push(name);
  }
  return names;
}

export function layoutSourceNames(row) {
  return layoutSourceList(row).join(' · ');
}

export function layoutMoscowDay(value) {
  const date = new Date(value ?? NaN);
  return Number.isFinite(date.getTime()) ? layoutDayFormat.format(date) : null;
}

const layoutMilestones = [
  ['createdAt','Поступило'],
  ['handedOffAt','На проверку'],
  ['approvedAt','Готово'],
];
const stageDateIndex = {designer:0, review:1, approved:2};

function milestoneTime(value) {
  const date = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? date : null;
}

export function layoutRegistryDates(row) {
  return layoutMilestones.slice(0, (stageDateIndex[row.status] ?? -1) + 1)
    .flatMap(([field,label]) => milestoneTime(row[field]) === null ? [] : [{field,label,value:row[field]}]);
}

export function sortLayoutRegistryRows(rows, tab, order) {
  const priority = row => tab !== 'catalog' && row.sources?.some(source => source.kind === 'supply') ? 1 : 0;
  if (!order) {
    if (!rows.some(priority)) return rows;
    return [...rows].sort((a,b) => priority(b) - priority(a));
  }
  const stageField = layoutMilestones[stageDateIndex[tab]]?.[0];
  const direction = order === 'oldest' ? 1 : -1;
  return rows.map(row => {
    const time = stageField ? milestoneTime(row[stageField]) : layoutRegistryDates(row)
      .reduce((latest,{value}) => Math.max(latest, Date.parse(value)), -Infinity);
    return {row,priority:priority(row),time:time === -Infinity ? null : time};
  }).sort((a,b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.time === null || b.time === null) return Number(a.time === null) - Number(b.time === null);
    return (a.time - b.time) * direction;
  }).map(({row}) => row);
}

export const LAYOUT_BATCH_SIZE = 60;

const layoutKey = row => JSON.stringify([normalize(row.article),normalize(row.extension)]);
const sharedArticle = article => normalize(article).replace(/\s*\(OZ\)$/u, '');
const layoutAliases = article => {
  const base = sharedArticle(article);
  return [...new Set([normalize(article),base,`${base}(OZ)`,`${base} (OZ)`])];
};
const standalone = row => row.sources?.some(source => source.kind === 'standalone');

export function exactLayoutIndex(rows, supplyId) {
  const index = new Map();
  for (const row of rows) {
    if (!row?.article || !Object.hasOwn(layoutTaskLabels,row.status)) continue;
    const matchesScope = row.sources?.some(source => source.printingIds?.includes(supplyId));
    if (row.status !== 'approved' && row.status !== 'disabled' && !matchesScope && normalize(row.extension) !== 'X') continue;
    index.set(layoutKey(row),row);
  }
  return index;
}

export function standaloneLayoutIndex(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!row?.article || !row.extension || !Object.hasOwn(layoutOwners,row.status) || !standalone(row)) continue;
    const article = sharedArticle(row.article);
    if (!index.has(article)) index.set(article,row);
    else if (index.get(article) && normalize(index.get(article).extension) !== normalize(row.extension)) index.set(article,null);
  }
  return index;
}

export function layoutTaskFor(row, index) {
  const exact = index.get(layoutKey(row));
  if (['approved','disabled'].includes(exact?.status)) return exact;
  const aliases = layoutAliases(row.article);
  const candidates = aliases.map(article => index.get(layoutKey({...row,article}))).filter(Boolean);
  const historical = aliases.map(article => index.get(layoutKey({...row,article,extension:''})))
    .filter(value => ['approved','disabled'].includes(value?.status));
  const approved = candidates.filter(value => value.status === 'approved');
  const ready = approved.length ? approved : historical.filter(value => value.status === 'approved');
  if (ready.length && new Set(ready.map(value => JSON.stringify([value.rollMultiple ?? null,value.xeroxMultiple ?? null]))).size === 1) return ready[0];
  if (ready.length) return exact;
  const disabled = [...candidates,...historical].find(value => value.status === 'disabled');
  if (disabled) return disabled;
  return candidates.find(value => value.status === 'review') || exact || candidates[0];
}

export function requiredLayoutExtensions(value) {
  if (!Array.isArray(value) || !value.every(extension => typeof extension === 'string' && extension.trim())) return null;
  return new Set(value.map(normalize));
}

export function withQueueLayout(row, {index, requiredExtensions, standaloneVariants}) {
  const extension = normalize(row.extension);
  const task = layoutTaskFor(row,index);
  // Earlier X positions have no pending flag. Require a registry match, also for standalone tasks.
  if (extension === 'X' && (!requiredExtensions || requiredExtensions.has(extension))) {
    return {...row,layoutTask:task,layoutVariant:undefined,requireXApproval:true,layoutCheckPending:!task};
  }
  const variant = !task && row.layout !== 'available' ? standaloneVariants?.get(sharedArticle(row.article)) : undefined;
  if (!['approved', 'disabled'].includes(task?.status) && requiredExtensions && row.catalogMissing !== true && extension && !requiredExtensions.has(extension)) {
    const layout = row.layout === 'available' ? 'available' : 'not-required';
    return {...row,layoutTask:undefined,layoutCheckPending:false,layout,layoutVariant:variant || undefined};
  }
  return task ? {...row,layoutTask:task} : variant ? {...row,layoutVariant:variant} : row;
}

export function layoutLabel(row) {
  const state = row.layoutTask?.status;
  if (row.requireXApproval && !state) return 'Нужен макет';
  if (row.layoutVariant) return `Макет ${row.layoutVariant.extension} · ${layoutTaskLabels[row.layoutVariant.status].toLocaleLowerCase('ru-RU')}`;
  return Object.hasOwn(layoutTaskLabels,state) ? layoutTaskLabels[state] :
    row.layoutCheckPending === true ? legacyLabels.missing : legacyLabels[row.layout] || legacyLabels.unknown;
}

export function layoutOwner(row) {
  const state = (row.layoutTask || row.layoutVariant)?.status;
  return Object.hasOwn(layoutOwners,state) ? layoutOwners[state] : undefined;
}

export function layoutBlockReason(row) {
  const {status} = row.layoutTask || {};
  if (status === 'disabled' && (row.requireXApproval || !(row.taken > 0 || row.printed > 0 || row.rolls?.length)))
    return row.layoutTask.disabledReason ? `Макет отключён · ${row.layoutTask.disabledReason}` : 'Макет отключён.';
  if (Object.hasOwn(layoutOwners,status))
    return `${layoutTaskLabels[status]} · ${layoutOwners[status]}. Работа доступна после проверки макета.`;
  if (!status && row.requireXApproval) return 'Нужен макет. Передайте артикул дизайнеру и дождитесь согласования.';
  if (!status && row.layoutCheckPending === true) return 'Нет макета. Ожидается проверка.';
  if (row.layoutMultiplicityPending === true)
    return row.layoutMultiplicityReason || 'Уточните кратность и согласуйте количество с менеджером.';
  return '';
}

export function visibleBoxRow(row, action, choice) {
  if (row.stockArchived) return false;
  if (action === 'cut') return !choice.error;
  const waitsForLayout = Boolean(layoutBlockReason(row));
  return action === 'take' ? !choice.error || waitsForLayout : !choice.error && !waitsForLayout;
}

export async function layoutRequest({view, body, signal} = {}) {
  const url = '/api/printing-layouts' + (view ? '?view=' + encodeURIComponent(view) : '');
  const readSignal = body ? signal : AbortSignal.any([...(signal ? [signal] : []),AbortSignal.timeout(22000)]);
  const response = await fetch(url,{
    signal:readSignal,cache:'no-store',
    ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {}),
  });
  const data = await response.json().catch(() => null);
  if (!body) readSignal.throwIfAborted();
  if (!response.ok || !data?.ok) {
    throw Object.assign(new Error(data?.message || 'Загрузка макетов недоступна.'),{status:response.status});
  }
  return data;
}

export async function submitLayoutBatch(body, send = layoutRequest) {
  const answers = [];
  for (let offset = 0; offset < body.rows.length; offset += LAYOUT_BATCH_SIZE) {
    const rows = body.rows.slice(offset,offset + LAYOUT_BATCH_SIZE);
    try {
      const result = await send({body:{...body,rows}});
      const part = body.action === 'set-availability-batch' ? result.results : result.rows;
      if (!Array.isArray(part)) throw new Error('Печать не получила результат. Обновите список макетов.');
      answers.push(...part);
    } catch (failure) {
      if (!answers.length) throw failure;
      return {answers,failure};
    }
  }
  return {answers};
}
