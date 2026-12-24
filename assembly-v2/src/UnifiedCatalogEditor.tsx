import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, Copy, ImagePlus, Link2, Package, Printer, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { catalogKey, photoAllowed, spreadsheetError, type CatalogListItem } from '../shared/catalog';
import { catalogHandoffBarcode, catalogHandoffStore, catalogSectionSuggestion, emptyCatalogProduct, isCatalogMedia, productFields, type CatalogPrintSection, type ManagedDetail, type ManagedProduct } from '../shared/catalog-editor';
import { catalogBaseSku, type CatalogFamilyDetail } from '../shared/catalog-family';
import { type Market, type Operation, dateTime, operationLabels } from '../shared/model';
import { labelInputKey, missingLabelFields } from '../shared/product-label-fields';
import { type PrintableLabel } from '../shared/labels';
import { effectiveWorkNorms, type ShiftNorm } from '../shared/work-norm';
import { Button, Dialog, Field, NativeSelect } from './ui';
import { ProductPhoto } from './ProductPhoto';
import { CatalogChoiceField } from './CatalogChoiceField';
import { CatalogDelivery } from './CatalogDelivery';
import { CatalogFamilyPicker } from './CatalogFamilyPicker';
import { CatalogLabelPreview, type LabelLookup } from './CatalogLabelPreview';
import { Barcode } from './CatalogProductPreview';
import { CatalogRouteReview, automaticRoute, blockedReasons, type CatalogRouteConfirmation, type CatalogRoutePreview } from './CatalogRouteReview';
import { LabelDialog } from './LabelDialog';
import { canGenerateLabel } from './label-print';
import { catalogRequest, fetchOfficeCatalogPhoto, type WithCatalogThumbnail } from './catalog-client';
import { requestCatalogOptions } from './catalog-page-cache';
import { useAccess } from './Access';
import { type CatalogPrintingSave } from './CatalogEditor';
import { useDirty, useDraftNavigation } from './DraftGuard';
import { type Workspace } from './useWorkspace';
import './unified-catalog-editor.css';

const tabs = ['Товар', 'Производство', 'Маркетплейсы', 'Фото и этикетка', 'История'] as const;
type Tab = typeof tabs[number];
const markets = ['WB', 'OZON'] as const;
const operations = ['cut', 'assembly', 'packing'] as const;
type CommonString = Exclude<typeof productFields[number][0], 'barcode'>;
const commonStrings = productFields.filter((entry): entry is Exclude<typeof productFields[number], readonly ['barcode', string]> => entry[0] !== 'barcode');
type CommonPatch = Partial<ManagedProduct>;
type CardInput = { barcode?: string; aliases?: string; wbCode?: string; wbBarcodes?: string; label?: { file: Blob; generatedFor?: string } };
type Card = { key: string; member?: ManagedDetail; product: ManagedProduct };
type Options = { norms: ShiftNorm[]; machines: string[]; packaging: string[]; boxTypes: string[]; printSections?: CatalogPrintSection[]; routeReapply?: boolean };
type Edit = { id?: string; revision: number; product: ManagedProduct; create?: boolean; routeConfirmation?: CatalogRouteConfirmation };
type ReadyPreview = Extract<CatalogRoutePreview, { status: 'ready' }>;
type ReviewItem = { editIndex: number; member: ManagedDetail; preview: ReadyPreview };
type SaveReview = { common: CommonPatch; edits: Edit[]; queue: ReviewItem[]; blocked: string[] };
type HistoryItem = { before: ManagedProduct | null; after: ManagedProduct; createdAt: string; member: ManagedDetail };

export type UnifiedCatalogEditorProps = {
  item: WithCatalogThumbnail<ManagedDetail | CatalogListItem> | null;
  importId: string;
  workspace: Workspace;
  onClose(): void;
  onSaved(nextDraft?: ManagedProduct, workNotice?: { text: string; pending: boolean }, printingNotice?: string, printingSave?: CatalogPrintingSave): void;
  onOpenIndividual?(entry: ManagedDetail): void;
};

const own = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key);
const meaningful = (value: unknown) => typeof value === 'string' ? !!value.trim() && !spreadsheetError(value) : value != null;
const shopLabel = (member: Pick<ManagedProduct, 'market' | 'store'>) => member.market + ' · ' + (member.store ? 'магазин ' + member.store : 'магазин не указан');

function uniqueValues<T>(members: ManagedDetail[], read: (member: ManagedDetail) => T): { value: T; sources: ManagedDetail[] }[] {
  const found = new Map<string, { value: T; sources: ManagedDetail[] }>();
  for (const member of members) {
    const value = read(member);
    if (!meaningful(value)) continue;
    const key = JSON.stringify(typeof value === 'string' ? value.trim() : value);
    const existing = found.get(key);
    if (existing) existing.sources.push(member);
    else found.set(key, { value, sources: [member] });
  }
  return [...found.values()];
}

function rawMember(member: ManagedDetail): ManagedProduct {
  const { importId: _importId, photo: _photo, storedLayoutMultiplicities, ...product } = member;
  return { ...product, ...storedLayoutMultiplicities };
}

function applyCommon(product: ManagedProduct, common: CommonPatch): ManagedProduct {
  const { workNorms, ...fields } = common;
  return { ...product, ...fields, ...(workNorms && { workNorms: { ...product.workNorms, ...workNorms } }) };
}

function encodeMember(member: ManagedDetail): string {
  return 'saved:' + member.id;
}

const draftKey = (base: string, market: Market, shop: string) => 'draft:' + JSON.stringify([base, market, shop]);
const variantSku = (base: string, market: Market) => base && market === 'OZON' ? base + '(OZ)' : base;
const editedAliases = (sku: string, value: string) => [...new Set([sku, ...value.split(/[,;\n]/).map(catalogKey).filter(Boolean)])];

