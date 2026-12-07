import { catalogKey } from "./catalog";
import { validateWbCartonCodes, type WbCartonCode } from "./wb-shipment";

export const WB_EXTERNAL_MAX_LINES = 500;
export const WB_EXTERNAL_MAX_CARTONS = 1000;
export const WB_EXTERNAL_MAX_ALLOCATIONS = 5000;
export const WB_EXTERNAL_MAX_QUANTITY = 1_000_000;

export interface WbExternalLine {
  sku: string;
  qty: number;
}

export interface WbExternalResolvedLine extends WbExternalLine {
  title: string | null;
  barcode: string | null;
  capacity: number | null;
  issue: string | null;
}

export interface WbExternalCarton extends WbCartonCode {
  items: WbExternalLine[];
}

export interface WbExternalShipment {
  id: string;
  store: number;
  destination: string;
  status: "draft" | "mapped";
  revision: number;
  createdAt: string;
  updatedAt: string;
  lines: WbExternalResolvedLine[];
  cartons: WbExternalCarton[];
}

export type WbExternalShipmentSummary = Omit<WbExternalShipment, "lines" | "cartons"> & {
  lineCount: number;
  cartonCount: number;
  unitCount: number;
};

export interface WbExternalCreate {
  id: string;
  store: number;
  destination: string;
  lines: WbExternalLine[];
}

export interface WbExternalSave {
  revision: number;
  cartons: WbExternalCarton[];
  confirm: boolean;
}

function normalizedSku(value: unknown) {
  const sku = typeof value === "string" ? catalogKey(value) : "";
  if (!sku || sku.length > 128 || /[\p{Cc}]/u.test(sku))
    throw Error("Проверьте артикулы в списке товаров.");
  return sku;
}

function validQuantity(qty: unknown): qty is number {
  return typeof qty === "number" && Number.isSafeInteger(qty) && qty > 0 && qty <= WB_EXTERNAL_MAX_QUANTITY;
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function normalizeWbExternalLines(lines: unknown): WbExternalLine[] {
  if (!Array.isArray(lines) || !lines.length) throw Error("Добавьте артикулы и количество.");
  if (lines.length > WB_EXTERNAL_MAX_ALLOCATIONS) throw Error("В списке слишком много строк товаров.");

  const quantities = new Map<string, number>();
  for (const value of lines) {
    const line = fields(value);
    const sku = normalizedSku(line.sku);
    if (!validQuantity(line.qty)) throw Error(`Укажите корректное целое количество для ${sku}.`);
    const total = (quantities.get(sku) ?? 0) + line.qty;
    if (!validQuantity(total)) throw Error(`Слишком большое количество для ${sku}.`);
    quantities.set(sku, total);
  }
  if (quantities.size > WB_EXTERNAL_MAX_LINES)
    throw Error(`В одной подготовке может быть до ${WB_EXTERNAL_MAX_LINES} разных артикулов.`);

  return Array.from(quantities, ([sku, qty]) => ({ sku, qty }));
}

export function wbExternalRemainders(lines: readonly WbExternalLine[], cartons: readonly WbExternalCarton[]) {
  const remainders = new Map(lines.map(({ sku, qty }) => [sku, qty]));
  for (const carton of cartons)
    for (const { sku, qty } of carton.items) {
      const remainder = remainders.get(sku);
      if (remainder !== undefined) remainders.set(sku, remainder - qty);
    }
  return remainders;
}

export function validateWbExternalCartons(
  lines: readonly WbExternalResolvedLine[],
  cartons: unknown,
  confirm: boolean,
): WbExternalCarton[] {
  if (!Array.isArray(cartons) || cartons.length > WB_EXTERNAL_MAX_CARTONS)
    throw Error(`В одной подготовке может быть до ${WB_EXTERNAL_MAX_CARTONS} коробов.`);
  const articles = new Set(lines.map(({ sku }) => sku));
  let lineCount = 0;
  const validated = cartons.map((value): WbExternalCarton => {
    const { code, printCode, items } = fields(value);
    if (typeof code !== "string" || (printCode !== null && typeof printCode !== "string"))
      throw Error("Проверьте ШК короба и QR для печати в файле WB.");
    if (!Array.isArray(items)) throw Error(`Проверьте состав короба ${code}.`);
    lineCount += items.length;
    if (lineCount > WB_EXTERNAL_MAX_ALLOCATIONS) throw Error("В составе коробов слишком много строк.");
    const used = new Set<string>();
    return {
      code, printCode, items: items.map((value) => {
        const item = fields(value);
        const sku = normalizedSku(item.sku);
        if (!articles.has(sku)) throw Error(`Артикула ${sku} нет в этой подготовке.`);
        if (!validQuantity(item.qty)) throw Error(`Проверьте количество ${sku} в коробе ${code}.`);
        if (used.has(sku)) throw Error(`Артикул ${sku} указан в коробе ${code} несколько раз.`);
        used.add(sku);
        return { sku, qty: item.qty };
      }),
    };
  });
  validateWbCartonCodes(validated, validated.length);
  if (!confirm) return validated;

  if (lines.some(({ barcode, issue }) => !barcode || issue))
    throw Error("Устраните замечания по баркодам в списке товаров.");
  if (!validated.length) throw Error("Загрузите коды коробов WB.");
  for (const [sku, qty] of wbExternalRemainders(lines, validated)) {
    if (qty > 0) throw Error(`Распределите оставшиеся ${qty} шт. артикула ${sku}.`);
    if (qty < 0) throw Error(`В коробах на ${-qty} шт. больше плана по артикулу ${sku}.`);
  }
  return validated;
}

export function suggestWbExternalCartons(
  lines: readonly WbExternalResolvedLine[],
  cartons: readonly WbExternalCarton[],
): WbExternalCarton[] {
  const validated = validateWbExternalCartons(lines, cartons, false);
  const empty = validated.filter(({ items }) => !items.length);
  const remaining = wbExternalRemainders(lines, validated);
  const pending: { sku: string; qty: number; capacity: number }[] = [];
  let needed = 0;
  for (const { sku, capacity, barcode, issue } of lines) {
    const qty = remaining.get(sku) ?? 0;
    if (qty < 0) throw Error(`В коробах на ${-qty} шт. больше плана по артикулу ${sku}.`);
    if (!qty) continue;
    if (issue || !barcode) throw Error(`Проверьте баркод для ${sku}.`);
    if (!validQuantity(capacity))
      throw Error(`В справочнике нет вместимости короба для ${sku}. Укажите фактические количества вручную.`);
    pending.push({ sku, qty, capacity });
    needed += Math.ceil(qty / capacity);
  }
  if (needed > empty.length)
    throw Error(`Для раскладки по одному артикулу нужно пустых коробов: ${needed}. Доступно: ${empty.length}. Добавьте коды или укажите состав вручную.`);

  let index = 0;
  for (const { sku, qty, capacity } of pending)
    for (let remainder = qty; remainder > 0; remainder -= capacity)
      empty[index++].items.push({ sku, qty: Math.min(capacity, remainder) });
  return validated;
}
