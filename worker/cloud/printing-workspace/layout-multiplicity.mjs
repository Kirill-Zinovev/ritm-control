import { createHash } from "node:crypto";
import { xeroxSheetCount } from "../../../agent/xeroxQuantity.js";
import { lookupApprovedLayouts } from "../layout-workflow.js";

const isQuantity = n => Number.isSafeInteger(n) && n > 0;

// Only new local rows explicitly admitted without a multiple are eligible.
// Historical facts and the quantity in the accepted order are never recalculated.
export async function projectLayoutMultiplicities(bindings, detail, department, stock = false) {
  if (bindings.RITM_LOCAL_D1_PRODUCTION !== "true" || bindings.RITM_LOCAL_LAYOUTS !== "true" || !detail.rows) return detail;
  const pending = detail.rows.filter(row => row.layoutMultiplicityPending === true && row.multiplicity == null &&
    isQuantity(row.plan) && row.printed === 0 && row.cut === 0 &&
    (department === "roll" ? Array.isArray(row.rolls) && row.rolls.length === 0 :
      row.taken === 0 && row.machine?.trim().toUpperCase() === "XEROX"));
  if (!pending.length) return detail;
  const states = await lookupApprovedLayouts(bindings, pending);
  const replacements = new Map();
  for (const [index, row] of pending.entries()) {
    const confirmed = states[index].approved;
    if (!confirmed) continue;
    const multiple = department === "roll" ? confirmed.rollMultiple : confirmed.xeroxMultiple;
    if (!isQuantity(multiple)) {
      replacements.set(row, { ...row, layoutMultiplicityReason: "Макет готов. Укажите кратность для этого станка." });
      continue;
    }
    const compatible = department === "roll" ? row.plan % multiple === 0 :
      xeroxSheetCount(row.plan, row.sheetsInProduct, multiple) !== null;
    if (!compatible) {
      replacements.set(row, { ...row, layoutMultiplicityReason:
        `Кратность ${multiple}. Менеджеру нужно подтвердить количество. Исходный план — ${row.plan} шт.` });
      continue;
    }
    const next = { ...row, multiplicity: multiple, layoutMultiplicityPending: false };
    if (department === "box") {
      const signature = stock
        ? [detail.id, row.article, row.rawUid, row.plan, row.machine, row.sheetsInProduct, multiple, row.areaPerPiece]
        : [row.id, row.article, row.machine, row.plan, row.sheetsInProduct, multiple, row.areaPerPiece];
      next.fingerprint = createHash("sha256").update(JSON.stringify(signature)).digest("hex");
    }
    replacements.set(row, next);
  }
  return replacements.size ? { ...detail, rows: detail.rows.map(row => replacements.get(row) ?? row) } : detail;
}
