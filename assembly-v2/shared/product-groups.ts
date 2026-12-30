import { workTypeKey } from "./work-norm";

// The saved kind is the original pay profile. Groups are a view, never a payroll key.
export const productGroups = [
  "Наклейки", "Тубусные наклейки", "Таблички", "Акрил",
  "Выборка", "Картины и стенды", "Закладки",
] as const;
export type ProductGroup = typeof productGroups[number];

const profiles: Record<ProductGroup, string[]> = {
  "Наклейки": ["Наклейки", "Стикербуки"],
  "Тубусные наклейки": ["Тубусные наклейки"],
  "Таблички": ["Таблички", "Таблички с крепежом", "Таблички с присоской", "Табличка с присоской и карманом"],
  "Акрил": ["Брелки", "Фигурки", "Елочные игрушки", "Сложный акрил", "Магниты", "Значки"],
  "Выборка": ["Выборка"],
  "Картины и стенды": ["Картина", "Стенд"],
  "Закладки": ["Закладки"],
};
const key = (v: string) => workTypeKey(v).replaceAll("ё", "е");
const byProfile = new Map(productGroups.flatMap(group =>
  profiles[group].map(profile => [key(profile), group] as const)));

export function productGroup(kind: string, packaging = ""): ProductGroup | undefined {
  const name = key(kind);
  if (name === "плакат") {
    const pack = key(packaging).replace(/\s/g, "");
    if (/^т\.\d/.test(pack) || /^тубус(?:\s|$)/u.test(key(packaging))) return "Тубусные наклейки";
    if (/^п\.\d/.test(pack) || /^пакет(?:\s|$)/u.test(key(packaging))) return "Наклейки";
    return undefined;
  }
  if (/^наклейки [аa][45] (?:1-2|3-4|5-6) лист(?:а|ов)$/.test(name.replace(/[–—]/g, "-"))) return "Наклейки";
  return byProfile.get(name);
}

export function displayKind(card?: { kind: string; packaging?: string } | null) {
  return card?.kind ? productGroup(card.kind, card.packaging) ?? "Уточнить вид" : "";
}
