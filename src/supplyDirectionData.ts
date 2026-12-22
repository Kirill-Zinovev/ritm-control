import type { LiveOrder } from "./livePrinting";
import { supplyMarketplace } from "./liveSupplyMarketplace";
import { assemblyPackingTotal, supplyPrinted } from "./liveSupplyProgress";
import { isUrgentSupplyName, urgentSuppliesFirst } from "./supplyPriority";

export type DirectionJob = {
  id: string;
  name: string;
  orders: LiveOrder[];
  missingPositions: number;
  lock: "open" | "closed" | "partial" | "pending" | "unknown";
};
export type SupplyDirection = {
  id: string;
  city: string;
  marketplace: string | null;
  jobs: DirectionJob[];
};
export type DirectionProgressField =
  | "cutProgress"
  | "printed"
  | "assemblyMachineCut"
  | "assemblyManualCut"
  | "packed";
// Order matches the two rows in shipmentCitiesExtra.png.
export const extraSkylines = [
  "Ярославль", "Тюмень", "Саратов",
  "Нижний Новгород", "Калининград", "Владивосток",
];

// Keep unrecognised jobs separate while hiding import metadata on tiles.
export function directionTileTitle(name: string) {
  return name
    .replace(/(?:^|\s)(?:ozon|озон|wb|вб|wildberries)(?=\s|$)/giu, " ")
    .replace(/\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b/gu, " ")
    .replace(/(?:\d+\s*-?\s*(?:й|ый|ой)?\s*магазин(?:а)?|магазин\s*№?\s*\d+)/giu, " ")
    .replace(/[()🔥]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s–—-]+|[\s–—-]+$/gu, "") || "Без города";
}

const cities: [string, RegExp][] = [
  ...extraSkylines.map((city): [string, RegExp] => [
    city,
    new RegExp("(?:^|[^А-ЯЁA-Z0-9])" + city.toUpperCase().replace(" ", "[ -]+") + "(?=$|[^А-ЯЁA-Z0-9])", "u"),
  ]),
  ...["Уфа","Коледино","Краснодар","Тула","Самара","Рязань","Воронеж","Пермь","Волгоград","Омск","Красноярск","Челябинск"].map((city):[string,RegExp]=>[city,new RegExp("(?:^|[^А-ЯЁA-Z0-9])"+city.toUpperCase()+"(?=$|[^А-ЯЁA-Z0-9])","u")]),
  ["Москва", /(?:^|[^А-ЯЁA-Z0-9])(?:МОСКВА|МОСКВЫ|МСК)(?=$|[^А-ЯЁA-Z0-9])/u],
  [
    "Санкт-Петербург",
    /(?:^|[^А-ЯЁA-Z0-9])(?:СПБ|САНКТ[ -]?ПЕТЕРБУРГ(?:А)?|ПИТЕР)(?=$|[^А-ЯЁA-Z0-9])/u,
  ],
  [
    "Екатеринбург",
    /(?:^|[^А-ЯЁA-Z0-9])(?:ЕКБ|ЕКАТЕРИНБУРГ)(?=$|[^А-ЯЁA-Z0-9])/u,
  ],
  [
    "Новосибирск",
    /(?:^|[^А-ЯЁA-Z0-9])(?:НОВОСИБ|НОВОСИБИРСК)(?=$|[^А-ЯЁA-Z0-9])/u,
  ],
  ["Ростов", /(?:^|[^А-ЯЁA-Z0-9])(?:РОСТОВ|РОСТОВА)(?=$|[^А-ЯЁA-Z0-9])/u],
  ["Казань", /(?:^|[^А-ЯЁA-Z0-9])(?:КАЗАНЬ|КАЗАНИ)(?=$|[^А-ЯЁA-Z0-9])/u],
  ["Кострома", /(?:^|[^А-ЯЁA-Z0-9])(?:КОСТРОМА|КОСТРОМЫ)(?=$|[^А-ЯЁA-Z0-9])/u],
];
export function buildSupplyDirections(jobs: DirectionJob[]): SupplyDirection[] {
  const groups = new Map<string, SupplyDirection>();
  const seenJobs = new Set<string>();
  for (const job of jobs) {
    if (seenJobs.has(job.id)) continue;
    seenJobs.add(job.id);
    const marketplace = supplyMarketplace(job.name);
    const matches = cities.filter(([, pattern]) =>
      pattern.test(job.name.toLocaleUpperCase("ru-RU")),
    );
    const city = matches.length === 1 ? matches[0][0] : job.name;
    // Unknown or conflicting cities remain separate. No physical job is merged.
    const id =
      marketplace && matches.length === 1
        ? `${marketplace}:${city}`
        : `job:${job.id}`;
    if (!groups.has(id)) groups.set(id, { id, city, marketplace, jobs: [] });
    groups.get(id)!.jobs.push(job);
  }
  for (const group of groups.values()) {
    group.jobs = urgentSuppliesFirst(group.jobs, job => isUrgentSupplyName(job.name));
  }
  return urgentSuppliesFirst([...groups.values()], group => isUrgentSupplyName(group.jobs[0].name));
}
export function orderStore(order: LiveOrder): string {
  if (order.shopCatalogStatus !== "matched") return "";
  const match = String(order.shop || "").match(/^(?:магазин\s*)?([1-9]\d*)$/iu);
  return match?.[1] || "";
}
export function directionProgress(
  orders: LiveOrder[],
  field: DirectionProgressField,
) {
  let plan = 0,
    done = 0,
    known = 0;
  if (field === "packed") {
    const packing = assemblyPackingTotal(orders);
    plan = packing.plan;
    done = packing.total ?? 0;
    known = packing.known;
  } else {
    for (const order of orders) {
      if (!Number.isFinite(order.quantity) || order.quantity <= 0) continue;
      plan += order.quantity;
      const value = field === "printed" ? supplyPrinted(order) : order[field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        done += Math.min(value, order.quantity);
        known++;
      }
    }
  }
  const complete = orders.length > 0 && known === orders.length;
  const percentLimit = field === "printed" && done < plan ? 99 : 100;
  return {
    plan,
    done,
    known,
    complete,
    percent: complete && plan > 0
      ? Math.min(percentLimit, Math.round((done / plan) * 100))
      : null,
    lowerPercent: !complete && plan > 0 && done > 0 ? Math.floor((done / plan) * 100) : null,
  };
}
export function directionJobReady(job: DirectionJob) {
  const progress = directionProgress(job.orders, "packed");
  return (
    job.missingPositions === 0 &&
    progress.complete &&
    progress.plan > 0 &&
    progress.done >= progress.plan
  );
}

