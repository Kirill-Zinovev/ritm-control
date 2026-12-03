import { validSupplyId } from '../src/workspace-write.mjs';

const maxBytes = 500_000;
const maxRows = 1_000;
const unexpectedCharacters = /[\x00-\x1f\x7f-\x9f]/u;

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function canonicalText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    value === value.trim() && value === value.normalize('NFC') && !unexpectedCharacters.test(value);
}

function readRecovery(value) {
  if (typeof value !== 'string' || value.length > maxBytes || new TextEncoder().encode(value).length > maxBytes) return;
  try {
    const data = JSON.parse(value);
    if (!exactKeys(data, ['version', 'capturedAt', 'rows']) || data.version !== 1 ||
        typeof data.capturedAt !== 'string' || new Date(data.capturedAt).toISOString() !== data.capturedAt ||
        !Array.isArray(data.rows) || data.rows.length < 1 || data.rows.length > maxRows) return;
    const identities = new Set();
    const rows = [];
    for (const row of data.rows) {
      if (!exactKeys(row, ['supplyId', 'rowId', 'article'])) return;
      const { supplyId, rowId, article } = row;
      if (!validSupplyId(supplyId) || !canonicalText(rowId) || !canonicalText(article) || article.includes('#')) return;
      const sheetId = supplyId.split(':')[1];
      if (!rowId.startsWith(`${sheetId}::`) || rowId.length === sheetId.length + 2) return;
      const identity = JSON.stringify([supplyId, rowId]);
      if (identities.has(identity)) return;
      identities.add(identity);
      rows.push({ supplyId, rowId, article });
    }
    return JSON.stringify(rows);
  } catch {
    return;
  }
}

let lastValue, lastRows;
export function printingBoxRecovery(value) {
  if (value !== lastValue) {
    lastValue = value;
    lastRows = readRecovery(value);
  }
  return lastRows;
}
