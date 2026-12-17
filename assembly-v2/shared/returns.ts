import type { CatalogListItem } from "./catalog";
import type { WarehouseCarton } from "./warehouse";

export const returnEmployees = ["Даша", "Карина"] as const;
export function isReturnEmployee(name: unknown): name is ReturnEmployee {
  return returnEmployees.some((employee) => employee === name);
}
export const maxReturnQty = 999;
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
export type ReturnBox = WarehouseCarton & { employee: ReturnEmployee };
export interface ReturnLine {
  employee: ReturnEmployee;
  action: Outcome;
  sku: string;
  qty: number;
  carton: number | null;
  missing: string;
}
export interface ReturnState {
  boxes: ReturnBox[];
  lines: ReturnLine[];
}
export interface ReturnCommand {
  requestId: string;
  qty?: number;
  employee: ReturnEmployee;
  action: Outcome | "close";
  carton: number | null;
  version: number;
  card: ReturnCard | null;
  code: string;
  checked: number[];
  labelled: boolean;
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
export function returnQuery(value: string) {
  const code = value.trim().toUpperCase();
  // Printed sheets may include a sheet index and the packaging after the article.
  const label = code.match(/^(?:\d+\s*\/\s*\d+\s*[-–—]\s*)?([A-Z]{2}\d{4}\.A\d{4}(?:\(OZ\))?)(?:\s*[-–—]\s*.+)?$/);
  return label?.[1] ?? code;
}
