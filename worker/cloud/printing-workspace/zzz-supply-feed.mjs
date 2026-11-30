import { createHash } from "node:crypto";
import { CloudError, json } from "../access.js";
import { readConfirmedSupplySource } from "../assemblyV2Feed.js";
import { matchesSupplyReadSignature } from "../ritmSupplyReadAuth.js";
import { isPrintingDepartment } from "./printing-departments.mjs";
import { formatRows, grouped, status } from "./workspace-data.mjs";
import { rollCutAvailable, shipmentOrderFacts, summarizeShipment } from "./shipment-progress.mjs";
import { validSupplyId } from "./workspace-write.mjs";

const managed = /^RITM-SUPPLY-[a-f0-9-]{36}$/i;
const sheetRow = ({ sheetId, row }) => `${sheetId}:${row}`;
const positive = value => Number.isFinite(value) && value > 0;

function confirmedGroups(feed, snapshot, department, since) {
  const confirmed = new Map();
  for (const supply of feed.supplies) {
    if (!managed.test(supply.shipmentId) || (since !== null && !(Date.parse(supply.createdAt) >= Number(since)))) continue;
    for (const position of supply.positions) {
      if (position.sourceId !== `${department}-printing`) continue;
      const sheet = confirmed.get(position.sheetId) || { supply, positions: new Map() };
      if (sheet.supply !== supply || sheet.positions.has(sheetRow(position))) {
        throw new CloudError("zzz_supply_conflict", "Связь позиций РИТМа требует проверки.", 409);
      }
      sheet.positions.set(sheetRow(position), position);
      confirmed.set(position.sheetId, sheet);
    }
  }
  return grouped(snapshot).filter(group => group.department === department).flatMap(group => {
    const match = confirmed.get(group.orders[0]?.sheetId);
    if (!match) return [];
    const positions = group.orders.map(order => {
      const position = match.positions.get(sheetRow(order));
      if (position?.sku === order.article && position.quantity === order.quantity &&
          position.rawUid === (order.rawUid || null) && order.assemblyShipmentId === match.supply.shipmentId) {
        return position;
      }
      return null;
    });
    if (positions.some(position => !position) || positions.length !== match.positions.size) {
      throw new CloudError("zzz_supply_conflict", "Состав участка требует проверки в РИТМе.", 409);
    }
    return [{ group, positions, shipmentId: match.supply.shipmentId, market: match.supply.market, createdAt: match.supply.createdAt }];
  });
}

function workspaceFacts(order, department) {
  const facts = shipmentOrderFacts(order);
  // Roll planning sets these values only after checking the remaining plan
  // and every start marker, including the presence of an assigned roll.
  const unstartedRoll = department === "roll" && order.planningPhysicalUnits === false &&
    order.planningPrinted === 0 && order.planningCut === 0;
  const unstartedBox = department === "box" && order.workspaceTaken === 0;
  return {
    ...facts,
    printed: facts.printed ?? (unstartedBox ? 0 : null),
    cut: facts.cut ?? (unstartedBox ? 0 : null),
    rolls: unstartedRoll ? [] : null,
  };
}

function workspaceRows({ group, positions }) {
  return formatRows(group).rows.map((row, index) => {
    const order = group.orders[index];
    const position = positions[index];
    const { printed, cut, rolls } = workspaceFacts(order, group.department);
    const areaPerPiece = order.areaKnown === true && positive(order.plannedArea)
      ? order.plannedArea / position.quantity : null;
    const size = positive(order.widthM) && positive(order.heightM)
      ? [order.widthM, order.heightM].map(meters => Number((meters * 100).toFixed(3))).join(" × ")
      : "";
    const projected = {
      ...row,
      photo: position.photoUrl || "",
      layout: order.workspaceLayout || "unknown",
      material: order.workspaceMaterial || row.material,
      areaPerPiece,
      size,
      store: position.store,
      storeStatus: position.storeStatus,
      rawUid: position.rawUid,
      row: position.row,
      printed,
      cut,
      rolls,
    };
    if (group.department === "roll") return projected;
    return {
      ...projected,
      taken: order.workspaceTaken ?? null,
      fingerprint: createHash("sha256").update(JSON.stringify([
        row.id, row.article, row.machine, row.plan, row.sheetsInProduct, row.multiplicity, areaPerPiece,
      ])).digest("hex"),
    };
  });
}

export async function zzzPrintingSupplyFeed(request, bindings, store) {
  if (!matchesSupplyReadSignature(request, bindings.RITM_ZZZ_SUPPLY_SECRET, store.now())) {
    throw new CloudError("zzz_supply_forbidden", "Служебный доступ ZZZ не подтверждён.", 403);
  }
  const values = new URL(request.url).searchParams;
  const department = values.get("department");
  const id = values.get("supply");
  const revision = values.get("revision");
  const since = values.get("since");
  if ([...values].some(([name]) => !["department", "supply", "revision", "since"].includes(name) || values.getAll(name).length !== 1) ||
      !isPrintingDepartment(department) || (id !== null && !validSupplyId(id)) ||
      (since !== null && !/^\d{13}$/.test(since)) ||
      (revision !== null && (!id || !/^\d{13}$/.test(revision)))) {
    throw new CloudError("zzz_supply_query_invalid", "Укажите участок, поставку и ревизию для чтения.", 400);
  }
  const result = await readConfirmedSupplySource(bindings, store, (feed, snapshot) => {
    if (revision !== null && Number(revision) !== feed.sourceRevision) {
      throw new CloudError("zzz_supply_revision_changed", "РИТМ обновил состав. Запросите список поставок повторно.", 409);
    }
    const groups = confirmedGroups(feed, snapshot, department, since);
    const metadata = { sourceRevision: feed.sourceRevision, at: feed.sourceAt, stale: false };
    if (id) {
      const selected = groups.find(({ group }) => group.id === id);
      if (!selected) throw new CloudError("unknown_printing_supply", "РИТМ пока не подтвердил эту поставку.", 404);
      return { id, ...metadata, detailsAvailable: true, rows: workspaceRows(selected) };
    }
    const supplies = groups.map(({ group: { orders, ...item }, shipmentId, market, createdAt }) => ({
      ...item,
      shipmentId,
      market,
      createdAt,
      count: orders.length,
      status: status(orders),
      progress: summarizeShipment(orders.map(order => {
        const facts = workspaceFacts(order, department);
        return department === "roll" ? {
          ...facts, cutAvailable: rollCutAvailable(facts.rolls, facts.printed, facts.cut),
        } : facts;
      })),
    }));
    return { ...metadata, supplies };
  }, true);
  return json(result);
}
