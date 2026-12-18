import { useEffect, useState } from 'react';
import { catalogFamilyKey, type CatalogFamilyCard, type CatalogFamilyMatches } from '../shared/catalog-editor';
import { catalogRequest } from './catalog-client';
import { Button, Field, NativeSelect } from './ui';

export function CatalogFamilyPicker({sku, market, store, currentEntryId, disabled, onApply}: {
  sku: string;
  market: CatalogFamilyCard['market'];
  store: string;
  currentEntryId?: string;
  disabled: boolean;
  onApply(card: CatalogFamilyCard): Promise<boolean>;
}) {
  const family = catalogFamilyKey(sku);
  const [search,setSearch] = useState('');
  const [canSearch,setCanSearch] = useState(false);
  const [applied,setApplied] = useState('');
  const [result,setResult] = useState<{key:string; matches:CatalogFamilyMatches}>();
  const [failed,setFailed] = useState('');
  const [retry,setRetry] = useState(0);
  const needle = search.trim();
  const query = new URLSearchParams({family:'1',sku,market,store,q:needle,
    ...(currentEntryId && {production:'1',exclude:currentEntryId})}).toString();

  useEffect(() => {
    if (!family) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void catalogRequest<CatalogFamilyMatches>(`/api/catalog/fill?${query}`,undefined,controller.signal)
        .then(matches => {
          if (controller.signal.aborted) return;
          if (!needle) setCanSearch(matches.hasMore);
          setResult({key:query,matches});
        })
        .catch(() => { if (!controller.signal.aborted) setFailed(query); });
    },250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  },[query,family,needle,retry]);

  const matches = result?.key === query ? result.matches : undefined;
  if (!family) return currentEntryId ? <p>У артикула нет семейства для поиска похожих товаров.</p> : null;
  if (!currentEntryId && !result?.matches.cards.length && !canSearch && !applied) return null;
  return <section className="catalog-fill-hint" aria-label="Шаблоны по семейству артикула">
    <strong>{currentEntryId ? `Семейство ${family}` : `Заполнить по похожему товару · ${family}`}</strong>
    {(canSearch || currentEntryId) && <Field label="Поиск в семействе" type="search" value={search}
      placeholder="Артикул или название" disabled={disabled} onChange={event=>setSearch(event.target.value)}
      onKeyDown={event=>{ if(event.key==='Enter')event.preventDefault(); }}/>}
    <NativeSelect label="Товар-шаблон" value="" disabled={disabled || !matches?.cards.length}
      onChange={event=>{
        const card=matches?.cards.find(row=>row.id===event.target.value);
        if (card) void onApply(card).then(ok=>{ if(ok && !currentEntryId)setApplied(card.sku); });
      }}>
      <option value="">{matches ? (matches.cards.length ? 'Выберите артикул' : currentEntryId ? 'Подходящие товары не найдены' : 'Ничего не найдено')
        : failed===query ? 'Не удалось загрузить товары' : 'Ищем товары…'}</option>
      {matches?.cards.map(card=><option key={card.id} value={card.id}>
        {card.sku} · {card.market}{card.store ? ` / ${card.store}` : ''}{card.name ? ` · ${card.name}` : ''}
      </option>)}
    </NativeSelect>
    {currentEntryId && failed===query && !matches && <Button disabled={disabled} onClick={()=>{
      setFailed('');
      setRetry(value=>value+1);
    }}>Повторить поиск</Button>}
    {applied && <p role="status">Подставлены данные из <b>{applied}</b>. Проверьте название и параметры.</p>}
  </section>;
}
