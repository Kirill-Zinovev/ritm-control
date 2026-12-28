import type { ManagedDetail } from '../shared/catalog-editor';
import { catalogKey } from '../shared/catalog';
import { hasLabelPackaging, sameLabelIdentity, withSharedLabelPackaging, type LabelProduct } from '../shared/product-label-fields';
import { request } from './useWorkspace';

/** Older deployed workers return individual card data. Read its exact active pair. */
export async function resolveLabelCatalogPackaging(product: LabelProduct, signal: AbortSignal): Promise<LabelProduct> {
  if (product.market !== 'WB' || hasLabelPackaging(product.packaging) || !/^[1-9]\d*$/.test(product.store)) return product;
  const base = catalogKey(product.sku);
  const query = new URLSearchParams({ sku: base, market: 'WB', store: product.store });
  const own = await request<ManagedDetail>(`/api/catalog/entry?${query}`, { signal, cache: 'no-store' });
  if (own.retiredIdentity || !sameLabelIdentity(product, own) || !own.importId) return product;
  if (hasLabelPackaging(own.packaging)) return withSharedLabelPackaging(product, [own]);
  const members = await Promise.all([base, `${base}(OZ)`, `${base} (OZ)`].map(async sku => {
    const params = new URLSearchParams({ import: own.importId, id: JSON.stringify(['OZON', product.store, sku]) });
    const response = await fetch(`/api/catalog/entry?${params}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(22000)]), cache:'no-store' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Не удалось сверить упаковку в справочнике. Повторите загрузку.');
    const member = await response.json() as ManagedDetail;
    if (member.importId !== own.importId || member.id !== params.get('id')) throw new Error('Справочник изменился. Повторите загрузку.');
    return member;
  }));
  return withSharedLabelPackaging(product, [own, ...members.filter((member): member is ManagedDetail => member !== null)]);
}
