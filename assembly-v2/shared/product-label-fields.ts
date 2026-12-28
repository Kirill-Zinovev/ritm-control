import { catalogKey, spreadsheetError } from './catalog';
import type { ManagedProduct } from './catalog-editor';
import { catalogBaseSku } from './catalog-family';

export type LabelProduct = Pick<ManagedProduct, 'market' | 'sku' | 'name' | 'barcode' | 'store' | 'packaging'>;

type PackagingMember = LabelProduct & { retiredIdentity?: true };

export const hasLabelPackaging = (value: string | null | undefined): value is string =>
  typeof value === 'string' && !!value.trim() && !spreadsheetError(value);

export function sameLabelIdentity(first: LabelProduct, second: LabelProduct): boolean {
  return first.market === second.market && first.store === second.store &&
    catalogBaseSku(first.sku, first.market) === catalogBaseSku(second.sku, second.market) &&
    !!first.barcode && first.barcode === second.barcode;
}

/** Use shared physical packaging only for an exact, confirmed WB/Ozon pair. */
export function withSharedLabelPackaging<T extends LabelProduct>(product: T, members: readonly PackagingMember[]): T {
  if (product.market !== 'WB' || hasLabelPackaging(product.packaging) || !/^[1-9]\d*$/.test(product.store)) return product;
  const base = catalogKey(product.sku);
  const family = members.filter(member => !member.retiredIdentity && member.store === product.store &&
    catalogBaseSku(member.sku, member.market) === base);
  const own = family.filter(member => member.market === 'WB');
  if (own.length !== 1 || !sameLabelIdentity(product, own[0])) return product;
  if (hasLabelPackaging(own[0].packaging)) return { ...product, packaging: own[0].packaging.trim() };
  const ozon = family.filter(member => member.market === 'OZON');
  if (ozon.length !== 1 || !hasLabelPackaging(ozon[0].packaging)) return product;
  return { ...product, packaging: ozon[0].packaging.trim() };
}

export function missingLabelFields(product: LabelProduct, internalReturn = false): string[] {
  const fields = [
    [product.sku, 'артикул'],
    [product.barcode, 'штрихкод'],
    [product.store, 'номер магазина'],
    product.market === 'WB' && !internalReturn ? [product.packaging, 'упаковка (строка «Размер» на этикетке WB)'] : [product.name, 'название товара'],
  ];
  return fields.filter(([value]) => !value.trim() || spreadsheetError(value)).map(([, field]) => field);
}

export function labelInputKey(product: LabelProduct): string {
  const shared = [product.market, product.sku, product.barcode, product.store];
  return JSON.stringify([...shared, product.market === 'WB' ? product.packaging : product.name].map(v => v.trim()));
}
