export type SupplyAreaLine = {
  quantity: number;
  department: "roll" | "box" | null;
  areaPerItem?: number | null;
};
export type AreaSummary = { area: number | null; missing: number };
export type SupplyPlanArea = Record<"total" | "roll" | "box", AreaSummary>;
export function supplyLineGeometry(size: string | null | undefined, sheetsInProduct: number | null | undefined): {
  widthM: number | null;
  heightM: number | null;
  areaPerItem: number | null;
};
export function supplyLineArea(line: SupplyAreaLine): number | null;
export function supplyPlanArea(lines: SupplyAreaLine[]): SupplyPlanArea;
