import { catalogKey, type CatalogDetail, type CatalogEntry } from './catalog';
import type { Market, Operation } from './model';
import { ozonArticle } from './ozon-shipment';

export type ManagedProduct = CatalogEntry & {
  editRevision?: number;
  updatedAt?: string;
  workNorms?: Partial<Record<Operation, number | null>>;
  labelSha?: string | null;
  /** Keep original label media, but never print it for changed label inputs. */
  labelNeedsRefresh?: true;
  retiredIdentity?: true;
  sheetCountSourceError?: true;
};
export type ManagedDetail = CatalogDetail & ManagedProduct;
export const arkadyWbIntakePath = "/api/ritm/arkady/catalog/wb-intake";
export const emptyCatalogProduct = (): ManagedProduct => ({
  id: '', market: 'OZON', store: '1', sku: '', aliases: [], name: '', barcode: '', kind: '', category: '',
  machine: '', packaging: '', size: '', sheetsPerUnit: '', printFolder: '', printExtension: '',
  catalogDepartment: '', boxType: '', unitsPerBox: null, rollMultiplicity: '', xeroxMultiplicity: '',
  capacitySource: 'review', photoId: null, issues: [], rows: [],
});
export type CatalogHandoffLookup =
  | { status: 'found'; entry: ManagedDetail }
  | { status: 'missing'; importId: string };
export const catalogHandoffBarcode = (value: unknown, market: Market): value is string =>
  typeof value === 'string' &&
  (/^[0-9]{6,32}$/.test(value) || (market === 'OZON' && /^OZN[0-9]{9,10}$/.test(value)));
export const catalogHandoffStore = (value: unknown): value is '1' | '2' =>
  value === '1' || value === '2';
export type CatalogFamilyCard = Pick<ManagedDetail, 'id' | 'sku' | 'market' | 'store' | 'name'>;
export interface CatalogFamilyMatches {
  cards: CatalogFamilyCard[];
  hasMore: boolean;
}
export function catalogFamilyKey(sku: string) {
  const family = catalogKey(sku).split('.')[0];
  return /^[\p{L}\p{N}_-]{2,60}$/u.test(family) ? family : '';
}
export function catalogArticleForMarket(sku: string, market: Market) {
  const base = catalogKey(sku).replace(/(?:\s*\((?:OZ|WB)\))+$/u, '').trimEnd();
  return base && market === 'OZON' ? ozonArticle(base) : base;
}
export function catalogMachineSection(machine: string) {
  const value = catalogKey(machine).replace(/[-‑–\s]+/g, ' ');
  if (['2 GO','УФ','УФ БЕЛ.','УФ. БЕЛ','УФ БЕЛЫЙ','УФ ДВУСТОРОННИЙ'].includes(value)) return 'Рулонная печать';
  return ['УФ ПЛАНШЕТ','DTF','XEROX'].includes(value) ? 'Бокс' : '';
}
export interface CatalogPrintSection {
  extension: string;
  section: ReturnType<typeof catalogMachineSection>;
}

// An extension can occur on several machines, including machines in different areas.
export function catalogPrintSections(rows: { machine: string; printExtension: string }[]): CatalogPrintSection[] {
  const sections = new Map<string, CatalogPrintSection['section']>();
  for (const row of rows) {
    const extension = catalogKey(row.printExtension);
    if (!/^[\p{L}\p{N}._-]{1,32}$/u.test(extension)) continue;
    const section = catalogMachineSection(row.machine);
    if (!section) continue;
    const previous = sections.get(extension);
    sections.set(extension, previous === undefined || previous === section ? section : '');
  }
  // The main RITM production router reserves X for Xerox.
  sections.set('X', 'Бокс');
  return Array.from(sections, ([extension, section]): CatalogPrintSection => ({ extension, section }))
    .sort((a, b) => a.extension.localeCompare(b.extension, 'ru', { numeric: true }));
}

export function catalogSectionSuggestion(extension: string, machine: string, rules: CatalogPrintSection[]) {
  const code = catalogKey(extension);
  if (!code) return { section: '', hint: '' };
  const byMachine = catalogMachineSection(machine);
  if (code === 'X' && machine.trim() && catalogKey(machine) !== 'XEROX') {
    return { section: '', hint: 'Расширение X подходит только для Xerox.' };
  }
  if (machine.trim() && !byMachine) return { section: '', hint: 'Проверьте название станка.' };
  const byExtension = rules.find(rule => rule.extension === code)?.section;
  if (byMachine && byExtension && byMachine !== byExtension) {
    return { section: '', hint: 'Участки по расширению и станку различаются. Проверьте выбор.' };
  }
  if (byMachine) return { section: byMachine, hint: 'По станку ' + machine.trim() };
  if (byExtension) return { section: byExtension, hint: 'По расширению ' + code };
  return { section: '', hint: 'Выберите станок, чтобы определить участок.' };
}

export const productFields = [
  ['name', 'Название товара'], ['barcode', 'Штрихкод'], ['kind', 'Вид для расчёта выработки'],
  ['category', 'Категория'], ['machine', 'Станок'],
  ['printExtension', 'Расширение печати'], ['catalogDepartment', 'Участок печати'],
  ['packaging', 'Упаковка'], ['size', 'Размер'], ['sheetsPerUnit', 'Листов на изделие'],
  ['printFolder', 'Папка печати'], ['boxType', 'Тип короба'],
  ['rollMultiplicity', 'Кратность рулонной печати'], ['xeroxMultiplicity', 'Кратность Xerox'],
] as const;
export const mediaPath = (sha: string) => `/api/catalog/media?sha256=${sha}`;
export const isCatalogMedia = (value: string) => /^\/api\/catalog\/media\?sha256=[a-f0-9]{64}$/.test(value);