// Pair only unambiguous opposite departments. Display grouping never changes physical keys.
export function combineDirectionJobs(jobs:DirectionJob[]):DirectionJob[]{
 const buckets=new Map<string,DirectionJob[]>()
 const replacements=new Map<string,DirectionJob|null>()
 for(const job of jobs){
 const ids=[...new Set(job.orders.map(o=>o.assemblyShipmentId))],shops=new Set(job.orders.map(orderStore).filter(Boolean))
 if(!job.orders.length||ids.length!==1||shops.size>1||new Set(job.orders.map(o=>o.sourceId)).size!==1)continue
 const id=ids[0]
 if(!id?.startsWith("RITM-SUPPLY-")&&(!supplyMarketplace(job.name)||!shops.size))continue
 const k=id?.startsWith("RITM-SUPPLY-")?id:JSON.stringify([job.name.trim().toUpperCase(),...shops])
 buckets.set(k,[...(buckets.get(k)||[]),job])
 }
 for(const pair of buckets.values()){
 if(pair.length!==2)continue
 const roll=pair.find(j=>j.orders[0].sourceId==="roll-printing"),box=pair.find(j=>j.orders[0].sourceId==="box-printing")
 if(!roll||!box)continue
 replacements.set(roll.id,{...roll,orders:[...roll.orders,...box.orders],missingPositions:roll.missingPositions+box.missingPositions,lock:roll.lock===box.lock?roll.lock:"partial"})
 replacements.set(box.id,null)
 }
 return jobs.flatMap(j=>replacements.has(j.id)?replacements.get(j.id)||[]:[j])
}

// Require the exact registered document and tab for every local or imported row.
export function canEditShipment(
  job: DirectionJob,
  supply?: {
    id: string;
    parts: { department: string; sheetId: number; documentId?: string }[];
  },
) {
  return !!supply && supply.id.startsWith("RITM-SUPPLY-") &&
    job.orders.length > 0 && !job.missingPositions &&
    job.orders.every(order =>
      order.assemblyShipmentId === supply.id &&
      supply.parts.some(part =>
        part.department + "-printing" === order.sourceId &&
        part.sheetId === order.sheetId &&
        !!part.documentId && part.documentId === order.spreadsheetId,
      ),
    );
}

export function resolveShipment(jobs: DirectionJob[], id: string | null) {
  if (!id) return;
  const matches = jobs.filter(job =>
    job.id === id || job.orders.some(order =>
      order.assemblyShipmentId === id ||
      order.sourceId + ":" + order.sheetId === id ||
      order.sourceId + ":" + order.spreadsheetId + ":" + order.sheetId === id,
    ),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
