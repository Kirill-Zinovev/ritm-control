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
export function projectLocalPrintingProgress(snapshot, nativePositions) {
  const targets = [];
  function identify(orders, stockDepartment) {
    return orders.map(order => {
      const department = stockDepartment || departmentBySource.get(order.sourceId);
      const target = { order, department, matches: mainIdentity(order, department) };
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
  function project({ order, department, result }) {
    if (!result) return order;
    if (result.conflict || result.row && used.get(result.row) > 1) {
      localPrinting.conflicts++;
    } else if (result.missing) {
      localPrinting.missing++;
    } else {
      localPrinting.applied++;
      if (progress(result.row.printed) === null || progress(result.row.cut) === null) localPrinting.incomplete++;
      return withProgress(order, result.row);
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
