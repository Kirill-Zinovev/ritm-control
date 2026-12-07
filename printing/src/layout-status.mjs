export const layoutTaskLabels = Object.freeze({
  designer: 'У дизайнера',
  review: 'На проверке',
  approved: 'Макет готов',
  disabled: 'Макет отключён',
});

const layoutOwners = {designer:'Кирилл Хохлов',review:'Константин Быков'};
const legacyLabels = {available:'Есть макет',missing:'Нет макета',unknown:'Не проверено','not-required':'Макет не требуется'};
const normalize = value => String(value ?? '').normalize('NFC').trim().toLocaleUpperCase('ru-RU');

const layoutKey = row => JSON.stringify([normalize(row.article),normalize(row.extension)]);
const standalone = row => row.sources?.some(source => source.kind === 'standalone');

export function exactLayoutIndex(rows, supplyId) {
  const index = new Map();
  for (const row of rows) {
    if (!row?.article || !Object.hasOwn(layoutTaskLabels,row.status)) continue;
    const matchesScope = row.sources?.some(source => source.printingIds?.includes(supplyId));
    if (row.status !== 'approved' && row.status !== 'disabled' && !matchesScope) continue;
    index.set(layoutKey(row),row);
  }
  return index;
}

export function standaloneLayoutIndex(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!row?.article || !row.extension || !Object.hasOwn(layoutOwners,row.status) || !standalone(row)) continue;
    const article = normalize(row.article);
    index.set(article,index.has(article) ? null : row);
  }
  return index;
}

export function layoutTaskFor(row, index) {
  const exact = index.get(layoutKey(row));
  if (exact) return exact;
  const historical = index.get(layoutKey({...row,extension:''}));
  return ['approved','disabled'].includes(historical?.status) ? historical : undefined;
}

export function requiredLayoutExtensions(value) {
  if (!Array.isArray(value) || !value.every(extension => typeof extension === 'string' && extension.trim())) return null;
  return new Set(value.map(normalize));
}

export function withQueueLayout(row, {index, requiredExtensions, standaloneVariants}) {
  const extension = normalize(row.extension);
  const task = layoutTaskFor(row,index);
  const variant = !task && row.layout !== 'available' ? standaloneVariants?.get(normalize(row.article)) : undefined;
  if (!['approved', 'disabled'].includes(task?.status) && requiredExtensions && row.catalogMissing !== true && extension && !requiredExtensions.has(extension)) {
    const layout = row.layout === 'available' ? 'available' : 'not-required';
    return {...row,layoutTask:undefined,layoutCheckPending:false,layout,layoutVariant:variant || undefined};
  }
  return task ? {...row,layoutTask:task} : variant ? {...row,layoutVariant:variant} : row;
}

export function layoutLabel(row) {
  const state = row.layoutTask?.status;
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
  if (status === 'disabled' && !(row.taken > 0 || row.printed > 0 || row.rolls?.length))
    return row.layoutTask.disabledReason ? `Макет отключён · ${row.layoutTask.disabledReason}` : 'Макет отключён.';
  if (Object.hasOwn(layoutOwners,status))
    return `${layoutTaskLabels[status]} · ${layoutOwners[status]}. Работа доступна после проверки макета.`;
  if (!status && row.layoutCheckPending === true) return 'Нет макета. Ожидается проверка.';
  if (row.layoutMultiplicityPending === true)
    return row.layoutMultiplicityReason || 'Уточните кратность и согласуйте количество с менеджером.';
  return '';
}

export async function layoutRequest({view, body, signal} = {}) {
  const url = '/api/printing-layouts' + (view ? '?view=' + encodeURIComponent(view) : '');
  const response = await fetch(url,{
    signal,cache:'no-store',
    ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    throw Object.assign(new Error(data?.message || 'Загрузка макетов недоступна.'),{status:response.status});
  }
  return data;
}
