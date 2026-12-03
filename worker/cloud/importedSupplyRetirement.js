import { physicalShipmentId } from "./productionOperationTarget.js";

export const productionShipmentId = /^RITM-(?:ROLL-\d{1,15}|BOX-\d{1,15}|SUPPLY-[a-fA-F0-9-]{36})$/;

function partKey(part) {
  return JSON.stringify([part.department, part.documentId, part.sheetId]);
}

function archivedPart(row) {
  const department = row.sourceId === "roll-printing" ? "roll" : row.sourceId === "box-printing" ? "box" : null;
  if (!department || typeof row.spreadsheetId !== "string" ||
      !/^[\w-]{20,100}$/.test(row.spreadsheetId) || !Number.isSafeInteger(row.sheetId) || row.sheetId < 0 ||
      row.sheetId >= 1e15 ||
      row.spreadsheetId.startsWith("RITM_LOCAL_D1_")) return null;
  return { department, documentId: row.spreadsheetId, sheetId: row.sheetId };
}

function addShipmentId(candidate, id) {
  if (!id) return;
  if (typeof id !== "string" || !productionShipmentId.test(id)) candidate.ambiguous = true;
  else candidate.shipmentIds.add(id);
}

export function importedRetirementTargets(snapshot, registry) {
  const candidates = new Map();
  for (const sheet of snapshot.sheets || []) {
    const part = archivedPart(sheet);
    if (!part || typeof sheet.name !== "string" || !sheet.name.trim()) continue;
    const key = partKey(part);
    const candidate = candidates.get(key) || { part, name: sheet.name, rows: 0, shipmentIds: new Set() };
    if (sheet.name !== candidate.name) candidate.ambiguous = true;
    addShipmentId(candidate, sheet.assemblyShipmentId);
    candidates.set(key, candidate);
  }
  for (const row of snapshot.supplies || []) {
    const part = archivedPart(row);
    const candidate = part && candidates.get(partKey(part));
    if (!candidate) continue;
    candidate.rows++;
    addShipmentId(candidate, row.assemblyShipmentId);
    if (row.printingSupplyId && row.printingSupplyId !== `${part.documentId}:${part.sheetId}`) candidate.ambiguous = true;
  }
  const manifests = new Map();
  for (const supply of registry || []) {
    for (const part of supply.parts || []) {
      const candidate = candidates.get(partKey(part));
      if (!candidate) continue;
      addShipmentId(candidate, supply.id);
      if (typeof supply.name === "string" && supply.name.trim()) manifests.set(supply.id, supply.name);
    }
  }

  const groups = new Map(), blocked = new Set(), owners = new Map();
  for (const candidate of candidates.values()) {
    const physical = physicalShipmentId(candidate.part);
    const linked = [...candidate.shipmentIds].filter(id => id !== physical);
    const id = linked[0] || physical;
    const aliases = owners.get(physical) || new Set();
    aliases.add(id);
    owners.set(physical, aliases);
    if (candidate.ambiguous || linked.length > 1) {
      for (const involved of [physical, ...linked]) blocked.add(involved);
      continue;
    }
    const group = groups.get(id) || [];
    group.push(candidate);
    groups.set(id, group);
  }

  return [...groups].flatMap(([id, group]) => {
    if (blocked.has(id) || (owners.get(id)?.size || 0) > 1) return [];
    const ordered = group.sort((first, second) => Number(first.part.department === "box") - Number(second.part.department === "box"));
    const physicalIds = ordered.map(({ part }) => physicalShipmentId(part));
    // Older Assembly imports may identify a registered shipment by its individual sheets.
    const aliases = physicalIds.filter(alias => !blocked.has(alias) && owners.get(alias)?.size === 1 &&
      (!groups.has(alias) || alias === id));
    return [{ id, name: manifests.get(id) || ordered[0].name, shipmentIds: [...new Set([id, ...aliases])],
      parts: ordered.map(({ part }) => part), partRows: ordered.map(({ rows }) => rows) }];
  });
}
