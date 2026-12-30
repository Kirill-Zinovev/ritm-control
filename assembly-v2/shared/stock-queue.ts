import type { Operation } from "./model";

export interface StockSource {
  id: string;
  batch: string;
  title: string;
  created: string;
  sku: string;
  name: string;
  market: "WB" | "OZON";
  store: string;
  department: "box" | "roll";
  plan: number;
  printed: number | null;
  cut: number | null;
  legacy: boolean;
}
export interface StockEvent {
  id: string;
  operation: Operation;
  qty: number;
  employee: string;
  at: string;
  label?: string;
  canceled: boolean;
}
export interface StockRow extends StockSource {
  catalogImportId: string;
  entryId: string;
  photoId: string | null;
  kind: string;
  packaging?: string;
  history: StockEvent[];
  packing: number;
  machine: number;
  manual: number;
  warning: string;
}
export interface StockPage {
  rows: StockRow[];
  boxes: { id: string; label: string; market: string; store: string }[];
}
export function allowance(row: StockRow, op: Operation) {
  if (row.legacy || row.warning || row.printed !== row.plan) return 0;
  const cut = row.machine + row.manual;
  if (op === "packing")
    return row.department === "box" || cut >= row.plan
      ? Math.max(0, row.plan - row.packing)
      : 0;
  return row.department === "roll" ? Math.max(0, row.plan - cut) : 0;
}
