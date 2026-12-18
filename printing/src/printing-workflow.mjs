const EPSILON = 1e-8;
export const MAX_ROLLS = 500;
export const normalize = value => String(value ?? '').trim().toLocaleLowerCase('ru');

function urgentFirst(items, isUrgent) {
  const urgent = [], regular = [];
  for (const item of items) (isUrgent(item) ? urgent : regular).push(item);
  return [...urgent,...regular];
}

export function stockRowIsUrgent(row, destination) {
  return row.urgent === true || (row.urgent !== false && destination === 'urgent');
}

export function isUrgentStockList(supply) {
  return supply?.kind === 'stock' && (supply.stockDestination === 'urgent' || supply.hasUrgentStockRows === true);
}

export function hasUrgentStockRows(rows, destination) {
  return rows.some(row => row.plan > 0 && (row.printed == null || row.printed < row.plan) &&
    stockRowIsUrgent(row, destination));
}

export function prioritizeUrgentSupplies(supplies) {
  return urgentFirst(supplies, supply => supply.kind === 'stock' ? isUrgentStockList(supply)
    : typeof supply.name === 'string' && supply.name.includes('🔥'));
}

export function prioritizeUrgentStockRows(rows) {
  return urgentFirst(rows, row => row.urgent === true);
}

export function printMachineLabel(value) {
  const label = String(value ?? '').trim();
  const key = normalize(label);
  return key === 'уф планшет' || key === 'уф-планшет' ? 'УФ планшет' : label;
}

export function rollGroupKey(roll, warehouseStock = false, archived = false) {
  const name = normalize(roll?.name);
  if (!name || !roll.id) return null;
  const identity = [name, Math.max(1, Number(roll.number) || 1)];
  // An archived assignment and a newly assigned roll can reuse the same name.
  if (archived) identity.push('archived');
  if (warehouseStock && typeof roll.sourceGroupId === 'string' && /^[a-f0-9]{64}$/.test(roll.sourceGroupId)) {
    identity.push('source', roll.sourceGroupId);
  }
  return JSON.stringify(identity);
}

export function rollCanDelete(roll) {
  return !!roll?.id && Number.isSafeInteger(roll.quantity) && roll.quantity > 0 && !roll.legacyOnly &&
    roll.printed === 0 && roll.cut === 0 && !roll.cutterStart;
}

export function rollSizeLabel(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu,' ')
    .replace(/(\d)\s*[xх×]\s*(?=\d)/giu,'$1 × ') : '';
}

export const operationNames = {take:'В работу',print:'Печать',cut:'Порезка'};

export function matchesArticle(row, query) {
  return normalize(row.article + ' ' + (row.name || '')).includes(query);
}

export function printEmployee(value) {
  const prefix = normalize(value).charAt(0);
  if (prefix === 'д' || prefix === 'd') return 'Дмитрий';
  if (prefix === 'а' || prefix === 'a') return 'Андрей';
  if (prefix === 'п' || prefix === 'p') return 'Паша';
  return '';
}

export function rollEmployee(roll, row, operation) {
  if (!roll) return '';
  if (operation === 'print') return printEmployee(roll.name) || printEmployee(roll.printEmployee);
  if (operation !== 'cut' || row.cutEmployeeCode == null) return '';
  const code = normalize(row.cutEmployeeCode).replace(/[^a-zа-я0-9]/gu,'');
  return !code || ['luk','lukman','лукман'].includes(code) ? 'Лукман' : '';
}

export function rollTitle(roll) {
  return [roll.name, Number(roll.number) > 1 ? '№' + roll.number : ''].filter(Boolean).join(' ');
}

export function matchesRoll(roll, query) {
  const value = normalize(query);
  if (!value) return false;
  if (normalize(roll.name) === value) return true;
  const spacingAroundNumber = /\s*№\s*/gu;
  return value.includes('№') &&
    normalize(rollTitle(roll)).replace(spacingAroundNumber,'№') === value.replace(spacingAroundNumber,'№');
}

export const isXerox = row => /^(xerox|ксерокс|x|х)$/iu.test(normalize(row.machine));

export function unitFactor(row, unit) {
  if (unit === 'pieces') return 1;
  if (unit !== 'sheets' || !isXerox(row)) return null;
  const {sheetsInProduct, multiplicity} = row;
  return Number.isSafeInteger(sheetsInProduct) && sheetsInProduct > 0 &&
    Number.isSafeInteger(multiplicity) && multiplicity > 0 ? multiplicity / sheetsInProduct : null;
}

export function localTotal(records, operation, rollId = '') {
  return records
    .filter(record => record.operation === operation && (record.rollId || '') === rollId)
    .reduce((sum, record) => sum + record.pieces, 0);
}

export function workRemaining(operation, plan, printed, cut) {
  if (!Number.isFinite(printed)) return null;
  if (operation === 'print' && Number.isFinite(plan)) return Math.max(0, plan - printed);
  if (operation === 'cut' && Number.isFinite(cut)) return Math.max(0, printed - cut);
  return null;
}

