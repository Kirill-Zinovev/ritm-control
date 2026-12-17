import { CloudError } from "./access.js";

const shop = value => String(value ?? "").trim().replace(/^магазин\s+/iu, "");
const validStore = value => /^[12]$/.test(value);

function conflict() {
  throw new CloudError("local_position_ambiguous",
    "У этой позиции разные привязки в Печати и Сборке. Проверьте магазин и количество. План не изменён.", 409);
}

// Keep the verified IDs in the receipt. Never search for the article again
// during feed retries: it may have been added to the same supply a second time.
export async function resolvePositionTargets(service, { position, parts, shipmentIds, rows, market, store, assembly, printing }) {
  if (!service) return { assembly, printing };
  const { article, quantity, name } = position;
  const bySupply = new Map(parts.map(part => [part.documentId + ":" + part.sheetId, part.department]));
  const supplyIds = [...bySupply.keys()];
  let candidates;
  try {
    const response = await service.fetch("https://ritm-position.internal/targets", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ shipmentIds, supplyIds, article }),
    });
    if (response.ok) candidates = await response.json();
  } catch { /* Retry from the original, unchanged plan. */ }
  if (![candidates?.assembly, candidates?.printing].every(Array.isArray))
    throw new CloudError("local_position_lookup_failed", "Не удалось сверить Печать и Сборку. План не изменён. Повторите снятие.", 503);

  const sameSku = rows.filter(row => row.article === article &&
    bySupply.get(row.spreadsheetId + ":" + row.sheetId) + "-printing" === row.sourceId);
  const exactPrint = candidates.printing.filter(row => row.supplyId === printing.supplyId &&
    (row.rowId === printing.rowId || (printing.rawUid && row.rawUid === printing.rawUid)));
  const exactAssembly = candidates.assembly.filter(row => assembly.includes(row.positionId));
  if (exactPrint.length > 1 || exactAssembly.length > 1) conflict();
  const confirmedStore = [store, exactPrint[0]?.store, exactAssembly[0]?.store].map(shop).find(validStore);
  const unique = sameSku.length === 1;
  function resolve(list, exact) {
    if (!list.length) return null;
    if (list.length > 500 || (unique && list.length > 1)) conflict();
    if (exact.length) return exact[0];
    // Imported sheets can predate a move between Box and Roll. A different
    // ID is safe only for one original row and one independently verified peer.
    if (!unique || !validStore(confirmedStore) || !market) conflict();
    return list[0];
  }
  const actual = resolve(candidates.printing, exactPrint);
  const packing = resolve(candidates.assembly, exactAssembly);
  for (const row of [actual, packing]) {
    if (!row) continue;
    if (row.plan !== quantity || row.title !== name ||
        (validStore(confirmedStore) && validStore(shop(row.store)) && shop(row.store) !== confirmedStore)) conflict();
  }
  if (packing) {
    const id = packing.positionId;
    if (!shipmentIds.includes(packing.shipmentId) || typeof id !== "string" || id.length > 1500 ||
        !id.startsWith(packing.shipmentId + "|") || !id.endsWith("|" + article) ||
        (market && packing.market !== market)) conflict();
    if (!exactAssembly.length) {
      const key = id.slice(packing.shipmentId.length + 1, -(article.length + 1));
      const match = /^(?:box:(\d+)\|)?(?:uid|row):[^|]+$/u.exec(key);
      if (!match || shop(packing.store) !== confirmedStore ||
          !parts.some(p => match[1] ? p.department === "box" && String(p.sheetId) === match[1] : p.department === "roll")) conflict();
      assembly = [...assembly, id];
    }
  }
  const aliases = [];
  if (actual) {
    if (bySupply.get(actual.supplyId) !== actual.department ||
        typeof actual.rowId !== "string" || !actual.rowId.trim() || actual.rowId.length > 240 ||
        typeof actual.rawUid !== "string" || actual.rawUid.length > 240 ||
        (exactPrint.length && printing.rawUid && actual.rawUid !== printing.rawUid)) conflict();
    if (!exactPrint.length && shop(actual.store) !== confirmedStore) conflict();
    // Keep the canonical target as well, in case the original import is still in flight.
    if (actual.supplyId !== printing.supplyId || actual.rowId !== printing.rowId)
      aliases.push({ department: actual.department, supplyId: actual.supplyId, rowId: actual.rowId,
        rawUid: actual.rawUid, article });
  }
  return { assembly, printing, ...(aliases.length && { printingAliases: aliases }) };
}
