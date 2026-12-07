const departmentBySource = new Map([
  ["roll-printing", "roll"], ["box-printing", "box"],
]);
const departments = new Set(departmentBySource.values());
const epsilon = 1e-8;
const asText = value => typeof value === "string" ? value.trim() : "";
const articleOf = value => asText(value).normalize("NFC").toUpperCase();
const progress = value => Number.isFinite(value) && value >= 0 ? value : null;

function keys(department, supplyId, rowId, rawUid) {
  if (!department || !supplyId) return [];
  return [
    rowId && JSON.stringify([department, supplyId, "row", rowId]),
    rawUid && JSON.stringify([department, supplyId, "uid", rawUid]),
  ].filter(Boolean);
}

function mainIdentity(order, department) {
  const book = asText(order.spreadsheetId);
  const sheet = order.sheetId;
  const supplyId = asText(order.printingSupplyId) ||
    (book && Number.isSafeInteger(sheet) && sheet >= 0 ? `${book}:${sheet}` : "");
  const uid = asText(order.uid);
  const rowId = asText(order.printingPositionId) ||
    (uid && !/::row:\d+$/.test(uid) && Number.isSafeInteger(order.row) && order.row > 0
      ? `${uid}:${order.row}` : "");
  const rawUid = asText(order.rawUid);
  return keys(department, supplyId, rowId, rawUid);
}

function uniqueIndex(rows, identity) {
  const index = new Map();
  for (const row of rows) {
    for (const key of identity(row)) index.set(key, index.has(key) ? null : row);
  }
  return index;
}

function match(order, matches, mainIndex, localIndex) {
  const article = articleOf(order.article);
  for (const key of matches) {
    if (!localIndex.has(key)) continue;
    const row = localIndex.get(key);
    if (mainIndex.get(key) === null || row === null || !article ||
        articleOf(row.article) !== article || progress(row.plan) === null ||
        !(order.quantity > 0) || !Number.isFinite(order.quantity) ||
        Math.abs(row.plan - order.quantity) > epsilon) return { conflict: true };
    return { row };
  }
  return { missing: true };
}

// A Box import held some verified Xerox facts because packing ran ahead.
// The local bridge attests individual import receipts. Current work, including
// a corrected zero, always takes precedence over that historical evidence.
function progressFromImportHold(order, row) {
  const hold = row.archiveHold;
  if (hold?.reason !== "packed-ahead-of-source-cut" || row.department !== "box" ||
      row.revision !== 0 || row.printed !== null || row.cut !== null ||
      row.taken !== null || row.cutAvailable !== null || order.sourceId !== "box-printing" ||
      order.archived || asText(order.sourceMachine).toUpperCase() !== "XEROX") return row;

  const plan = order.quantity;
  const uid = `${order.sheetId}::${order.rawUid}`;
  const rowId = `${uid}:${order.row}`;
  const supplyId = `${order.spreadsheetId}:${order.sheetId}`;
  if (!asText(order.spreadsheetId) || !Number.isSafeInteger(order.sheetId) || order.sheetId < 0 ||
      !asText(order.rawUid) || !Number.isSafeInteger(order.row) || order.row <= 0 ||
      order.uid !== uid || row.supplyId !== supplyId || hold.supplyId !== supplyId ||
      row.rowId !== rowId || hold.rowId !== rowId || row.rawUid !== order.rawUid ||
      hold.rawUid !== order.rawUid || row.article !== order.article || hold.article !== order.article ||
      row.plan !== plan || hold.plan !== plan || hold.printed !== plan || hold.cut !== plan) return row;

  // The archived per-piece totals must also agree with both physical sheet
  // counts. Packing, including any overage, cannot establish printing or cutting.
  const { multiplicity, sheetsInProduct, planningPrinted, planningCut } = order;
  const factors = [plan, multiplicity, sheetsInProduct, planningPrinted, planningCut];
  if (order.productionTabComplete !== true || order.planningPhysicalUnits !== true ||
      order.printProgress !== plan || order.cutProgress !== plan || order.remainingPrint !== 0 ||
      !factors.every(value => Number.isSafeInteger(value) && value > 0) ||
      planningPrinted !== planningCut ||
      BigInt(planningPrinted) * BigInt(multiplicity) !== BigInt(plan) * BigInt(sheetsInProduct)) return row;
  return { ...row, printed: hold.printed, cut: hold.cut };
}