async function uploadMedia(file: Blob) {
  if (file.size > 8 * 1024 * 1024) throw Error('Максимальный размер файла — 8 МБ.');
  const response = await fetch('/api/catalog/media', { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' } });
  const data = await response.json() as { sha256: string; url: string; error?: string };
  if (!response.ok) throw Error(data.error || 'Файл не загрузился.');
  return data;
}

function FieldConflict<T>({ values, label, onChoose, disabled }: { values: { value: T; sources: ManagedDetail[] }[]; label: string; onChoose(value: T): void; disabled: boolean }) {
  if (values.length < 2) return null;
  return <div className="unified-conflict" role="group" aria-label={'Расхождение: ' + label}>
    <span><AlertCircle size={13}/> Разные значения</span>
    {values.map(({ value, sources }) => <button key={JSON.stringify(value)} type="button" className="unified-conflict-choice" disabled={disabled} onClick={() => onChoose(value)}>
      <strong>{String(value)}</strong><small>{sources.map(shopLabel).join(', ')}</small>
    </button>)}
  </div>;
}

function MemberLabel({ card, input, pending, importId, showShop, onInput, onPrint, onFill, onError, onWorking }: {
  card: Card; input: CardInput; pending: boolean; importId: string; showShop: boolean; onInput(patch: CardInput): void;
  onPrint(): void; onFill(): void; onError(message: string): void; onWorking(value: boolean): void;
}) {
  const [lookup, setLookup] = useState<LabelLookup>({ state: card.member ? 'loading' : 'new' });
  const [retry, setRetry] = useState(0);
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [reading, setReading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const entryId = card.member?.id;
  useEffect(() => {
    if (!entryId) { setLookup({ state: 'new' }); return; }
    const controller = new AbortController();
    setLookup({ state: 'loading' });
    const params = new URLSearchParams({ entry: entryId, catalogImport: importId });
    void catalogRequest<{ items: PrintableLabel[] }>('/api/labels?' + params, undefined, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setLookup(items[0] ? { state: 'ready', label: items[0] } : { state: 'error' });
    }).catch(() => { if (!controller.signal.aborted) setLookup({ state: 'error' }); });
    return () => controller.abort();
  }, [entryId, importId, retry]);
  useEffect(() => {
    if (!input.label) { setDraftUrl(null); return; }
    const url = URL.createObjectURL(input.label.file);
    setDraftUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [input.label]);
  const draftOutdated = !!input.label?.generatedFor && input.label.generatedFor !== labelInputKey(card.product);
  const savedFieldsChanged = !!card.member && labelInputKey(card.product) !== labelInputKey(card.member);
  const busy = pending || generating || reading;
  async function generate() {
    setGenerating(true); onWorking(true); onError('');
    try {
      const { generateProductLabel } = await import('./generate-product-label');
      const label = await generateProductLabel(card.product);
      onInput({ label: { file: label, generatedFor: labelInputKey(card.product) } });
    } catch (error) { onError((error as Error).message); }
    finally { setGenerating(false); onWorking(false); }
  }
  async function upload(file?: File) {
    if (!file) return;
    setReading(true); onWorking(true); onError('');
    try {
      if (file.size > 8 * 1024 * 1024) throw Error('Максимальный размер этикетки — 8 МБ.');
      const bitmap = await createImageBitmap(file); bitmap.close();
      onInput({ label: { file } });
    } catch (error) { onError((error as Error).message || 'Не удалось прочитать этикетку.'); }
    finally { setReading(false); onWorking(false); }
  }
  return <section className={'unified-market-card unified-market-' + card.product.market.toLowerCase()}>
    <MarketHeader card={card} showShop={showShop}/>
    <Field label="Артикул" readOnly value={card.product.sku}/>
    <input type="file" hidden ref={fileInput} accept="image/png,image/jpeg,image/webp" aria-label={'Загрузить этикетку ' + card.product.market} disabled={busy}
      onChange={event => { void upload(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }}/>
    <CatalogLabelPreview compact={false} lookup={lookup} draftUrl={draftUrl} draftOutdated={draftOutdated} busy={busy} generating={generating}
      market={card.product.market} missingFields={missingLabelFields(card.product)}
      barcodeField={<Field label={'Штрихкод ' + card.product.market} value={card.product.barcode} autoComplete="off" disabled={busy} onChange={event => onInput({ barcode: event.target.value })}/>}
      onGenerate={() => void generate()} onUpload={() => fileInput.current?.click()} onPrint={() => { if (savedFieldsChanged) onError('Сначала сохраните данные новой этикетки.'); else onPrint(); }}
      onFill={onFill} onRetry={() => setRetry(n => n + 1)}/>
    {card.member && savedFieldsChanged && <p className="muted help">Данные этикетки изменены. Сгенерируйте новую этикетку или загрузите готовый файл.</p>}
  </section>;
}

function LeftLabelBand({ card, input, importId, onOpen, disabled, showShop }: { card: Card; input: CardInput; importId: string; onOpen(): void; disabled: boolean; showShop: boolean }) {
  const [lookup, setLookup] = useState<LabelLookup>({ state: card.member ? 'loading' : 'new' });
  const id = card.member?.id;
  useEffect(() => {
    if (!id) { setLookup({ state: 'new' }); return; }
    const controller = new AbortController();
    setLookup({ state: 'loading' });
    const params = new URLSearchParams({ entry: id, catalogImport: importId });
    void catalogRequest<{ items: PrintableLabel[] }>('/api/labels?' + params, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setLookup(result.items[0] ? { state: 'ready', label: result.items[0] } : { state: 'error' });
    }).catch(() => { if (!controller.signal.aborted) setLookup({ state: 'error' }); });
    return () => controller.abort();
  }, [id, importId]);
  const found = lookup.state === 'ready' && lookup.label.status === 'found' && !!lookup.label.imageUrl;
  const changed = !!card.member && labelInputKey(card.product) !== labelInputKey(card.member);
  const ready = found && !input.label && !changed;
  const canGenerate = lookup.state === 'ready' && canGenerateLabel(lookup.label) && !missingLabelFields(card.product).length;
  const message = input.label ? 'Черновик этикетки' : changed ? 'Обновите этикетку' : lookup.state === 'loading' ? 'Проверяем…' : lookup.state === 'error' ? 'Проверить этикетку' : found ? 'Этикетка есть' : canGenerate ? 'Создать по ШК' : lookup.state === 'ready' ? 'Открыть этикетку' : card.member ? 'Без этикетки' : 'Черновик карточки';
  return <button type="button" className="unified-label-band" disabled={disabled} onClick={onOpen} aria-label={'Этикетка ' + shopLabel(card.product)}>
    <span className="unified-band-market"><span className={'unified-market-badge is-' + card.product.market.toLowerCase()}>{card.product.market}</span>{showShop && <small>{card.product.store ? 'Магазин ' + card.product.store : 'Магазин не указан'}</small>}</span><Barcode value={card.product.barcode}/>
    <span className={ready ? 'label-found' : ''}>{ready && <Check size={16}/>}{message}</span>
  </button>;
}

function MarketHeader({ card, showShop }: { card: Card; showShop: boolean }) {
  return <div className="unified-market-heading"><span className={'unified-market-badge is-' + card.product.market.toLowerCase()}>{card.product.market}</span>
    {showShop && <strong>{card.product.store ? 'Магазин ' + card.product.store : 'Магазин не указан'}</strong>}
    {!card.member && <span className="unified-draft-badge">Черновик</span>}</div>;
}

function historyChanges(history: HistoryItem) {
  const keys = [...productFields, ['unitsPerBox', 'Вместимость короба'], ['aliases', 'Связанные артикулы'], ['wbExport', 'Код и дополнительные штрихкоды WB'], ['photoUrl', 'Фото'], ['labelSha', 'Этикетка'], ['workNorms', 'Нормы за смену']] as [keyof ManagedProduct, string][];
  return keys.flatMap(([field, label]) => {
    const old = history.before?.[field] ?? null, next = history.after[field] ?? null;
    if (history.before && JSON.stringify(old) === JSON.stringify(next)) return [];
    if (!history.before && !meaningful(next)) return [];
    return [{ field, label, old, next }];
  });
}

function displayHistoryValue(field: keyof ManagedProduct, value: unknown) {
  if (value == null || value === '') return '—';
  if (['photoUrl', 'labelSha'].includes(field)) return 'Файл сохранён';
  if (field === 'wbExport') {
    const identifiers = value as NonNullable<ManagedProduct['wbExport']>;
    return `Код WB: ${identifiers.id || '—'} · Штрихкоды: ${identifiers.barcodes.join(', ') || '—'}`;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function UnifiedCatalogEditor({ item, importId, workspace: w, onClose, onSaved, onOpenIndividual }: UnifiedCatalogEditorProps) {
  const access = useAccess();
  const [article, setArticle] = useState(item ? catalogBaseSku(item.sku, item.market) : '');
  const baseSku = item ? catalogBaseSku(item.sku, item.market) : catalogBaseSku(article, 'OZON');
  const [family, setFamily] = useState<CatalogFamilyDetail | null>(null);
  const [loading, setLoading] = useState(!!item);
  const [lookupError, setLookupError] = useState('');
  const [retry, setRetry] = useState(0);
  const [options, setOptions] = useState<Options>({ norms: [], machines: [], packaging: [], boxTypes: [] });
  const [optionsError, setOptionsError] = useState('');
  const [common, setCommon] = useState<CommonPatch>({});
  const [inputs, setInputs] = useState<Record<string, CardInput>>({});
  const [selectedShop, setSelectedShop] = useState(catalogHandoffStore(item?.store) ? item.store : '1');
  const [pendingShop, setPendingShop] = useState<'1' | '2'>();
  const [tab, setTab] = useState<Tab>(item?.store ? 'Производство' : 'Товар');
  const [error, setError] = useState('');
  const [busyLocal, setBusyLocal] = useState(false);
  const [photoLink, setPhotoLink] = useState('');
  const [reference, setReference] = useState<ManagedDetail>();
  const [history, setHistory] = useState<HistoryItem[] | null>(null);
  const [historyFilter, setHistoryFilter] = useState('all');
  const [historyRetry, setHistoryRetry] = useState(0);
  const [printing, setPrinting] = useState<ManagedDetail>();
  const [review, setReview] = useState<SaveReview>();
  const [retryPlan, setRetryPlan] = useState<SaveReview>();
  const [reapply, setReapply] = useState<{ member: ManagedDetail; preview: ReadyPreview }>();
  const [routeNotice, setRouteNotice] = useState('');
  const [departmentEdited, setDepartmentEdited] = useState(false);
  const [copied, setCopied] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const safely = useDraftNavigation();
  const readyFamily = family && family.baseSku === baseSku ? family : null;
  const members = readyFamily?.members ?? [];
  const existingStores = [...new Set(members.map(member => member.store))];
  const knownFamilyStore = existingStores.length === 1 && catalogHandoffStore(existingStores[0]) ? existingStores[0] : undefined;
  const shopConflict = existingStores.length > 0 && !knownFamilyStore;
  const shop = knownFamilyStore ?? selectedShop;
  const busy = w.busy || busyLocal;
  const workspaceReady = !!w.state;
  const dirty = Object.keys(common).length > 0 || Object.keys(inputs).length > 0 || !!photoLink.trim() || (!item && !!baseSku && !members.length);
  useDirty(dirty);

  useEffect(() => {
    const controller = new AbortController();
    if (!baseSku) { setFamily(null); setLoading(false); return; }
    setLoading(true); setLookupError('');
    const params = new URLSearchParams({ import: importId, ...(item ? { id: item.id } : { base: baseSku }) });
    const timer = setTimeout(() => {
      void catalogRequest<CatalogFamilyDetail>('/api/catalog/family?' + params, undefined, controller.signal).then(data => {
        if (controller.signal.aborted) return;
        setFamily(data);
      }).catch(failure => { if (!controller.signal.aborted) setLookupError((failure as Error).message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, item ? 0 : 280);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [baseSku, importId, item?.id, retry]);

  useEffect(() => {
    const controller = new AbortController();
    function load(retry = true) {
      void requestCatalogOptions<Options>({ signal: controller.signal, scope: access }).then(data => {
        if (!controller.signal.aborted) setOptions(data);
      }).catch(failure => {
        if (controller.signal.aborted) return;
        if (retry && (failure as Error).name === 'AbortError') load(false);
        else setOptionsError((failure as Error).message);
      });
    }
    load();
    return () => controller.abort();
  }, [access]);
  useEffect(() => { bodyRef.current?.scrollTo({ top: 0 }); }, [tab]);
  useEffect(() => { setRetryPlan(undefined); }, [baseSku, common, inputs, photoLink, selectedShop]);
  useEffect(() => {
    if (tab !== 'История' || !readyFamily) return;
    const controller = new AbortController();
    setHistory(null);
    void Promise.all(readyFamily.members.map(async member => {
      const result = await catalogRequest<{ items: Omit<HistoryItem, 'member'>[] }>('/api/catalog/history?id=' + encodeURIComponent(member.id), undefined, controller.signal);
      return result.items.map(history => ({ ...history, member }));
    })).then(all => { if (!controller.signal.aborted) setHistory(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))); })
      .catch(failure => { if (!controller.signal.aborted) { setError((failure as Error).message); setHistory([]); } });
    return () => controller.abort();
  }, [tab, readyFamily, historyRetry]);

  function values<K extends CommonString>(key: K) { return uniqueValues(members, member => member[key] ?? ''); }
  function textValue<K extends CommonString>(key: K): string {
    if (own(common, key)) return String(common[key] ?? '');
    const list = values(key);
    return list.length === 1 ? String(list[0].value) : '';
  }
  const capacityValues = uniqueValues(members, member => member.unitsPerBox);
  const capacityValue = own(common, 'unitsPerBox') ? common.unitsPerBox ?? null : capacityValues.length === 1 ? capacityValues[0].value : null;
  const normValues = (operation: Operation) => uniqueValues(members, member => member.workNorms?.[operation] ?? null);
  const normValue = (operation: Operation) => {
    if (own(common.workNorms ?? {}, operation)) return common.workNorms?.[operation] ?? null;
    const list = normValues(operation);
    return list.length === 1 ? list[0].value : null;
  };
  const commonPhoto = own(common, 'photoUrl') ? common.photoUrl ?? null : undefined;
  const photoMember = item && members.find(member => member.id === item.id && (member.photoId || member.photoUrl)) || members.find(member => member.photoId || member.photoUrl) || item;
  const photo = (className?: string) => <ProductPhoto className={className} importId={importId} id={photoMember?.photoId ?? null} sku={baseSku || 'товара'}
    sourceUrl={commonPhoto !== undefined ? commonPhoto : photoMember?.photoUrl} exactSource={commonPhoto !== undefined}/>;

  function setText(key: CommonString, value: string) {
    setCommon(patch => {
      const next = { ...patch, [key]: value };
      if ((key === 'machine' || key === 'printExtension') && !departmentEdited) {
        const machine = key === 'machine' ? value : textValue('machine');
        const extension = key === 'printExtension' ? value : textValue('printExtension');
        const hint = catalogSectionSuggestion(extension, machine, options.printSections ?? []);
        if (hint.section) next.catalogDepartment = hint.section;
      }
      return next;
    });
    if (key === 'catalogDepartment') setDepartmentEdited(true);
  }
  const setNorm = (operation: Operation, value: string) => setCommon(previous => ({ ...previous, workNorms: { ...previous.workNorms, [operation]: value.trim() ? Number(value.replace(',', '.')) : null } }));
  const setCapacity = (value: string) => setCommon(previous => ({ ...previous, unitsPerBox: value.trim() ? Number(value) : null }));
  function stringField(key: CommonString, label: string, choices?: string[]) {
    const value = textValue(key);
    return <div className="unified-field">
      {choices ? <CatalogChoiceField label={label} value={value} options={choices} disabled={busy} onChange={v => setText(key, v)}/>
        : <Field label={label} value={value} disabled={busy} onChange={event => setText(key, event.target.value)}/>}
      {!own(common, key) && <FieldConflict values={values(key)} label={label} disabled={busy} onChoose={v => setText(key, String(v))}/>}
    </div>;
  }
  const capacityField = <div className="unified-field"><Field label="Вместимость короба, шт." type="number" min={1} step={1} value={capacityValue ?? ''} disabled={busy} onChange={event => setCapacity(event.target.value)}/>
    {!own(common, 'unitsPerBox') && <FieldConflict values={capacityValues} label="Вместимость" disabled={busy} onChoose={v => setCapacity(String(v ?? ''))}/>}</div>;
  const choiceMachine = () => stringField('machine', 'Станок', options.machines);
  const choicePackaging = () => stringField('packaging', 'Вид упаковки', options.packaging);
  const choiceType = () => stringField('kind', 'Вид товара', options.norms.map(norm => norm.type));
  const packageFields = <div className="unified-grid three">{choicePackaging()}{stringField('boxType', 'Тип короба', options.boxTypes)}{capacityField}</div>;

  function newProduct(market: Market, store: string): ManagedProduct {
    const sku = variantSku(baseSku, market);
    const product = emptyCatalogProduct();
    for (const [field] of commonStrings) Object.assign(product, { [field]: textValue(field) });
    const existingPhotos = uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? null);
    const photoUrl = commonPhoto !== undefined ? commonPhoto : existingPhotos.length === 1 ? existingPhotos[0].value : null;
    return applyCommon({ ...product, market, store, sku, aliases: [...new Set([baseSku, sku])], unitsPerBox: capacityValue,
      workNorms: Object.fromEntries(operations.map(operation => [operation, normValue(operation)])),
      photoUrl: photoUrl && (isCatalogMedia(photoUrl) || photoAllowed(photoUrl)) ? photoUrl : null }, common);
  }
  const cardFor = (member: ManagedDetail): Card => {
    const key = encodeMember(member);
    const input = inputs[key];
    return { key, member, product: { ...applyCommon(rawMember(member), common), ...(input?.barcode !== undefined && { barcode: input.barcode }),
      ...(input?.aliases !== undefined && { aliases: editedAliases(member.sku, input.aliases) }) } };
  };
  const memberCards: Card[] = members.map(cardFor);
  const draftCards: Card[] = baseSku && readyFamily && !shopConflict ? markets.filter(market => !members.some(member => member.market === market)).map(market => {
    const key = draftKey(baseSku, market, shop);
    const product = newProduct(market, shop);
    return { key, product: { ...product, barcode: inputs[key]?.barcode ?? '', ...(inputs[key]?.aliases !== undefined && { aliases: editedAliases(product.sku, inputs[key].aliases!) }) } } satisfies Card;
  }) : [];
  const visibleCards = [...memberCards, ...draftCards]
    .sort((a, b) => a.product.store.localeCompare(b.product.store) || markets.indexOf(a.product.market) - markets.indexOf(b.product.market) || a.product.sku.localeCompare(b.product.sku));
  const allCards = [...memberCards, ...draftCards];
  function changeShop(value: string) {
    if (!catalogHandoffStore(value) || members.length || item || value === selectedShop) return;
    if (Object.keys(inputs).length) setPendingShop(value);
    else setSelectedShop(value);
  }
  const onInput = (key: string, patch: CardInput) => setInputs(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }));
  function changeArticle(value: string) {
    if (catalogBaseSku(value, 'OZON') === baseSku) { setArticle(value); return; }
    const change = () => {
      setFamily(null); setInputs({}); setCommon({}); setPhotoLink(''); setReference(undefined);
      setDepartmentEdited(false); setError(''); setArticle(value);
    };
    if (Object.keys(common).length || Object.keys(inputs).length || photoLink.trim()) safely(change);
    else change();
  }
  async function copyArticle() {
    try { await navigator.clipboard.writeText(baseSku); setCopied('Скопировано'); }
    catch { setCopied('Не удалось скопировать'); }
  }
  const activeTitle = textValue('name') || item?.name || members.find(member => member.market === 'WB' && member.name)?.name || members.find(member => member.name)?.name || baseSku || 'Новый товар';
  const templateCard = members.find(member => member.store === shop) ?? members[0];
  const computed = useMemo(() => effectiveWorkNorms({ ...emptyCatalogProduct(), kind: textValue('kind'), editRevision: 1,
    workNorms: Object.fromEntries(operations.map(operation => [operation, normValue(operation)])) }, options.norms), [family, common, options.norms]);

  async function selectReference(id: string) {
    try { setReference(await catalogRequest<ManagedDetail>('/api/catalog/entry?' + new URLSearchParams({ import: importId, id }))); return true; }
    catch (failure) { setError((failure as Error).message); return false; }
  }
  function fillReference() {
    if (!reference) return;
    const patch: CommonPatch = {};
    for (const [field] of commonStrings) {
      if (field === 'name' || field === 'category') continue;
      const value = reference[field];
      if (!meaningful(textValue(field)) && !values(field).length && meaningful(value)) Object.assign(patch, { [field]: value });
    }
    if (!capacityValues.length && capacityValue == null && reference.unitsPerBox &&
      (['kind', 'boxType', 'packaging'] as const).every(field => !textValue(field) || catalogKey(textValue(field)) === catalogKey(reference[field]))) patch.unitsPerBox = reference.unitsPerBox;
    setCommon(previous => ({ ...previous, ...patch })); setReference(undefined);
  }
  const fillable = commonStrings.filter(([field]) => values(field).length === 1 && !own(common, field) && members.some(member => !meaningful(member[field])));
  const fillCapacity = !own(common, 'unitsPerBox') && capacityValues.length === 1 && !!textValue('boxType') && members.some(member => !member.unitsPerBox);
  const fillNorms = operations.filter(operation => !own(common.workNorms ?? {}, operation) && normValues(operation).length === 1 && members.some(member => member.workNorms?.[operation] == null));
  const photoValues = uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? '');
  const fillPhoto = !own(common, 'photoUrl') && photoValues.length === 1 && members.some(member => !member.photoUrl && !member.photoId) && members.every(member => !member.photoId || member.photoUrl || member.photo?.primary) &&
    (photoAllowed(photoValues[0].value) || isCatalogMedia(photoValues[0].value));
  function fillAgreed() {
    setCommon(previous => ({ ...previous, ...Object.fromEntries(fillable.map(([field]) => [field, values(field)[0].value])),
      ...(fillCapacity && { unitsPerBox: capacityValues[0].value }),
      ...(fillNorms.length && { workNorms: { ...previous.workNorms, ...Object.fromEntries(fillNorms.map(operation => [operation, normValues(operation)[0].value])) } }),
      ...(fillPhoto && { photoUrl: photoValues[0].value }) }));
  }
  async function uploadPhoto(file?: File) {
    if (!file) return;
    setBusyLocal(true); setError('');
    try { const result = await uploadMedia(file); setCommon(previous => ({ ...previous, photoUrl: result.url })); setPhotoLink(''); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusyLocal(false); }
  }
  async function resolvePhotoLink() {
    const link = photoLink.trim();
    if (!photoAllowed(link)) throw Error('Укажите ссылку на фото WB.');
    const file = await fetchOfficeCatalogPhoto(link);
    return file ? (await uploadMedia(file)).url : link;
  }
  async function usePhotoLink() {
    setBusyLocal(true); setError('');
    try {
      const url = await resolvePhotoLink();
      setCommon(previous => ({ ...previous, photoUrl: url })); setPhotoLink('');
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusyLocal(false); }
  }

  async function submit(plan: SaveReview) {
    setBusyLocal(true); setError('');
    try {
      const result = await w.command('catalog.save-family', { importId, baseSku,
        expected: members.map(member => ({ id: member.id, revision: member.editRevision ?? 0 })), common: plan.common, members: plan.edits }, 'Карточка товара сохранена');
      const warning = plan.blocked.length ? 'Задания, требующие отдельной проверки: ' + plan.blocked.join('; ') : undefined;
      const status = result.printingCatalogSync;
      const notice = [warning, status === 'pending' ? 'Печать ещё ждёт синхронизации.' : status === 'incomplete' ? 'Для обновления Печати заполните размер и число листов.' : ''].filter(Boolean).join(' ');
      setCommon({}); setInputs({}); setPhotoLink(''); setReview(undefined); setRetryPlan(undefined);
      onSaved(undefined, { text: 'Карточка сохранена. Связанные рабочие идентификаторы сохранены.', pending: status === 'pending' }, notice || undefined);
    } catch (failure) {
      const message = (failure as Error).message;
      setError(message); setReview(undefined);
      setRetryPlan(/Список заданий изменился|Связанные карточки изменились|Версия справочника изменилась|Карточка изменена/i.test(message) ? undefined : plan);
    }
    finally { setBusyLocal(false); }
  }

  async function save() {
    if (busy || !workspaceReady || loading || !readyFamily || !baseSku || !dirty) return;
    if (retryPlan) { await submit(retryPlan); return; }
    setBusyLocal(true); setError('');
    try {
      const shared = photoLink.trim() ? { ...common, photoUrl: await resolvePhotoLink() } : common;
      const plan: SaveReview = { common: shared, edits: [], queue: [], blocked: [] };
      for (const card of allCards) {
        const input = inputs[card.key] ?? {};
        const wbEdited = card.product.market === 'WB' && (input.wbCode !== undefined || input.wbBarcodes !== undefined);
        if (!card.member && !card.product.barcode.trim()) {
          if (input.label || input.aliases !== undefined || wbEdited) throw Error('Укажите штрихкод ' + card.product.market + ' для новой карточки.');
          continue;
        }
        if (!card.member && !catalogHandoffBarcode(card.product.barcode.trim(), card.product.market)) throw Error('Проверьте штрихкод ' + shopLabel(card.product) + '.');
        if (!card.member && !card.product.name.trim()) throw Error('Заполните название новой карточки.');
        if (card.member && input.barcode !== undefined && input.barcode.trim() && !catalogHandoffBarcode(input.barcode.trim(), card.product.market)) throw Error('Проверьте штрихкод ' + shopLabel(card.product) + '.');
        const product = { ...applyCommon(card.product, shared), ...(!card.member || input.barcode !== undefined ? { barcode: card.product.barcode.trim() } : {}) };
        if (wbEdited) {
          const id = (input.wbCode ?? card.member?.wbExport?.id)?.trim();
          const barcodes = input.wbBarcodes === undefined ? card.member?.wbExport?.barcodes ?? []
            : [...new Set(input.wbBarcodes.split(/[,;\s]+/).filter(Boolean))];
          if (input.wbCode !== undefined && id && !/^\d{3,30}$/.test(id)) throw Error('Проверьте код WB.');
          if (input.wbBarcodes !== undefined && barcodes.some(value => !/^\d{6,30}$/.test(value))) throw Error('Проверьте дополнительные штрихкоды WB.');
          product.wbExport = { ...(id !== undefined && { id }), barcodes };
        } else delete product.wbExport;
        if (input.label?.generatedFor && input.label.generatedFor !== labelInputKey(product)) throw Error('Данные этикетки ' + shopLabel(product) + ' изменены. Сгенерируйте её заново.');
        if (input.label) product.labelSha = (await uploadMedia(input.label.file)).sha256;
        const edit: Edit = { id: card.member?.id, revision: card.member?.editRevision ?? 0, product, ...(!card.member && { create: true }) };
        const routeChanged = card.member && (catalogKey(card.member.machine) !== catalogKey(product.machine) || catalogKey(card.member.printExtension ?? '') !== catalogKey(product.printExtension ?? ''));
        if (!card.member || input.barcode !== undefined || input.aliases !== undefined || wbEdited || input.label || routeChanged) plan.edits.push(edit);
        if (routeChanged && card.member) {
          const preview = await catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', {
            id: card.member.id, expectedRevision: card.member.editRevision ?? 0,
            draft: { machine: product.machine, printExtension: product.printExtension ?? '', sheetsPerUnit: product.sheetsPerUnit, rollMultiplicity: product.rollMultiplicity, xeroxMultiplicity: product.xeroxMultiplicity },
          });
          if (preview.status === 'ready') {
            plan.blocked.push(...preview.rows.filter(row => row.blocked).map(row => row.name + ' · ' + (blockedReasons[row.blocked!] ?? 'Требуется проверка.')));
            const confirmation = automaticRoute(preview);
            if (confirmation || !preview.rows.length) edit.routeConfirmation = confirmation ?? { token: preview.token, choices: [] };
            else plan.queue.push({ editIndex: plan.edits.length - 1, member: card.member, preview });
          }
        }
      }
      if (!members.length && !plan.edits.length) throw Error('Введите штрихкод хотя бы одного маркетплейса.');
      if (plan.queue.length) { setReview(plan); return; }
      await submit(plan);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusyLocal(false); }
  }

  async function reviewSaved(member: ManagedDetail) {
    if (dirty || busy) return;
    setBusyLocal(true); setError(''); setRouteNotice('');
    try {
      const preview = await catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', { id: member.id, expectedRevision: member.editRevision ?? 0, reapply: true });
      if (preview.status === 'unavailable') throw Error('Проверка заданий сейчас недоступна.');
      if (preview.rows.length) setReapply({ member, preview });
      else setRouteNotice('Активных заданий по этой карточке нет.');
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusyLocal(false); }
  }
  async function applySaved(choices: CatalogRouteConfirmation['choices']) {
    if (!reapply) return;
    setBusyLocal(true); setError('');
    try {
      const receipt = await catalogRequest<{ status: 'submitted'; count: number }>('/api/catalog/route-reapply', { id: reapply.member.id, expectedRevision: reapply.member.editRevision ?? 0, token: reapply.preview.token, choices });
      if (receipt.status !== 'submitted') throw Error('Печать не подтвердила приём изменений.');
      setRouteNotice('Изменения отправлены. Заданий к обновлению — ' + receipt.count + '.'); setReapply(undefined);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusyLocal(false); }
  }

  if (review?.queue.length) {
    const current = review.queue[0];
    return <Dialog title="Перенос заданий" kicker={shopLabel(current.member)} className="catalog-editor" busy={busy} onClose={() => setReview(undefined)}>
      <CatalogRouteReview key={current.preview.token} rows={current.preview.rows} busy={busy} error={error} onBack={() => setReview(undefined)} onConfirm={choices => {
        const next = { ...review, edits: review.edits.map((edit, index) => index === current.editIndex ? { ...edit, routeConfirmation: { token: current.preview.token, choices } } : edit), queue: review.queue.slice(1) };
        if (next.queue.length) setReview(next); else { setReview(undefined); void submit(next); }
      }}/>
    </Dialog>;
  }
  if (reapply) return <Dialog title="Изменить задания Печати" kicker={shopLabel(reapply.member)} className="catalog-editor" busy={busy} onClose={() => setReapply(undefined)}>
    <CatalogRouteReview key={reapply.preview.token} rows={reapply.preview.rows} error={error} busy={busy} savedRoute={{ machine: reapply.member.machine, extension: reapply.member.printExtension ?? '' }}
      onBack={() => setReapply(undefined)} onConfirm={choices => void applySaved(choices)}/>
  </Dialog>;

  const barcodeField = (card: Card) => <Field label={'Штрихкод ' + card.product.market} value={card.product.barcode} disabled={busy} autoComplete="off" onChange={event => onInput(card.key, { barcode: event.target.value })}/>;
  const openCardLabel = (card: Card) => {
    if (card.member && !inputs[card.key]?.label && labelInputKey(card.product) === labelInputKey(card.member)) setPrinting(card.member);
    else setTab('Фото и этикетка');
  };
  function miniCard(card: Card, detailed = false) {
    return <section key={card.key} className={'unified-market-card compact unified-market-' + card.product.market.toLowerCase()}>
      <MarketHeader card={card} showShop={shopConflict}/>
      <Field label="Артикул" value={card.product.sku} readOnly/>
      {detailed && card.product.market === 'WB' && <>
        <Field label="Код WB" value={inputs[card.key]?.wbCode ?? card.member?.wbExport?.id ?? ''} disabled={busy} inputMode="numeric" autoComplete="off"
          onChange={event => onInput(card.key, { wbCode: event.target.value })}/>
        <Field label="Дополнительные штрихкоды WB" hint="Через запятую" value={inputs[card.key]?.wbBarcodes ?? card.member?.wbExport?.barcodes.join(', ') ?? ''} disabled={busy} autoComplete="off"
          onChange={event => onInput(card.key, { wbBarcodes: event.target.value })}/>
      </>}
      <div className="unified-label-line">{barcodeField(card)}<Button disabled={busy} onClick={() => openCardLabel(card)}><Printer size={15}/> Этикетка</Button></div>
      {detailed && <Field label="Связанные артикулы" hint="Через запятую" value={inputs[card.key]?.aliases ?? card.product.aliases.filter(alias => alias !== card.product.sku).join(', ')} disabled={busy}
        onChange={event => onInput(card.key, { aliases: event.target.value })}/>}
      {!card.member && <p className="muted help">Карточка будет создана после ввода собственного штрихкода.</p>}
    </section>;
  }
  const sharedFields: ReactNode = <>
    <div className="unified-grid two"><Field label="Базовый артикул WB" value={article} disabled={!!item || !!members.length || busy} onChange={event => changeArticle(event.target.value)}/>
      <div className="unified-link-field"><Link2 size={16}/><Field label="Артикул OZON" value={variantSku(baseSku, 'OZON')} readOnly/></div></div>
    {stringField('name', 'Название товара')}
    <div className="unified-grid two">{choiceType()}{stringField('category', 'Категория')}</div>
    <div className="unified-reference-row">{templateCard && <Field label="Связанные артикулы" readOnly value={[...new Set(memberCards.flatMap(card => card.product.aliases))].join(', ')}/>}
      {templateCard && <Button disabled={busy} onClick={() => setTab('Маркетплейсы')}>Изменить связанные артикулы</Button>}</div>
  </>;
  const currentHistory = (history ?? []).filter(entry => historyFilter === 'all' || entry.member.market === historyFilter || (historyFilter === 'common' && historyChanges(entry).some(change => commonStrings.some(([field]) => field === change.field) || ['unitsPerBox', 'workNorms', 'photoUrl'].includes(change.field))));

  return <Dialog title={baseSku || 'Новый товар'} className="unified-catalog-editor" busy={busy} onClose={() => safely(onClose)}>
    <aside className="unified-product-preview">
      {photo('unified-product-image')}
      <div className="unified-product-bands">{visibleCards.map(card => <LeftLabelBand key={card.key} card={card} input={inputs[card.key] ?? {}} importId={importId} disabled={busy} showShop={shopConflict}
        onOpen={() => openCardLabel(card)}/>)}</div>
    </aside>
    <div className="unified-content">
    <div className="unified-catalog-header"><div className="unified-header-info">
      <div className="unified-header-badges"><span className="unified-market-badge is-wb">WB</span><span className="unified-market-badge is-ozon">OZON</span></div>
      <div className="unified-header-title"><div className="unified-header-article"><strong>{baseSku || 'Новый товар'}</strong>{baseSku && <button type="button" className="icon-button" aria-label="Скопировать артикул" title="Скопировать артикул" onClick={() => void copyArticle()}><Copy size={17}/></button>}{copied && <small role="status">{copied}</small>}</div><span>{activeTitle !== baseSku ? activeTitle : ''}</span></div></div>
      {members.length || item ? <div className={'unified-shop' + (shopConflict ? ' is-conflict' : '')} aria-label="Магазин товара">
        {shopConflict ? <strong><AlertCircle size={16}/> Уточнить магазин</strong> : knownFamilyStore || catalogHandoffStore(item?.store) ? <strong>Магазин {knownFamilyStore ?? item?.store}</strong> : <strong>Магазин не указан</strong>}
      </div> : <NativeSelect label="Магазин" value={selectedShop} disabled={busy || loading} onChange={event => changeShop(event.target.value)}><option value="1">Магазин 1</option><option value="2">Магазин 2</option></NativeSelect>}
    </div>
    <div className="unified-catalog-tabs" role="tablist" aria-label="Разделы карточки">{tabs.map(value => <button key={value} type="button" role="tab" aria-selected={tab === value} disabled={busy} onClick={() => setTab(value)} className={tab === value ? 'active' : ''}>{value}</button>)}</div>
    <div className="unified-catalog-body" ref={bodyRef}>
      {error && <p className="status-error" role="alert">{error}</p>}
      {optionsError && <p className="status-error">{optionsError}</p>}
      {lookupError && <p className="status-error">{lookupError} <Button disabled={busy} onClick={() => setRetry(n => n + 1)}>Повторить</Button></p>}
      {!item && !members.length && tab !== 'Товар' && !baseSku && <Field label="Базовый артикул WB" value={article} disabled={busy} onChange={event => changeArticle(event.target.value)}/>}
      {loading && <p role="status" className="muted">Ищем связанные карточки…</p>}
      {shopConflict && <div className="unified-shop-conflict"><p className="unified-warning"><AlertCircle size={16}/> У связанных карточек различаются магазины или магазин не указан. Перед созданием новой карточки маркетплейса уточните магазин товара.</p>
        <div className="unified-shop-corrections">{members.map(member => <div key={member.id}><span>{shopLabel(member)} · {member.sku}</span>{onOpenIndividual && <Button disabled={busy} onClick={() => safely(() => onOpenIndividual(member))}>Уточнить магазин</Button>}</div>)}</div></div>}
      {fillablesNotice(fillable.length + Number(fillCapacity) + fillNorms.length + Number(fillPhoto), busy, fillAgreed)}
      {tab === 'Товар' && <div className="unified-detail-grid"><main className="unified-main">
        <div className="unified-product-fields">{sharedFields}</div>
        <Button disabled={busy} onClick={() => setTab('Фото и этикетка')}><ImagePlus size={16}/> Изменить фото</Button>
        <section className="unified-section"><h3><Package size={18}/> Упаковка</h3>{packageFields}</section>
      </main></div>}
      {tab === 'Производство' && <div className="unified-detail-grid"><main className="unified-main">
        <details className="unified-disclosure"><summary><RefreshCw size={17}/> Синхронизация по участкам</summary>
          {members.filter(member => member.store).map(member => <div key={member.id}><p className="muted">{shopLabel(member)}</p><CatalogDelivery id={member.id} importId={importId} revision={member.editRevision ?? 0} disabled={busy || dirty} expanded={false} onRoute={() => void reviewSaved(member)}/></div>)}
          {!members.length && <p>Проверка доступна после сохранения карточки.</p>}
        </details>
        <details className="unified-disclosure"><summary><Copy size={17}/> Подтянуть данные похожих</summary>
          <CatalogFamilyPicker sku={baseSku} market={templateCard?.market ?? 'WB'} store={templateCard?.store ?? shop} currentEntryId={templateCard?.id} disabled={busy} onApply={card => selectReference(card.id)}/>
          {reference && <div className="catalog-fill-hint"><strong>{reference.sku} · {shopLabel(reference)}</strong><Button disabled={busy} onClick={fillReference}>Заполнить пустые поля</Button><Button disabled={busy} onClick={() => setReference(undefined)}>Отмена подстановки</Button></div>}
        </details>
        <section className="unified-section"><h3><Printer size={18}/> Печать</h3><div className="unified-grid three">
          {stringField('printExtension', 'Расширение печати', [...new Set((options.printSections ?? []).map(section => section.extension))])}{choiceMachine()}{stringField('catalogDepartment', 'Участок печати')}
        </div>{!departmentEdited && (own(common, 'machine') || own(common, 'printExtension')) && <p className="muted help">{catalogSectionSuggestion(textValue('printExtension'), textValue('machine'), options.printSections ?? []).hint}</p>}<div className="unified-grid five">{stringField('printFolder', 'Папка печати')}{stringField('size', 'Размер')}{stringField('sheetsPerUnit', 'Листов на изделие')}{stringField('rollMultiplicity', 'Кратность рулонной печати')}{stringField('xeroxMultiplicity', 'Кратность Xerox')}</div>
          {options.routeReapply && members.some(member => member.store && member.machine) && <details className="unified-disclosure route"><summary>Изменить задания Печати</summary>{members.filter(member => member.store && member.machine).map(member => <Button key={member.id} disabled={busy || dirty} onClick={() => void reviewSaved(member)}>{shopLabel(member)}</Button>)}{dirty && <p>Сначала сохраните изменения.</p>}</details>}
          {routeNotice && <p role="status">{routeNotice}</p>}
        </section>
        <section className="unified-section"><h3><Package size={18}/> Упаковка</h3>{packageFields}</section>
        <section className="unified-section"><h3><SlidersHorizontal size={18}/> Нормы за смену</h3><div className="unified-grid four">{choiceType()}{operations.map(operation => <div key={operation} className="unified-field"><Field label={operationLabels[operation]} type="number" min={0.01} step="any" value={normValue(operation) ?? ''} placeholder="По виду товара" hint={'Для новых записей: ' + (computed[operation] ?? '—') + ' шт./смену'} disabled={busy} onChange={event => setNorm(operation, event.target.value)}/>
          {!own(common.workNorms ?? {}, operation) && <FieldConflict label={operationLabels[operation]} values={normValues(operation)} onChoose={value => setNorm(operation, String(value ?? ''))} disabled={busy}/>}</div>)}</div></section>
      </main></div>}
      {tab === 'Маркетплейсы' && <div className="unified-market-tab"><div className="unified-grid two"><Field label="Базовый артикул WB" value={article} disabled={!!item || !!members.length || busy} onChange={event => changeArticle(event.target.value)}/><div className="unified-link-field"><Link2 size={16}/><Field label="Артикул OZON" value={variantSku(baseSku, 'OZON')} readOnly/></div></div>
        <p className="muted help">Общие параметры меняются во вкладке «Производство». Штрихкоды и этикетки сохраняются отдельно.</p>
        <div className="unified-market-pair">{visibleCards.map(card => miniCard(card, true))}</div>
      </div>}
      {tab === 'Фото и этикетка' && <div className="unified-media-grid"><section className="unified-shared-photo"><h3><ImagePlus size={18}/> Фото товара</h3>
        <Field label="Загрузить фото" type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={event => void uploadPhoto(event.target.files?.[0])}/>
        <Field label="Ссылка на фото WB" value={photoLink} disabled={busy} onChange={event => setPhotoLink(event.target.value)}/><Button disabled={busy || !photoLink.trim()} onClick={() => void usePhotoLink()}>Подтянуть фото</Button>
        {uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? '').length > 1 && <FieldConflict label="Фото" values={uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? '')} disabled={busy} onChoose={value => { setPhotoLink(value); if (isCatalogMedia(value) || photoAllowed(value)) setCommon(previous => ({ ...previous, photoUrl: value })); }} />}
      </section>{visibleCards.map(card => <MemberLabel key={card.key} card={card} input={inputs[card.key] ?? {}} pending={busy} importId={importId} showShop={shopConflict} onInput={patch => onInput(card.key, patch)} onPrint={() => { if (card.member) setPrinting(card.member); }} onFill={() => setTab('Товар')} onError={setError} onWorking={setBusyLocal}/>)}</div>}
      {tab === 'История' && <div className="unified-history"><div className="unified-history-controls"><NativeSelect label="Изменения" value={historyFilter} onChange={event => setHistoryFilter(event.target.value)}><option value="all">Все изменения</option><option value="common">Общие данные</option><option value="WB">WB</option><option value="OZON">OZON</option></NativeSelect><Button disabled={busy} onClick={() => setHistoryRetry(n => n + 1)}><RefreshCw size={15}/> Обновить</Button></div>
        {history === null ? <p role="status">{readyFamily ? 'Загружаем историю…' : 'Сначала сохраните карточку.'}</p> : !currentHistory.length ? <p className="muted">Изменений через редактор пока нет.</p> : <div className="unified-history-table"><div className="unified-history-head"><span>Дата</span><span>Изменение</span><span>Маркетплейс</span><span>Было → Стало</span></div>
          {currentHistory.map((entry, index) => { const changes = historyChanges(entry); return <details key={entry.member.id + ':' + entry.after.editRevision + ':' + index} className="unified-history-row"><summary><span>{dateTime(entry.createdAt)} МСК</span><strong>{entry.before ? 'Карточка обновлена' : 'Товар добавлен'}</strong><span className={'unified-market-badge is-' + entry.member.market.toLowerCase()}>{entry.member.market}</span><span>{changes.map(change => change.label).join(' · ') || 'Данные карточки'}</span></summary>{changes.map(change => <div className="unified-history-change" key={change.field}><strong>{change.label}</strong><span>{displayHistoryValue(change.field, change.old)}</span><span>→</span><span>{displayHistoryValue(change.field, change.next)}</span></div>)}</details>; })}</div>}
      </div>}
    </div>
    <div className="unified-catalog-footer"><span role="status">{loading ? 'Ищем карточки…' : busy ? 'Сохраняем изменения…' : !workspaceReady ? 'Подключаем рабочее пространство…' : dirty ? 'Есть несохранённые изменения' : 'Общие параметры заполняются один раз.'}</span><div className="actions"><Button disabled={busy} onClick={() => safely(onClose)}>Отмена</Button><Button primary disabled={busy || !workspaceReady || loading || !readyFamily || !dirty || !!lookupError} onClick={() => void save()}><Check size={17}/> Сохранить</Button></div></div>
    </div>
    {printing && <LabelDialog catalogEntryId={printing.id} catalogImportId={importId} catalogProduct={printing}
      onClose={() => setPrinting(undefined)}
      onEditLabel={() => { setPrinting(undefined); setTab('Фото и этикетка'); }}
      onFillData={() => {
        const missing = missingLabelFields(printing);
        setPrinting(undefined);
        setTab(missing.length === 1 && missing[0] === 'штрихкод' ? 'Маркетплейсы' : 'Товар');
      }}
      onGenerated={file => {
        onInput(encodeMember(printing), { label: { file, generatedFor: labelInputKey(printing) } });
        setPrinting(undefined); setTab('Фото и этикетка');
      }}/>}
    {pendingShop && <Dialog title="Сменить магазин товара" onClose={() => setPendingShop(undefined)}>
      <div className="stack"><p>Штрихкоды, связанные артикулы и черновики этикеток относятся к выбранному магазину. При смене магазина их нужно заполнить заново. Общие параметры товара сохранятся в форме.</p>
      <div className="actions"><Button onClick={() => setPendingShop(undefined)}>Отмена</Button><Button primary onClick={() => { setSelectedShop(pendingShop); setInputs({}); setPendingShop(undefined); }}>Сменить магазин</Button></div></div>
    </Dialog>}
  </Dialog>;
}

function fillablesNotice(count: number, disabled: boolean, apply: () => void) {
  return count ? <div className="unified-fill-notice"><span>В связанных карточках есть пустые поля с одним подтверждённым значением.</span><Button disabled={disabled} onClick={apply}>Заполнить совпадающие поля ({count})</Button></div> : null;
}
