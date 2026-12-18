import { matchesRoll, rollEmployee, rollTitle, rollUnassigned, workRemaining } from './printing-workflow.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function rollQueueStage(row, records = []) {
  let extraPrinted = 0;
  const printedByRoll = new Map();
  for (const record of records) {
    if (record.operation !== 'print' || !Number.isFinite(record.pieces) || record.pieces <= 0) continue;
    extraPrinted += record.pieces;
    printedByRoll.set(record.rollId, (printedByRoll.get(record.rollId) ?? 0) + record.pieces);
  }

  if (count(row.plan) && row.plan > 0 && Number.isFinite(row.printed) && row.printed >= 0 &&
      row.printed + extraPrinted >= row.plan) return 'completed';

  const assigned = Array.isArray(row.rolls) && row.rolls.some(roll => !roll.legacyOnly && count(roll.quantity) && roll.quantity > 0 &&
    (!count(roll.printed) || roll.printed + (printedByRoll.get(roll.id) ?? 0) < roll.quantity));
  return assigned ? 'printing' : 'to-print';
}

export function rollQueueCounts(stages, rows) {
  const counts = {'to-print': 0, printing: 0, completed: 0};
  const visibleStages = rows ? rows.map(row => stages.get(row.id)) : stages.values();
  for (const stage of visibleStages) {
    if (Object.hasOwn(counts,stage)) counts[stage]++;
  }
  return counts;
}

export function rollSearchStage(preferred, counts) {
  if (!counts || counts[preferred] > 0) return preferred;
  return Object.keys(counts).find(stage => counts[stage] > 0) ?? preferred;
}

export function rollWorkChoice(row, query, working, {includeCut = true} = {}) {
  const unassigned = rollUnassigned(row);
  const needsAssignment = !query.trim() && unassigned > 0 && (!count(row.printed) || row.printed < row.plan);
  const matchingPrint = !query.trim() || row.rolls?.some(roll =>
    !roll.legacyOnly && roll.quantity > roll.printed && matchesRoll(roll,query));
  const printRemaining = working && matchingPrint && count(row.plan) && count(row.printed)
    ? Math.max(0,row.plan-row.printed) : 0;
  return {
    row, printRemaining, unassigned, needsAssignment,
    print:working ? rollBatchEntries(row,'print',query) : [],
    cut:working && includeCut ? rollBatchEntries(row,'cut',query) : [],
  };
}

export function rollChoiceMatches(choice, operation = '') {
  const printing = choice.print.length > 0 || choice.printRemaining > 0 || choice.needsAssignment;
  const cutting = choice.cut.length > 0;
  if (operation === 'print') return printing;
  if (operation === 'cut') return cutting;
  return choice.unassigned > 0 || printing || cutting;
}

function rowRemaining(row, operation) {
  if (!Array.isArray(row.rolls) || !count(row.plan) ||
      !Number.isFinite(row.areaPerPiece) || row.areaPerPiece <= 0) return 0;
  const total = field => row[field] ?? row.rolls.reduce((sum, roll) => sum + (count(roll[field]) ? roll[field] : NaN), 0);
  const printed = total('printed'), cut = total('cut');
  if (!count(printed) || (operation === 'cut' && !count(cut))) return 0;
  return workRemaining(operation, row.plan, Math.min(row.plan, printed), cut) ?? 0;
}

export function rollBatchQuantity(row, roll, operation, budget = rowRemaining(row, operation)) {
  if (!budget || roll.legacyOnly || !count(roll.quantity) || !count(roll.printed) ||
      (operation === 'cut' && !count(roll.cut))) return 0;
  const remaining = workRemaining(operation, roll.quantity, Math.min(roll.quantity, roll.printed), roll.cut);
  return Math.min(budget, remaining ?? 0);
}

export function rollBatchEntries(row, operation, query = '') {
  let budget = rowRemaining(row, operation);
  if (budget <= 0) return [];
  const entries = [];
  for (const roll of row.rolls) {
    if (!budget) break;
    if (query.trim() && !matchesRoll(roll, query)) continue;
    const quantity = rollBatchQuantity(row, roll, operation, budget);
    const employee = rollEmployee(roll, row, operation);
    if (!quantity || !employee) continue;
    entries.push({
      rowId:row.id, rollId:roll.id, quantity, expectedQuantity:roll.quantity,
      expectedActual:operation === 'cut' ? roll.cut : roll.printed,
      name:rollTitle(roll), employee,
    });
    budget -= quantity;
  }
  return entries;
}
