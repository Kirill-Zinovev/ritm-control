import { catalogKey } from "./catalog";
import { isOzonCargoCode } from "./ozon-shipment";
import { isWbCartonCode, validateWbCartonCodes, type WbCartonCode } from "./wb-shipment";

export const WB_EXTERNAL_MAX_LINES = 500;
export const WB_EXTERNAL_MAX_CARTONS = 1000;
export const WB_EXTERNAL_MAX_ALLOCATIONS = 5000;
export const WB_EXTERNAL_MAX_QUANTITY = 1_000_000;
export const OZON_PLACEMENT_ZONES = [
  "Сортируемый товар", "Несортируемый товар", "Продукты", "Опасный товар", "Закрытая зона", "Крупногабаритный товар",
] as const;

export interface WbExternalLine {
  sku: string;
  qty: number;
  expiry?: string;
  zone?: string;
}

export interface WbExternalResolvedLine extends WbExternalLine {
  title: string | null;
  barcode: string | null;
  capacity: number | null;
  issue: string | null;
  sellerSku?: string;
}

export interface WbExternalCarton extends WbCartonCode {
  items: WbExternalLine[];
  codeKind?: "cargoId" | "barcode";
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
  extended?: boolean;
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
  extended?: boolean;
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

function ozonItemFields(item: Record<string, unknown>, sku: string): Pick<WbExternalLine, "expiry" | "zone"> {
  const { expiry, zone } = item;
  const extra: Pick<WbExternalLine, "expiry" | "zone"> = {};
  if (expiry !== undefined && expiry !== "") {
    if (typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(expiry))
      throw Error(`Укажите срок годности ${sku} в формате ГГГГ-ММ-ДД.`);
    const date = new Date(`${expiry}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== expiry)
      throw Error(`Проверьте дату окончания срока годности ${sku}.`);
    extra.expiry = expiry;
  }
  if (zone !== undefined && zone !== "") {
    const match = typeof zone === "string" && OZON_PLACEMENT_ZONES.find((value) => catalogKey(value) === catalogKey(zone));
    if (!match) throw Error(`Проверьте зону размещения Ozon для ${sku}.`);
    extra.zone = match;
  }
  return extra;
}

export function normalizeWbExternalLines(lines: unknown, market: "WB" | "OZON" = "WB"): WbExternalLine[] {
  if (!Array.isArray(lines) || !lines.length) throw Error("Добавьте артикулы и количество.");
  if (lines.length > WB_EXTERNAL_MAX_ALLOCATIONS) throw Error("В списке слишком много строк товаров.");

  const quantities = new Map<string, WbExternalLine>();
  for (const value of lines) {
    const line = fields(value);
    const sku = normalizedSku(line.sku);
    if (!validQuantity(line.qty)) throw Error(`Укажите корректное целое количество для ${sku}.`);
    const prior = quantities.get(sku);
    const total = (prior?.qty ?? 0) + line.qty;
    if (!validQuantity(total)) throw Error(`Слишком большое количество для ${sku}.`);
    const extra = market === "OZON" ? ozonItemFields(line, sku) : {};
    if (prior?.expiry && extra.expiry && prior.expiry !== extra.expiry)
      throw Error(`У ${sku} в списке разные сроки годности. Укажите даты при заполнении состава коробов Ozon.`);
    if (prior?.zone && extra.zone && prior.zone !== extra.zone)
      throw Error(`У ${sku} в списке разные зоны размещения Ozon.`);
    quantities.set(sku, { ...prior, ...extra, sku, qty: total });
  }
  if (quantities.size > WB_EXTERNAL_MAX_LINES)
    throw Error(`В одной подготовке может быть до ${WB_EXTERNAL_MAX_LINES} разных артикулов.`);

  return [...quantities.values()];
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
  const validated = validateCartons(lines, cartons, WB_EXTERNAL_MAX_CARTONS, false);
  validateWbCartonCodes(validated, validated.length);
  if (confirm) confirmCartons(lines, validated, false);
  return validated;
}

export function validateOzonExternalCartons(
  lines: readonly WbExternalResolvedLine[],
  cartons: unknown,
  confirm: boolean,
  extended = false,
): WbExternalCarton[] {
  const validated = validateCartons(lines, cartons, extended ? 200 : 30, true);
  const codes = new Set<string>();
  for (const { code, codeKind, items } of validated) {
    if ((codeKind === "cargoId" ? !isWbCartonCode(code) : !isOzonCargoCode(code)))
      throw Error(`Проверьте ID или штрихкод грузоместа Ozon «${code}».`);
    const key = catalogKey(code);
    if (codes.has(key)) throw Error("В списке повторяются грузоместа Ozon.");
    codes.add(key);
    if (extended && items.length > 230)
      throw Error(`В грузоместе ${code} может быть до 230 разных артикулов.`);
    if (items.reduce((sum, item) => sum + item.qty, 0) > WB_EXTERNAL_MAX_QUANTITY)
      throw Error(`Слишком много изделий в грузоместе ${code}.`);
    if (confirm && !items.length) throw Error(`Укажите состав грузоместа ${code} или удалите пустой короб из поставки.`);
  }
  if (confirm) confirmCartons(lines, validated, true);
  return validated;
}

function validateCartons(
  lines: readonly WbExternalResolvedLine[], cartons: unknown, maxCartons: number, ozon: boolean,
): WbExternalCarton[] {
  if (!Array.isArray(cartons) || cartons.length > maxCartons)
    throw Error(`В одной подготовке может быть до ${maxCartons} коробов.`);
  const articles = new Set(lines.map(({ sku }) => sku));
  let lineCount = 0;
  return cartons.map((value): WbExternalCarton => {
    const { code, printCode, items, codeKind } = fields(value);
    if (typeof code !== "string" || (printCode !== null && typeof printCode !== "string"))
      throw Error(ozon ? "Проверьте ID или штрихкод грузоместа Ozon." : "Проверьте ШК короба и QR для печати в файле WB.");
    if (ozon && (printCode !== null || (codeKind !== undefined && codeKind !== "cargoId" && codeKind !== "barcode")))
      throw Error("Проверьте формат кодов грузомест Ozon.");
    if (!Array.isArray(items)) throw Error(`Проверьте состав короба ${code}.`);
    lineCount += items.length;
    if (lineCount > WB_EXTERNAL_MAX_ALLOCATIONS) throw Error("В составе коробов слишком много строк.");
    const used = new Set<string>();
    return {
      code, printCode,
      ...(ozon ? { codeKind: codeKind === "cargoId" ? "cargoId" as const : "barcode" as const } : {}),
      items: items.map((value) => {
        const item = fields(value);
        const sku = normalizedSku(item.sku);
        if (!articles.has(sku)) throw Error(`Артикула ${sku} нет в этой подготовке.`);
        if (!validQuantity(item.qty)) throw Error(`Проверьте количество ${sku} в коробе ${code}.`);
        if (used.has(sku)) throw Error(`Артикул ${sku} указан в коробе ${code} несколько раз.`);
        used.add(sku);
        return { sku, qty: item.qty, ...(ozon ? ozonItemFields(item, sku) : {}) };
      }),
    };
  });
}

function confirmCartons(lines: readonly WbExternalResolvedLine[], validated: readonly WbExternalCarton[], ozon: boolean) {
  if (lines.some(({ barcode, issue }) => !barcode || issue))
    throw Error("Устраните замечания по баркодам в списке товаров.");
  if (!validated.length) throw Error(ozon ? "Загрузите файл грузомест Ozon." : "Загрузите коды коробов WB.");
  for (const [sku, qty] of wbExternalRemainders(lines, validated)) {
    if (qty > 0) throw Error(`Распределите оставшиеся ${qty} шт. артикула ${sku}.`);
    if (qty < 0) throw Error(`В коробах на ${-qty} шт. больше плана по артикулу ${sku}.`);
  }
}

export function suggestWbExternalCartons(
  lines: readonly WbExternalResolvedLine[],
  cartons: readonly WbExternalCarton[],
): WbExternalCarton[] {
  return suggestCartons(lines, validateWbExternalCartons(lines, cartons, false), false);
}

export function suggestOzonExternalCartons(
  lines: readonly WbExternalResolvedLine[], cartons: readonly WbExternalCarton[], extended = false,
): WbExternalCarton[] {
  return suggestCartons(lines, validateOzonExternalCartons(lines, cartons, false, extended), true);
}

function suggestCartons(
  lines: readonly WbExternalResolvedLine[], validated: WbExternalCarton[], ozon: boolean,
): WbExternalCarton[] {
  const empty = validated.filter(({ items }) => !items.length);
  const remaining = wbExternalRemainders(lines, validated);
  const pending: (WbExternalLine & { capacity: number })[] = [];
  let needed = 0;
  for (const { sku, capacity, barcode, issue, expiry, zone } of lines) {
    const qty = remaining.get(sku) ?? 0;
    if (qty < 0) throw Error(`В коробах на ${-qty} шт. больше плана по артикулу ${sku}.`);
    if (!qty) continue;
    if (issue || !barcode) throw Error(`Проверьте баркод для ${sku}.`);
    if (!validQuantity(capacity))
      throw Error(`В справочнике нет вместимости короба для ${sku}. Укажите фактические количества вручную.`);
    const extra = ozon ? ozonItemFields({ expiry, zone }, sku) : {};
    pending.push({ sku, qty, capacity, ...extra });
    needed += Math.ceil(qty / capacity);
  }
  if (needed > empty.length)
    throw Error(`Для раскладки по одному артикулу нужно пустых коробов: ${needed}. Доступно: ${empty.length}. Добавьте коды или укажите состав вручную.`);

  let index = 0;
  for (const { qty, capacity, ...item } of pending)
    for (let remainder = qty; remainder > 0; remainder -= capacity)
      empty[index++].items.push({ ...item, qty: Math.min(capacity, remainder) });
  return validated;
}
