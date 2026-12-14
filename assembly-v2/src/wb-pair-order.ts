import type { OzonGroup } from "../shared/ozon-shipment";
import { wbCartonPairs, wbCodeKey, wbCodesForBoxes, type WbCartonCode } from "../shared/wb-shipment";

const numeric = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

function cartonOrder(group: OzonGroup) {
  return group.boxes.map((box, index) => ({ box, index }))
    .sort((a, b) => numeric.compare(a.box.label, b.box.label));
}

export function previewWbCodes(group: OzonGroup, entries: WbCartonCode[], replaceCodes: boolean) {
  const saved = replaceCodes ? null : group.labels;
  const checked = wbCodesForBoxes(entries, saved, group.boxes.length);
  if (saved) return checked;
  const sorted = [...checked].sort((a, b) => numeric.compare(a.code, b.code));
  // The API and partial departures address codes by the frozen carton index.
  const aligned: WbCartonCode[] = [];
  cartonOrder(group).forEach(({ index }, rank) => { aligned[index] = sorted[rank]; });
  return aligned;
}

export function orderedWbPairs(group: OzonGroup, preview?: WbCartonCode[], sourcePages?: ReadonlyMap<string, number>) {
  const pairs = wbCartonPairs(group, preview).map((pair, index) => ({ ...pair, index }));
  if (sourcePages) {
    return pairs.map((pair) => {
      const page = sourcePages.get(wbCodeKey(pair.code ?? ""));
      if (!page) throw Error("Пары изменились. Загрузите PDF из WB заново.");
      return { ...pair, page };
    }).sort((a, b) => a.page - b.page);
  }
  const sorted = cartonOrder(group).map(({ index }) => pairs[index]);
  // Keep the original print sequence for old, manually paired shipments.
  if (sorted.some(({ code }, i) => i > 0 && numeric.compare(sorted[i - 1].code ?? "", code ?? "") > 0))
    return pairs;
  return sorted.map((pair, i) => ({ ...pair, page: i + 1 }));
}