function withProgress(order, row) {
  const printed = progress(row.printed);
  const cut = progress(row.cut);
  return {
    ...order,
    printProgress: printed,
    cutProgress: cut,
    remainingPrint: printed === null ? null : Math.max(0, order.quantity - printed),
    planningPrinted: printed,
    planningCut: cut,
    planningPhysicalUnits: false,
    productionTabComplete: printed !== null && cut !== null &&
      printed + epsilon >= order.quantity && cut + epsilon >= order.quantity,
    cutMarkMissing: false,
    localPrintingCutAvailable: progress(row.cutAvailable),
    ...(row.department === "box" && { workspaceTaken: progress(row.taken) }),
  };
}

// printing_positions keeps current piece totals after corrections. Journal
// deliveries can be replayed independently for employee reporting.
export function projectLocalPrintingProgress(snapshot, nativePositions, { allowArchiveHolds = false } = {}) {
  const targets = [];
  function identify(orders, stockDepartment) {
    return orders.map(order => {
      const department = stockDepartment || departmentBySource.get(order.sourceId);
      const target = { order, department, stockDepartment, matches: mainIdentity(order, department) };
      if (department) targets.push(target);
      return target;
    });
  }
  const supplies = identify(snapshot.supplies || []);
  const stockRoll = snapshot.stockRoll?.orders?.length ? identify(snapshot.stockRoll.orders, "roll") : null;
  const stockBox = snapshot.stockBox?.orders?.length ? identify(snapshot.stockBox.orders, "box") : null;
  const mainIndex = uniqueIndex(targets, target => target.matches);
  const rows = Array.isArray(nativePositions) ? nativePositions.filter(row => row && departments.has(row.department)) : [];
  const localIndex = uniqueIndex(rows, row =>
    keys(row.department, asText(row.supplyId), asText(row.rowId), asText(row.rawUid)));
  const used = new Map();
  for (const target of targets) {
    const result = match(target.order, target.matches, mainIndex, localIndex);
    target.result = result;
    if (result.row) used.set(result.row, (used.get(result.row) || 0) + 1);
  }

  const localPrinting = { applied: 0, missing: 0, conflicts: 0, incomplete: 0 };
  function project(target) {
    const { order, department, result } = target;
    if (!result) return order;
    if (result.conflict || result.row && used.get(result.row) > 1) {
      localPrinting.conflicts++;
    } else if (result.missing) {
      localPrinting.missing++;
    } else {
      localPrinting.applied++;
      let row = result.row;
      if (allowArchiveHolds && row.archiveHold && !target.stockDepartment && target.matches.length === 2 &&
          target.matches.every(key => mainIndex.get(key) === target && localIndex.get(key) === row)) {
        row = progressFromImportHold(order, row);
      }
      if (progress(row.printed) === null || progress(row.cut) === null) localPrinting.incomplete++;
      return withProgress(order, row);
    }
    // Legacy rows can keep their historical snapshot when there is no native
    // identity. A local row reserved for Printing must not show a cached zero.
    return order.printingSupplyId || order.printingPositionId
      ? withProgress(order, { department })
      : order;
  }

  return {
    ...snapshot,
    supplies: supplies.map(project),
    ...(stockRoll && { stockRoll: { ...snapshot.stockRoll, orders: stockRoll.map(project) } }),
    ...(stockBox && { stockBox: { ...snapshot.stockBox, orders: stockBox.map(project) } }),
    localPrinting,
  };
}
