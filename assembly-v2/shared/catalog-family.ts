import { catalogKey, type CatalogListItem, type CatalogPage } from "./catalog";
import { productFields, type ManagedDetail, type ManagedProduct } from "./catalog-editor";
import type { Market } from "./model";

export const catalogNewPeriodMs = 7 * 24 * 60 * 60 * 1000;

// Use the primary SKU only. An explicit alias (such as a legacy code) is
// searchable, but cannot establish that two physical products are identical.
export function catalogBaseSku(sku: string, market?: Market): string {
  const key = catalogKey(sku);
  return market === "OZON" ? key.replace(/\s*\(OZ\)$/u, "") || key : key;
}

export const catalogSharedFields = [
  ...productFields.filter(([field]) => field !== "barcode"),
  ["unitsPerBox", "Вместимость короба"],
  ["photoUrl", "Фото товара"],
] as const;

export interface CatalogFamilyConflict {
  field: string;
  values: { id: string; market: Market; store: string; value: unknown }[];
}

type FamilyMember = CatalogListItem & Partial<Pick<ManagedProduct, "workNorms">>;

export function catalogFamilyConflicts(members: FamilyMember[]): CatalogFamilyConflict[] {
  const result: CatalogFamilyConflict[] = [];
  for (const [field] of [...catalogSharedFields, ["workNorms.cut"], ["workNorms.assembly"], ["workNorms.packing"]] as const) {
    const values: CatalogFamilyConflict["values"] = [];
    for (const member of members) {
      const value = field.startsWith("workNorms.")
        ? member.workNorms?.[field.split(".")[1] as keyof NonNullable<ManagedProduct["workNorms"]>]
        : member[field as keyof FamilyMember];
      if (value === undefined || value === null || (typeof value === "string" && !value.trim())) continue;
      values.push({ id: member.id, market: member.market, store: member.store, value });
    }
    if (new Set(values.map(({ value }) => JSON.stringify(typeof value === "string" ? value.trim() : value))).size > 1)
      result.push({ field, values });
  }
  return result;
}

export interface CatalogGroupedListItem extends CatalogListItem {
  family: {
    baseSku: string;
    members: CatalogListItem[];
    conflicts: CatalogFamilyConflict[];
    isNew?: boolean;
    firstSeenAt?: string | null;
  };
}
export type CatalogGroupedPage = Omit<CatalogPage, "items"> & {
  items: CatalogGroupedListItem[];
  memberTotal: number;
  filtersIncluded?: boolean;
  newTotal?: number;
  nextNewExpiry?: string | null;
  newAsOf?: string;
};
export interface CatalogFamilyDetail {
  importId: string;
  baseSku: string;
  members: ManagedDetail[];
  conflicts: CatalogFamilyConflict[];
  isNew?: boolean;
  firstSeenAt?: string | null;
  newAsOf?: string;
  layoutPending?: boolean;
}

export function catalogGroupedItem(baseSku: string, members: CatalogListItem[]): CatalogGroupedListItem {
  const ordered = [...members].sort((a, b) => Number(a.market !== "WB") - Number(b.market !== "WB") ||
    a.store.localeCompare(b.store, "ru", { numeric: true }) || a.sku.localeCompare(b.sku, "ru") || a.id.localeCompare(b.id));
  // Keep the actual member identity for existing entry/open/photo APIs.
  const representative = ordered[0];
  return {
    ...representative,
    family: { baseSku, members: ordered, conflicts: catalogFamilyConflicts(ordered) },
  };
}
