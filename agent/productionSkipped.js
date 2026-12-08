import { MAX_SUPPLY_QUANTITY } from "./rollSupply.js";

const lineKey = ({ article, quantity }) => JSON.stringify([article, quantity]);

export function validateSkippedCancellation(input) {
  if (!input || input.action !== "cancelSkipped" || input.explicitWriteApproval !== true ||
      Object.keys(input).sort().join(",") !== "action,explicitWriteApproval,lines,operationId" ||
      typeof input.operationId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.operationId) ||
      !Array.isArray(input.lines) || !input.lines.length || input.lines.length > 500 ||
      input.lines.some(line => !line || Object.keys(line).sort().join(",") !== "article,quantity" ||
        typeof line.article !== "string" || !line.article.trim() || line.article.length > 120 ||
        !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_SUPPLY_QUANTITY) ||
      new Set(input.lines.map(lineKey)).size !== input.lines.length) {
    throw Object.assign(new Error("Подтвердите отмену выбранных пропущенных позиций."), {
      code: "production_skipped_invalid", status: 400,
    });
  }
  return input.lines;
}

export function remainingSkippedLines(lines = [], cancelled = []) {
  const keys = new Set(cancelled.map(lineKey));
  return lines.filter(line => !keys.has(lineKey(line)));
}

export function selectSkippedCancellation(requested, remaining, cancelled = []) {
  const available = new Set(remaining.map(lineKey));
  const newLines = remainingSkippedLines(requested, cancelled);
  if (newLines.some(line => !available.has(lineKey(line)))) {
    throw Object.assign(new Error("Список пропущенных позиций изменился. Обновите поставки и повторите выбор."), {
      code: "production_skipped_changed", status: 409,
    });
  }
  return newLines;
}
