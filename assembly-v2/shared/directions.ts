import type { Supply } from "./model";
import { directionCity } from "./cities";
export { directionCity } from "./cities";

export function collectorDirectionTitle({ title, market, store }: Pick<Supply, "title" | "market" | "store">) {
  const name = title.trim().replace(/^(?:OZON|ОЗОН|WB|ВБ|WILDBERRIES)\s+/iu, "");
  if (!/^[1-9]\d*$/.test(store)) return name;

  const city = directionCity(title, market)?.label ?? name
    .replace(/\b\d{1,2}\.\d{1,2}(?:\.(?:\d{4}|\d{2}))?\b/gu, "")
    .replace(/\(\s*\d+(?:-?(?:й|ый|ой))?\s+магазин\s*\)|(?<!\S)\d+(?:-?(?:й|ый|ой))?\s+магазин(?=\s|$)|магазин\s+\d+\s*$/giu, "")
    .replace(/\(\s*\)/g, "")
    .replace(/^[\s·–—-]+|[\s·–—-]+$/gu, "")
    .replace(/\s{2,}/g, " ");
  return city ? `${city} · Магазин ${store}` : name;
}

export function directionLockState(sources: readonly Supply[]): "open" | "partial" | "locked" {
  const active = sources.filter(source => source.sourceActive !== false);
  const current = active.length ? active : sources;
  if (!current.some(source => source.sourceLocked)) return "open";
  return current.every(source => source.sourceLocked) ? "locked" : "partial";
}

export function workingDirectionSources(direction: Supply): Supply[] {
  return (direction.sources ?? [direction]).filter(source => source.sourceActive !== false && !source.packingComplete);
}

export function groupDirections(supplies: Supply[], selectedId: string | null) {
  const groups = new Map<string, Supply[]>();
  for (const s of supplies) {
    const direction = directionCity(s.title, s.market),
      key =
        direction && /^[1-9]\d*$/.test(s.store)
          ? JSON.stringify([s.market, direction.key, s.store])
          : s.id;
    const members = groups.get(key) || [];
    members.push(s);
    groups.set(key, members);
  }
  return [...groups.values()].map((sources) => {
    const selected = sources.find((s) => s.id === selectedId) || sources[0],
      direction = directionCity(selected.title, selected.market);
    return {
      ...selected,
      title:
        direction && /^[1-9]\d*$/.test(selected.store)
          ? `${selected.market} ${direction.label} · Магазин ${selected.store}`
          : selected.title,
      sourceActive: sources.some((s) => s.sourceActive !== false),
      sourceLocked: directionLockState(sources) === "locked",
      sources,
    };
  });
}
