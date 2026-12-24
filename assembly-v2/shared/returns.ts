import { catalogKey, type CatalogListItem } from "./catalog";
import type { WarehouseCarton, WarehouseReceipt } from "./warehouse";

export const returnEmployees = ["Даша", "Карина"] as const;
export function isReturnEmployee(name: unknown): name is ReturnEmployee {
  return returnEmployees.some((employee) => employee === name);
}
export const maxReturnQty = 999;
export const maxReturnBoxNameLength = 64;
export const maxReturnBatchArticles = 50;
export const maxReturnBatchQueryLength = 4096;

export function returnBoxLabel(number: string | number, name?: string | null) {
  const label = "ВОЗ" + number;
  return name ? label + " · " + name : label;
}

export type ReturnEmployee = (typeof returnEmployees)[number];
export const outcomes = {
  accept: "В коробе",
  incomplete: "Некомплект",
  defect: "Брак",
  review: "На проверке",
} as const;
export type Outcome = keyof typeof outcomes;
export type ReturnCard = Pick<
  CatalogListItem,
  | "id"
  | "importId"
  | "market"
  | "store"
  | "sku"
  | "barcode"
  | "name"
  | "size"
  | "packaging"
  | "sheetsPerUnit"
  | "photoId"
  | "photoUrl"
  | "wbExport"
>;
export type ReturnSearchCard = ReturnCard & { wbCode?: string; primaryBarcode?: string };

// The selected variant can differ from the product barcode. Keep the primary
// value available when choosing an alternate or when no variant is selected.
export function returnBarcodeChoices(card: ReturnSearchCard): string[] {
  return [...new Set([card.primaryBarcode ?? card.barcode,
    ...(card.market === "WB" ? card.wbExport?.barcodes ?? [] : [])].filter(Boolean))];
}
export interface ReturnSearchPage {
  total: number;
  items: ReturnSearchCard[];
  exact?: true;
}
export interface ReturnBatchSearch {
  items: ReturnSearchCard[];
  results: { query: string; total: number; itemIds: string[] }[];
}

export type ReturnBox = Omit<WarehouseCarton, "items"> & {
  employee: ReturnEmployee;
  name?: string;
  items: (WarehouseReceipt & { barcode?: string })[];
};
export interface ReturnLine {
  employee: ReturnEmployee;
  action: Outcome;
  sku: string;
  qty: number;
  carton: number | null;
  cartonLabel?: string;
  missing: string;
}
export type ReturnBoxTarget = Pick<ReturnBox, "id" | "label" | "version" | "closedAt">;
export interface ReturnState {
  closedTargets?: ReturnBoxTarget[];
  boxes: ReturnBox[];
  lines: ReturnLine[];
}
export interface ReturnCommand {
  requestId: string;
  qty?: number;
  employee: ReturnEmployee;
  action: Outcome | "close" | "rename" | "remove-box" | "remove-items" | "add-items";
  carton: number | null;
  version: number;
  card: ReturnCard | null;
  code: string;
  checked: number[];
  labelled: boolean;
  boxName?: string;
  previousBoxName?: string;
  previousClosedAt?: string | null;
  itemIds?: string[];
  removeQty?: number;
}
export interface ReturnBatchCommand {
  action: "accept-batch";
  fromLabels?: boolean;
  previousClosedAt?: string;
  requestId: string;
  employee: ReturnEmployee;
  carton: number | null;
  version: number;
  boxName?: string;
  complete: boolean;
  labelled: boolean;
  items: { card: ReturnCard; qty: number }[];
}

export function returnCard(entry: ReturnCard): ReturnCard {
  const { id, importId, market, store, sku, barcode, name, size, packaging, sheetsPerUnit, photoId, photoUrl, wbExport } =
    entry;
  return { id, importId, market, store, sku, barcode, name, size, packaging, sheetsPerUnit, photoId, photoUrl, ...(wbExport ? { wbExport } : {}) };
}
export function sheetCount(card: ReturnCard | null): number {
  const count = Number(
    String(card?.sheetsPerUnit ?? "")
      .trim()
      .replace(",", "."),
  );
  return Number.isSafeInteger(count) && count > 0 && count <= 500 ? count : 0;
}
export const moscowDay = (now = Date.now()) => new Date(now + 3 * 3600000).toISOString().slice(0, 10);
export function returnBatchQueries(raw: string, allowSingle = false): string[] {
  const tokens = catalogKey(raw).replace(/\s*\(\s*OZ\s*\)/gu, "(OZ)").split(/\s+/u);
  if ((!allowSingle && tokens.length < 2) || tokens.some((token) => {
    if (/^\d{3,30}$/u.test(token)) return false;
    const sku = token.replace(/\(OZ\)$/u, "");
    return token.length > 150 || !/^[\p{L}\d](?:[\p{L}\d._-]*[\p{L}\d])?$/u.test(sku) ||
      !/\p{L}/u.test(sku) || !/\d/u.test(sku);
  })) return [];
  return [...new Set(tokens)];
}
export function returnQuery(value: string) {
  const code = value.trim().toUpperCase();
  // Printed sheets may include a sheet index and the packaging after the article.
  const label = code.match(/^(?:\d+\s*\/\s*\d+\s*[-–—]\s*)?([A-Z]{2}\d{4}\.A\d{4}(?:\(OZ\))?)(?:\s*[-–—]\s*.+)?$/);
  return label?.[1] ?? code;
}