export function boxStockScope(supply) {
  if (supply?.kind !== 'stock') return false;
  return /^ritm-stock-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:2$/i.test(supply.id) ? 'strict' : 'legacy';
}

export function boxPrintUsesIntake(row, stock = false) {
  if (stock) return stock !== 'legacy' || row.taken != null;
  // Ordinary Xerox work can be printed directly. Old rows may lack intake data.
  return row.taken != null && !!row.machine && !isXerox(row);
}

export function boxWorkRemaining(row, records, operation, stock = false) {
  const printed = row.printed == null ? null : row.printed + localTotal(records,'print');
  const cut = row.cut == null ? null : row.cut + localTotal(records,'cut');
  if (operation === 'cut' && !boxPrintPlanComplete(row,records))
    return Number.isFinite(printed) && Number.isFinite(cut) && Number.isSafeInteger(row.plan) && row.plan > 0 ? 0 : null;
  if (operation !== 'print' || !boxPrintUsesIntake(row,stock)) {
    return workRemaining(operation,row.plan,printed,cut);
  }
  const taken = Number.isFinite(row.taken) && row.taken >= 0 ? row.taken + localTotal(records,'take') : null;
  if (taken === null || !Number.isFinite(row.plan)) return null;
  return workRemaining(operation,Math.min(row.plan,taken),printed,cut);
}

export function boxWorkEntry(row, records, operation, working, stock = false) {
  if (working && !row.fingerprint) return {error:'Строка не подтверждена журналом'};
  const remaining = boxWorkRemaining(row,records,operation,stock);
  if (remaining == null) return {error:'Остаток не подтверждён'};
  if (remaining <= EPSILON) return {error:operation === 'cut' ? boxPrintPlanComplete(row,records)
    ? 'Нет напечатанного остатка для порезки' : 'Сначала напечатайте весь тираж артикула.' :
    boxPrintUsesIntake(row,stock) && !boxPrintPlanComplete(row,records) ? 'Нет взятого в работу остатка для печати' : 'Весь тираж напечатан'};
  const sheetFactor = isXerox(row) ? unitFactor(row,'sheets') : 1;
  if (sheetFactor == null) return {error:'Количество листов не подтверждено'};
  const useSheets = isXerox(row) && (remaining + EPSILON >= sheetFactor || remaining + EPSILON < 1);
  const unit = useSheets ? 'sheets' : 'pieces';
  const factor = useSheets ? sheetFactor : 1;
  const quantity = Math.floor(remaining / factor + EPSILON);
  if (quantity < 1 || quantity > 1000000) return {error:'Количество нужно указать отдельно в карточке артикула'};
  return {quantity,unit,pieces:quantity * factor};
}

export function boxPrintPlanComplete(row, records = []) {
  return Number.isSafeInteger(row.plan) && row.plan > 0 && Number.isFinite(row.printed) &&
    row.printed + localTotal(records,'print') >= row.plan - EPSILON;
}

export function boxWorkComplete(row, records = []) {
  return boxPrintPlanComplete(row,records) && Number.isFinite(row.cut) &&
    row.cut + localTotal(records,'cut') >= row.plan - EPSILON;
}

export function takeRemaining(row, records) {
  if (boxPrintPlanComplete(row,records)) return 0;
  if (row.taken == null || !row.machine || !Number.isSafeInteger(row.plan) || row.plan < 1) return null;
  return Math.max(0, row.plan - row.taken - localTotal(records, 'take'));
}

export function boxQueueStage(row, records = [], stock = false) {
  if (row.stockArchived) return 'archived';
  if (boxWorkComplete(row,records)) return 'completed';
  if ((row.taken ?? 0) + localTotal(records,'take') > EPSILON ||
      (row.printed ?? 0) + localTotal(records,'print') > EPSILON ||
      (row.cut ?? 0) + localTotal(records,'cut') > EPSILON) return 'work';
  // Rows imported without intake data may still support direct printing.
  return takeRemaining(row,records) == null && boxWorkRemaining(row,records,'print',stock) > EPSILON
    ? 'work' : 'take';
}

export function boxQueueWorkMatches(row, records, action, working, stock = false) {
  if (boxQueueStage(row,records,stock) !== 'work') return false;
  const canCut = !boxWorkEntry(row,records,'cut',working,stock).error;
  // Keep the row reachable in Print while it waits for more intake or corrected data.
  return action === 'cut' ? canCut : !canCut;
}

export function boxTakeBlockReason(row, records, working) {
  if (boxPrintPlanComplete(row,records)) return 'План печати выполнен';
  const remaining = takeRemaining(row,records);
  if (remaining == null) return 'Остаток для взятия не подтверждён';
  if (remaining <= 1e-8) return 'Уже взято в работу';
  if (working && !row.fingerprint) return 'Строка не подтверждена журналом';
  return '';
}

