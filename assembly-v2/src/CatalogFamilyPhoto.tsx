import { useEffect, useState } from 'react';
import { type CatalogListItem } from '../shared/catalog';
import { type CatalogFamilyDetail } from '../shared/catalog-family';
import { isCatalogMedia, type ManagedDetail } from '../shared/catalog-editor';
import { catalogRequest, familyPhotoCandidates, familyPhotoMembers, samePhoto, type WithCatalogThumbnail } from './catalog-client';
import { ProductPhoto } from './ProductPhoto';

export function CatalogFamilyPhoto({ item, family, importId, sku, editedPhoto, className }: {
  item: WithCatalogThumbnail<CatalogListItem> | null;
  family: CatalogFamilyDetail | null;
  importId: string;
  sku: string;
  editedPhoto?: string | null;
  className?: string;
}) {
  const cards = familyPhotoMembers(item, family);
  const seed = item && cards.some(card => samePhoto(card, item)) && isCatalogMedia(item.thumbnailUrl ?? '')
    ? item.thumbnailUrl : undefined;
  const [lookupRequired, setLookupRequired] = useState(false);
  const [resolved, setResolved] = useState<WithCatalogThumbnail<ManagedDetail>[]>([]);
  const shouldLookup = !seed || lookupRequired;
  useEffect(() => {
    if (!family || editedPhoto !== undefined || !shouldLookup) return;
    const controller = new AbortController();
    const members = familyPhotoMembers(item, family);
    for (const card of members) {
      // The exact entry route includes the locally decorated photo reference on ZZZ.
      // It is used only when a cached list image is missing or fails to open.
      const params = new URLSearchParams({ import: card.importId, id: card.id });
      void catalogRequest<WithCatalogThumbnail<ManagedDetail>>('/api/catalog/entry?' + params, undefined, controller.signal)
        .then(detail => {
          if (!controller.signal.aborted && samePhoto(card, detail) && isCatalogMedia(detail.thumbnailUrl ?? ''))
            setResolved(previous => [...previous.filter(row => row.id !== detail.id), detail]);
        }).catch(() => { /* An unavailable reference leaves the other candidates usable. */ });
    }
    return () => controller.abort();
  }, [family, item, editedPhoto, shouldLookup]);

  if (editedPhoto !== undefined)
    return <ProductPhoto importId={importId} id={null} sku={sku} sourceUrl={editedPhoto} exactSource className={className}/>;

  const thumbnails = [
    ...(seed ? [seed] : []),
    ...cards.flatMap(card => {
      const row = resolved.find(detail => samePhoto(card, detail));
      return row?.thumbnailUrl ? [row.thumbnailUrl] : [];
    }),
  ];
  const candidates = familyPhotoCandidates(cards, thumbnails);
  return <ProductPhoto importId={importId} id={cards[0]?.photoId ?? null} sku={sku}
    candidateUrls={candidates} onPhotoError={() => setLookupRequired(true)} className={className}/>;
}