export function boxTakeCount(rows, working) {
  return rows.filter(row => boxQueueStage(row) === 'take' && !boxTakeBlockReason(row,[],working)).length;
}

export function boxPrintCount(rows, stock) {
  return rows.filter(row => boxQueueStage(row,[],stock) === 'work' && boxWorkRemaining(row,[],'print',stock) > EPSILON).length;
}

const clipboardQuantity = new Intl.NumberFormat('ru-RU', {
  useGrouping:false, maximumFractionDigits:8,
});

export function boxSelectionText(rows, entryForRow) {
  const lines = [];
  for (const row of rows) {
    const entry = entryForRow(row);
    if (!Number.isFinite(entry?.pieces) || entry.pieces <= 0) {
      return {error:row.article+' — '+(entry?.error || 'Количество не подтверждено.')};
    }
    const article = String(row.article ?? '').trim();
    if (!article || /[\t\r\n]/u.test(article)) return {error:'Проверьте артикул выбранной позиции.'};
    const cell = /^[=+\-@]/u.test(article) ? "'"+article : article;
    lines.push(cell+'\t'+clipboardQuantity.format(entry.pieces));
  }
  return {text:lines.join('\n')};
}

export function takeEntry(row, records, draft = {}) {
  const remaining = takeRemaining(row, records);
  const valid = (quantity, unit, pieces) => ({quantity, unit, pieces});
  if (remaining == null) return {error:'Не подтверждён остаток для взятия в работу.'};
  const unit = isXerox(row) ? draft.unit || 'pieces' : 'pieces';
  const factor = unitFactor(row, unit);
  if (factor == null) return {error:'Нет кратности или количества листов на изделие.'};
  const raw = String(draft.quantity ?? '').trim();
  if (!raw) {
    if (remaining <= EPSILON) return {skip:true};
    const count = remaining / factor;
    if (Math.abs(count - Math.round(count)) <= EPSILON) return valid(Math.round(count), unit, remaining);
    const alternative = unit === 'sheets' ? 'pieces' : 'sheets';
    const alternativeFactor = unitFactor(row, alternative);
    const alternativeCount = alternativeFactor ? remaining / alternativeFactor : NaN;
    if (Math.abs(alternativeCount - Math.round(alternativeCount)) <= EPSILON) {
      return valid(Math.round(alternativeCount), alternative, remaining);
    }
    return {error:'Укажите целое количество листов или штук.'};
  }
  const quantity = Number(raw);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000000) {
    return {error:'Укажите целое количество от 1 до 1 000 000.'};
  }
  const pieces = quantity * factor;
  if (pieces - remaining > EPSILON) return {error:'Количество превышает доступный остаток.'};
  return valid(quantity, unit, pieces);
}

export function rollUnassigned(row) {
  if (!Array.isArray(row.rolls) || !Number.isSafeInteger(row.plan) || row.plan < 0) return 0;
  return Math.max(0, row.plan - row.rolls.reduce((sum, roll) => sum + roll.quantity, 0));
}

const validRollCount = count => Number.isSafeInteger(count) && count >= 1 && count <= MAX_ROLLS;

export function rollDraftDefaults(row, draft = {}) {
  const count = String(draft.count ?? '').trim() ? Number(draft.count) : 1;
  const remaining = rollUnassigned(row);
  return {count, remaining, quantity:validRollCount(count) ? Math.floor(remaining / count) : 0};
}

export function rollDraft(row, draft = {}, sharedName) {
  const name = String(sharedName ?? draft.name ?? '').trim();
  const defaults = rollDraftDefaults(row,draft);
  const {count,remaining} = defaults;
  const quantity = String(draft.quantity ?? '').trim() ? Number(draft.quantity) : defaults.quantity;
  if (!Array.isArray(row.rolls)) return {error:'Список рулонов недоступен.'};
  if (!name || name.length > 60 || !printEmployee(name)) return {error:'Название должно начинаться с д, а или п.'};
  if (!validRollCount(count) ||
      !Number.isSafeInteger(quantity) || quantity < 1 || !Number.isSafeInteger(quantity * count)) {
    return {error:'Укажите целое количество штук и рулонов.'};
  }
  if (quantity * count > remaining + EPSILON) {
    return {error:'Превышен остаток. Доступно ' + remaining + ' шт.'};
  }
  return {name, quantity, count};
}

export function newRolls(row, {name, quantity, count}, supplyId) {
  const last = row.rolls
    .filter(roll => normalize(roll.name) === normalize(name))
    .reduce((max, roll) => Math.max(max, Number(roll.number) || 1), 0);
  return Array.from({length:count}, (_, index) => ({
    id:crypto.randomUUID(), supplyId, rowId:row.id, name, number:last + index + 1,
    quantity, printed:0, cut:0, local:true,
  }));
}
