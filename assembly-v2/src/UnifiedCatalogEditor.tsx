import { ProductKindField, type GroupOptions } from "./ProductKindField";
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Check, ChevronDown, Clock3, Copy, ImagePlus, Link2, Package, Printer, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { catalogKey, photoAllowed, spreadsheetError, type CatalogListItem } from '../shared/catalog';
import { catalogHandoffBarcode, catalogHandoffStore, catalogSectionSuggestion, emptyCatalogProduct, isCatalogMedia, productFields, type CatalogPrintSection, type ManagedDetail, type ManagedProduct } from '../shared/catalog-editor';
import { catalogBaseSku, catalogNewPeriodMs, type CatalogFamilyDetail } from '../shared/catalog-family';
import { type Market, type Operation, dateTime, operationLabels } from '../shared/model';
import { labelInputKey, missingLabelFields, withSharedLabelPackaging } from '../shared/product-label-fields';
import { type PrintableLabel } from '../shared/labels';
import { effectiveWorkNorms } from '../shared/work-norm';
import { Button, Dialog, Field, NativeSelect } from './ui';
import { CatalogFamilyPhoto } from './CatalogFamilyPhoto';
import { CatalogChoiceField } from './CatalogChoiceField';
import { CatalogNewMark, catalogNewExpiryDelay } from './CatalogResults';
import { CatalogDelivery } from './CatalogDelivery';
import { CatalogFamilyPicker } from './CatalogFamilyPicker';
import { CatalogLabelPreview, type LabelLookup } from './CatalogLabelPreview';
import { Barcode } from './CatalogProductPreview';
import { CatalogRouteReview, automaticRoute, blockedReasons, type CatalogRouteConfirmation, type CatalogRoutePreview } from './CatalogRouteReview';
import { LabelDialog } from './LabelDialog';
import { canGenerateLabel } from './label-print';
import { catalogRequest, fetchOfficeCatalogPhoto, type WithCatalogThumbnail } from './catalog-client';
import { readCatalogFamily, requestCatalogFamily, requestCatalogOptions } from './catalog-page-cache';
import { useAccess } from './Access';
import { type CatalogPrintingSave } from './CatalogEditor';
import { useDirty, useDraftNavigation } from './DraftGuard';
import { type Workspace } from './useWorkspace';
import './unified-catalog-editor.css';

type SidePanel = { kind: 'parameters'; focus?: 'photo' | 'similar' | 'multiplicity' } | { kind: 'history' } | { kind: 'label'; cardKey: string };
const markets = ['WB', 'OZON'] as const;
const operations = ['cut', 'assembly', 'packing'] as const;
type CommonString = Exclude<typeof productFields[number][0], 'barcode'>;
const commonStrings = productFields.filter((entry): entry is Exclude<typeof productFields[number], readonly ['barcode', string]> => entry[0] !== 'barcode');
type CommonPatch = Partial<ManagedProduct>;
type CardInput = { barcode?: string; aliases?: string; wbCode?: string; wbBarcodes?: string; label?: { file: Blob; generatedFor?: string } };
type Card = { key: string; member?: ManagedDetail; savedLabel?: ManagedDetail; product: ManagedProduct };
type Options = GroupOptions & { machines: string[]; packaging: string[]; boxTypes: string[]; printSections?: CatalogPrintSection[]; routeReapply?: boolean };
type Edit = { id?: string; revision: number; product: ManagedProduct; create?: boolean; routeConfirmation?: CatalogRouteConfirmation };
type ReadyPreview = Extract<CatalogRoutePreview, { status: 'ready' }>;
type ReviewItem = { editIndex: number; member: ManagedDetail; preview: ReadyPreview };
type SaveReview = { common: CommonPatch; edits: Edit[]; queue: ReviewItem[]; blocked: string[] };
type HistoryItem = { before: ManagedProduct | null; after: ManagedProduct; createdAt: string; member: ManagedDetail };

type ListPreview = CatalogListItem & Partial<Pick<import('../shared/catalog-family').CatalogGroupedListItem, 'family'>>;

export type UnifiedCatalogEditorProps = {
  item: WithCatalogThumbnail<ListPreview> | null;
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
  const savedFieldsChanged = !!card.savedLabel && labelInputKey(card.product) !== labelInputKey(card.savedLabel);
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
  const changed = !!card.savedLabel && labelInputKey(card.product) !== labelInputKey(card.savedLabel);
  const ready = found && !input.label && !changed;
  const canGenerate = lookup.state === 'ready' && canGenerateLabel(lookup.label) && !missingLabelFields(card.product).length;
  const message = input.label ? 'Черновик этикетки' : changed ? 'Обновите этикетку' : lookup.state === 'loading' ? 'Проверяем…' : lookup.state === 'error' ? 'Проверить этикетку' : found ? 'Этикетка есть' : canGenerate ? 'Создать по ШК' : lookup.state === 'ready' ? 'Открыть этикетку' : card.member ? 'Без этикетки' : 'Черновик карточки';
  return <button type="button" className="unified-label-band" disabled={disabled} onClick={onOpen} aria-label={'Этикетка ' + shopLabel(card.product)}>
    <span className="unified-band-market"><span className={'unified-market-badge is-' + card.product.market.toLowerCase()}>{card.product.market}</span>{showShop && <small>{card.product.store ? 'Магазин ' + card.product.store : 'Магазин не указан'}</small>}</span><Barcode value={card.product.barcode}/>
    <span className={ready ? 'label-found' : ''}>{ready && <Check size={16}/>}{message}<Printer size={15} aria-hidden="true"/></span>
  </button>;
}

function MarketHeader({ card, showShop, showArticle = false }: { card: Card; showShop: boolean; showArticle?: boolean }) {
  return <div className="unified-market-heading"><span className={'unified-market-badge is-' + card.product.market.toLowerCase()}>{card.product.market}</span>
    {showArticle && <strong className="unified-market-article">{card.product.sku}</strong>}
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
  const [family, setFamily] = useState<CatalogFamilyDetail | null>(() => item ? readCatalogFamily(importId, item.id, access, baseSku) ?? null : null);
  const [loading, setLoading] = useState(!!item && !family);
  const [lookupError, setLookupError] = useState('');
  const [layoutError, setLayoutError] = useState('');
  const [retry, setRetry] = useState(0);
  const [options, setOptions] = useState<Options>({ norms: [], machines: [], packaging: [], boxTypes: [] });
  const [optionsError, setOptionsError] = useState('');
  const [common, setCommon] = useState<CommonPatch>({});
  const [inputs, setInputs] = useState<Record<string, CardInput>>({});
  const [selectedShop, setSelectedShop] = useState(catalogHandoffStore(item?.store) ? item.store : '1');
  const [pendingShop, setPendingShop] = useState<'1' | '2'>();
  const [sidePanel, setSidePanel] = useState<SidePanel | null>(null);
  const [productionAction, setProductionAction] = useState<'sync' | 'route' | null>(null);
  const [similarOpen, setSimilarOpen] = useState(false);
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
  const sideBodyRef = useRef<HTMLDivElement>(null);
  const safely = useDraftNavigation();
  const readyFamily = family && family.baseSku === baseSku ? family : null;
  const layoutPending = readyFamily?.layoutPending === true;
  const members = readyFamily?.members ?? [];
  // List values are display-only until the full, current family has arrived.
  const preview = item && !readyFamily && item.importId === importId ? item.family?.members ?? [item] : [];
  function previewValue<K extends CommonString | 'unitsPerBox'>(key: K) {
    const values = new Set(preview.map(row => row[key]).filter(meaningful));
    return values.size === 1 ? [...values][0] : undefined;
  }
  const existingStores = [...new Set(members.map(member => member.store))];
  const knownFamilyStore = existingStores.length === 1 && catalogHandoffStore(existingStores[0]) ? existingStores[0] : undefined;
  const shopConflict = existingStores.length > 0 && !knownFamilyStore;
  const shop = knownFamilyStore ?? selectedShop;
  const saving = w.busy || busyLocal;
  const busy = saving || (!!item && !readyFamily);
  const workspaceReady = !!w.state;
  const [pendingGroup, setPendingGroup] = useState('');
  const dirty = !!pendingGroup || Object.keys(common).length > 0 || Object.keys(inputs).length > 0 || !!photoLink.trim() || (!item && !!baseSku && !members.length);
  useDirty(dirty);

  useEffect(() => {
    if (!readyFamily?.isNew || !readyFamily.firstSeenAt) return;
    const expires = Date.parse(readyFamily.firstSeenAt) + catalogNewPeriodMs;
    if (!Number.isFinite(expires)) return;
    const delay = catalogNewExpiryDelay(new Date(expires).toISOString(), readyFamily.newAsOf);
    if (delay === undefined) return;
    const timer = window.setTimeout(() => setFamily(previous =>
      previous?.baseSku === readyFamily.baseSku && previous.firstSeenAt === readyFamily.firstSeenAt
        ? { ...previous, isNew: false } : previous), delay);
    return () => window.clearTimeout(timer);
  }, [readyFamily?.baseSku, readyFamily?.firstSeenAt, readyFamily?.isNew, readyFamily?.newAsOf]);

  useEffect(() => {
    const controller = new AbortController();
    if (!baseSku) { setFamily(null); setLoading(false); return; }
    const cached = item && !retry ? readCatalogFamily(importId, item.id, access, baseSku) : undefined;
    if (cached) { setFamily(cached); setLoading(false); return; }
    setLoading(true); setLookupError(''); setLayoutError('');
    const params = new URLSearchParams({ import: importId, base: baseSku });
    const timer = setTimeout(() => {
      const read = (stored = false) => item
        ? requestCatalogFamily(importId, item.id, { scope: access, signal: controller.signal, force: retry > 0, baseSku, stored })
        : catalogRequest<CatalogFamilyDetail>('/api/catalog/family?' + params, undefined, controller.signal);
      const readAgain = (stored = false) => read(stored).catch(failure => {
        if (!controller.signal.aborted && failure?.name === 'AbortError') return read(stored);
        throw failure;
      });
      void readAgain(!!item).then(async data => {
        if (controller.signal.aborted) return;
        setFamily(data); setLoading(false);
        if (!item || !data.layoutPending) return;
        try {
          const current = await readAgain();
          if (controller.signal.aborted) return;
          if (current.members.length !== data.members.length || current.members.some(member => !data.members.some(previous =>
            previous.id === member.id && (previous.editRevision ?? 0) === (member.editRevision ?? 0)))) {
            setLookupError('Связанные карточки изменились. Повторите сверку перед сохранением.');
            return;
          }
          setFamily(current);
        } catch (failure) {
          if (!controller.signal.aborted) setLayoutError((failure as Error).message);
        }
      }).catch(failure => { if (!controller.signal.aborted) setLookupError((failure as Error).message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, item ? 0 : 280);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [baseSku, importId, item?.id, retry, access]);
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
  useEffect(() => {
    const body = sideBodyRef.current;
    if (!body) return;
    const focus = sidePanel?.kind === 'parameters' ? sidePanel.focus : undefined;
    const target = focus ? body.querySelector<HTMLElement>(`[data-parameter="${focus}"]`) : null;
    if (target) body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top;
    else body.scrollTop = 0;
  }, [sidePanel]);
  useEffect(() => { setRetryPlan(undefined); }, [baseSku, common, inputs, photoLink, selectedShop]);
  useEffect(() => {
    if (sidePanel?.kind !== 'history' || !readyFamily) return;
    const controller = new AbortController();
    setHistory(null);
    void Promise.all(readyFamily.members.map(async member => {
      const result = await catalogRequest<{ items: Omit<HistoryItem, 'member'>[] }>('/api/catalog/history?id=' + encodeURIComponent(member.id), undefined, controller.signal);
      return result.items.map(history => ({ ...history, member }));
    })).then(all => { if (!controller.signal.aborted) setHistory(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))); })
      .catch(failure => { if (!controller.signal.aborted) { setError((failure as Error).message); setHistory([]); } });
    return () => controller.abort();
  }, [sidePanel?.kind, readyFamily, historyRetry]);

  function values<K extends CommonString>(key: K) { return uniqueValues(members, member => member[key] ?? ''); }
  function textValue<K extends CommonString>(key: K): string {
    if (own(common, key)) return String(common[key] ?? '');
    if (preview.length) return String(previewValue(key) ?? '');
    const list = values(key);
    return list.length === 1 ? String(list[0].value) : '';
  }
  const capacityValues = uniqueValues(members, member => member.unitsPerBox);
  const capacityValue = own(common, 'unitsPerBox') ? common.unitsPerBox ?? null : capacityValues.length === 1 ? capacityValues[0].value : previewValue('unitsPerBox') ?? null;
  const normValues = (operation: Operation) => uniqueValues(members, member => member.workNorms?.[operation] ?? null);
  const normValue = (operation: Operation) => {
    if (own(common.workNorms ?? {}, operation)) return common.workNorms?.[operation] ?? null;
    const list = normValues(operation);
    return list.length === 1 ? list[0].value : null;
  };
  const commonPhoto = own(common, 'photoUrl') ? common.photoUrl ?? null : undefined;
  const photo = (className?: string) => <CatalogFamilyPhoto item={item} family={readyFamily} importId={importId}
    sku={baseSku || 'товара'} editedPhoto={commonPhoto} className={className}/>;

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
    const disabled = busy || (layoutPending && (key === 'rollMultiplicity' || key === 'xeroxMultiplicity'));
    return <div className="unified-field">
      {choices ? <CatalogChoiceField label={label} value={value} options={choices} disabled={disabled} onChange={v => setText(key, v)}/>
        : <Field label={label} value={value} disabled={disabled} onChange={event => setText(key, event.target.value)}/>}
      {!own(common, key) && <FieldConflict values={values(key)} label={label} disabled={disabled} onChoose={v => setText(key, String(v))}/>}
    </div>;
  }
  const capacityField = <div className="unified-field"><Field label="Вместимость короба, шт." type="number" min={1} step={1} value={capacityValue ?? ''} disabled={busy} onChange={event => setCapacity(event.target.value)}/>
    {!own(common, 'unitsPerBox') && <FieldConflict values={capacityValues} label="Вместимость" disabled={busy} onChoose={v => setCapacity(String(v ?? ''))}/>}</div>;
  const choiceMachine = () => stringField('machine', 'Станок', options.machines);
  const choicePackaging = () => stringField('packaging', 'Вид упаковки', options.packaging);
  const choiceType = () => <div className="unified-field">
    <ProductKindField kind={textValue('kind')} packaging={textValue('packaging')} options={options}
      pending={pendingGroup} setPending={setPendingGroup} disabled={busy} onChange={v => setText('kind', v)}/>
    {!own(common, 'kind') && <FieldConflict values={values('kind')} label="Профиль нормы" disabled={busy}
      onChoose={v => { setPendingGroup(''); setText('kind', String(v)); }}/>}
  </div>;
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
    const savedLabel = withSharedLabelPackaging(member, members);
    return { key, member, savedLabel, product: { ...applyCommon(rawMember(savedLabel), common), ...(input?.barcode !== undefined && { barcode: input.barcode }),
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
  const layoutSaveBlocked = layoutPending && (['machine', 'printExtension', 'catalogDepartment', 'size', 'sheetsPerUnit', 'rollMultiplicity', 'xeroxMultiplicity', 'printFolder'].some(field => own(common, field)) || draftCards.some(card => !!card.product.barcode.trim()));
  function changeShop(value: string) {
    if (!catalogHandoffStore(value) || members.length || item || value === selectedShop) return;
    if (Object.keys(inputs).length) setPendingShop(value);
    else setSelectedShop(value);
  }
  const onInput = (key: string, patch: CardInput) => setInputs(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }));
  function changeArticle(value: string) {
    if (catalogBaseSku(value, 'OZON') === baseSku) { setArticle(value); return; }
    const change = () => {
      setFamily(null); setInputs({}); setPendingGroup(''); setCommon({}); setPhotoLink(''); setReference(undefined); setSidePanel(null); setProductionAction(null); setSimilarOpen(false);
      setDepartmentEdited(false); setError(''); setArticle(value);
    };
    if (Object.keys(common).length || Object.keys(inputs).length || photoLink.trim()) safely(change);
    else change();
  }
  async function copyArticle() {
    try { await navigator.clipboard.writeText(baseSku); setCopied('Скопировано'); }
    catch { setCopied('Не удалось скопировать'); }
  }
  const templateCard = members.find(member => member.store === shop) ?? members[0];
  const computed = useMemo(() => effectiveWorkNorms({ ...emptyCatalogProduct(), kind: textValue('kind'), sheetsPerUnit: textValue('sheetsPerUnit'), editRevision: 1,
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
      setPendingGroup(''); setCommon({}); setInputs({}); setPhotoLink(''); setReview(undefined); setRetryPlan(undefined);
      onSaved(undefined, { text: 'Карточка сохранена. Связанные рабочие идентификаторы сохранены.', pending: status === 'pending' }, notice || undefined);
    } catch (failure) {
      const message = (failure as Error).message;
      setError(message); setReview(undefined);
      setRetryPlan(/Список заданий изменился|Связанные карточки изменились|Версия справочника изменилась|Карточка изменена/i.test(message) ? undefined : plan);
    }
    finally { setBusyLocal(false); }
  }

  async function save() {
    if (busy || !!pendingGroup || !workspaceReady || loading || layoutSaveBlocked || !!lookupError || !readyFamily || !baseSku || !dirty) return;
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
    if (dirty || busy || layoutPending) return;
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
  const openParameters = (focus?: 'photo' | 'similar' | 'multiplicity') => {
    if (focus === 'similar') setSimilarOpen(true);
    setSidePanel({ kind: 'parameters', focus });
  };
  const openLabelEditor = (cardKey: string) => setSidePanel({ kind: 'label', cardKey });
  const focusMain = (missing: string[]) => {
    setSidePanel(null);
    const section = missing.includes('штрихкод') ? 'marketplaces' : missing.some(field => field.startsWith('упаковка')) ? 'packaging' : missing.includes('номер магазина') ? (shopConflict ? 'shop-correction' : 'shop') : 'name';
    requestAnimationFrame(() => {
      const target = bodyRef.current?.parentElement?.querySelector<HTMLElement>(`[data-main-section="${section}"]`);
      target?.scrollIntoView({ block: 'nearest' });
      target?.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), button:not([disabled])')?.focus({ preventScroll: true });
    });
  };
  const openCardLabel = (card: Card) => {
    if (card.savedLabel && !inputs[card.key]?.label && labelInputKey(card.product) === labelInputKey(card.savedLabel)) setPrinting(card.savedLabel);
    else openLabelEditor(card.key);
  };
  function miniCard(card: Card) {
    return <section key={card.key} className={'unified-market-card compact unified-market-' + card.product.market.toLowerCase()}>
      <MarketHeader card={card} showShop={shopConflict} showArticle/>
      <div className="unified-market-fields">
      {card.product.market === 'WB' &&
        <Field label="Код WB" value={inputs[card.key]?.wbCode ?? card.member?.wbExport?.id ?? ''} disabled={busy} inputMode="numeric" autoComplete="off"
          onChange={event => onInput(card.key, { wbCode: event.target.value })}/>}
      <div className="unified-label-line">{barcodeField(card)}<Button disabled={busy} onClick={() => openCardLabel(card)}><Printer size={15}/> Этикетка</Button></div>
      </div>
      {!card.member && <p className="muted help">Карточка будет создана после ввода собственного штрихкода.</p>}
    </section>;
  }
  const actualMachine = catalogKey(textValue('machine'));
  const actualDepartment = catalogKey(textValue('catalogDepartment'));
  const actualExtension = catalogKey(textValue('printExtension'));
  const preferredMultiplicity = actualMachine === 'XEROX' || actualExtension === 'X' ? 'xeroxMultiplicity'
    : actualDepartment.includes('РУЛОН') ? 'rollMultiplicity'
    : textValue('rollMultiplicity') && !textValue('xeroxMultiplicity') ? 'rollMultiplicity'
    : textValue('xeroxMultiplicity') && !textValue('rollMultiplicity') ? 'xeroxMultiplicity' : undefined;
  const selectedLabelCard = sidePanel?.kind === 'label' ? visibleCards.find(card => card.key === sidePanel.cardKey) : undefined;
  const sideTitle = sidePanel?.kind === 'history' ? 'История' : sidePanel?.kind === 'label' ? `Этикетка ${selectedLabelCard?.product.market ?? ''}` : 'Все параметры';
  const currentHistory = (history ?? []).filter(entry => historyFilter === 'all' || entry.member.market === historyFilter || (historyFilter === 'common' && historyChanges(entry).some(change => commonStrings.some(([field]) => field === change.field) || ['unitsPerBox', 'workNorms', 'photoUrl'].includes(change.field))));

  return <Dialog title={baseSku || 'Новый товар'} className={'unified-catalog-editor is-compact' + (sidePanel ? ' has-side-panel' : '')} busy={saving} onClose={() => safely(onClose)}>
    <aside className="unified-product-preview">
      {photo('unified-product-image')}
      <Button className="unified-photo-edit" disabled={busy} onClick={() => openParameters('photo')}><ImagePlus size={16}/> Изменить фото</Button>
      <div className="unified-product-bands">{visibleCards.map(card => <LeftLabelBand key={card.key} card={card} input={inputs[card.key] ?? {}} importId={importId} disabled={busy} showShop={shopConflict}
        onOpen={() => openCardLabel(card)}/>)}</div>
    </aside>
    <div className="unified-content">
      <div className="unified-catalog-header">
        <div className="unified-header-info">
          <div className="unified-header-title"><div className="unified-header-article"><strong>{baseSku || 'Новый товар'}</strong>{baseSku && <button type="button" className="icon-button" aria-label="Скопировать артикул" title="Скопировать артикул" onClick={() => void copyArticle()}><Copy size={17}/></button>}{copied && <small role="status">{copied}</small>}</div></div>
          <div className="unified-header-badges"><span className="unified-market-badge is-wb">WB</span><span className="unified-market-badge is-ozon">OZON</span>
            <CatalogNewMark isNew={readyFamily?.isNew} firstSeenAt={readyFamily?.firstSeenAt}/>
            <div data-main-section="shop">
              {members.length || item ? <div className={'unified-shop' + (shopConflict ? ' is-conflict' : '')} aria-label="Магазин товара">
                {shopConflict ? <strong><AlertCircle size={16}/> Уточнить магазин</strong> : knownFamilyStore || catalogHandoffStore(item?.store) ? <strong>Магазин {knownFamilyStore ?? item?.store}</strong> : <strong>Магазин не указан</strong>}
              </div> : <NativeSelect label="Магазин" value={selectedShop} disabled={busy || loading} onChange={event => changeShop(event.target.value)}><option value="1">Магазин 1</option><option value="2">Магазин 2</option></NativeSelect>}
            </div>
          </div>
          <div className="unified-name-field" data-main-section="name">{stringField('name', 'Название товара')}</div>
        </div>
        <div className="unified-header-actions"><Button disabled={busy} aria-expanded={sidePanel?.kind === 'history'} onClick={() => setSidePanel({ kind: 'history' })}><Clock3 size={16}/> История</Button></div>
      </div>
      <div className="unified-catalog-body" ref={bodyRef}>
        {error && !sidePanel && <p className="status-error" role="alert">{error}</p>}
        {optionsError && <p className="status-error">{optionsError}</p>}
        {lookupError && <p className="status-error">{lookupError} <Button disabled={saving} onClick={() => setRetry(n => n + 1)}>Повторить</Button></p>}
        {loading && <p role="status" className="muted">{item ? 'Обновляем данные WB и Ozon…' : 'Ищем связанные карточки…'}</p>}
        {layoutPending && <p role="status" className="muted">{layoutError ? 'Кратность пока не подтверждена.' : 'Уточняем кратность печати…'} {layoutError && <Button disabled={saving} onClick={() => setRetry(n => n + 1)}>Повторить</Button>}</p>}
        {!item && <section className="unified-compact-section"><div className="unified-grid two">
          <Field label="Базовый артикул WB" value={article} disabled={!!members.length || busy} onChange={event => changeArticle(event.target.value)}/>
          <div className="unified-link-field"><Link2 size={16}/><Field label="Артикул OZON" value={variantSku(baseSku, 'OZON')} readOnly/></div>
        </div></section>}
        {shopConflict && <div className="unified-shop-conflict" data-main-section="shop-correction"><p className="unified-warning"><AlertCircle size={16}/> У связанных карточек различаются магазины или магазин не указан. Перед созданием новой карточки маркетплейса уточните магазин товара.</p>
          <div className="unified-shop-corrections">{members.map(member => <div key={member.id}><span>{shopLabel(member)} · {member.sku}</span>{onOpenIndividual && <Button disabled={busy} onClick={() => safely(() => onOpenIndividual(member))}>Уточнить магазин</Button>}</div>)}</div></div>}
        {fillablesNotice(fillable.length + Number(fillCapacity) + fillNorms.length + Number(fillPhoto), busy || layoutPending, fillAgreed)}
        <section className="unified-compact-section" data-main-section="production">
          <h3><Printer size={18}/> Производство</h3>
          <div className="unified-operation-bar">
            <Button disabled={busy || layoutPending} aria-expanded={productionAction === 'sync'} onClick={() => setProductionAction(previous => previous === 'sync' ? null : 'sync')}><RefreshCw size={16}/> Синхронизация по участкам <ChevronDown size={14}/></Button>
            <Button disabled={busy || layoutPending} onClick={() => openParameters('similar')}><Copy size={16}/> Подтянуть данные</Button>
          </div>
          {productionAction === 'sync' && <div className="unified-section-details">
            {members.filter(member => member.store).map(member => <div key={member.id}><p className="muted">{shopLabel(member)}</p><CatalogDelivery id={member.id} importId={importId} revision={member.editRevision ?? 0} disabled={busy || dirty} expanded={true} onRoute={() => void reviewSaved(member)}/></div>)}
            {!members.some(member => member.store) && <p className="muted">Проверка доступна после сохранения карточки с магазином.</p>}
          </div>}
          <div className="unified-grid three">
            {stringField('printExtension', 'Расширение печати', [...new Set((options.printSections ?? []).map(section => section.extension))])}{choiceMachine()}{stringField('catalogDepartment', 'Участок печати')}
          </div>
          {!departmentEdited && (own(common, 'machine') || own(common, 'printExtension')) && <p className="muted help">{catalogSectionSuggestion(textValue('printExtension'), textValue('machine'), options.printSections ?? []).hint}</p>}
          <div className="unified-grid three">
            {stringField('size', 'Размер')}{stringField('sheetsPerUnit', 'Листов на изделие')}
            {preferredMultiplicity ? stringField(preferredMultiplicity, preferredMultiplicity === 'xeroxMultiplicity' ? 'Кратность Xerox' : 'Кратность рулонной печати') : <div className="unified-field"><span className="label">Кратность</span><Button disabled={busy} onClick={() => openParameters('multiplicity')}>Настроить кратность</Button></div>}
          </div>
          <div className="unified-section-actions">
            <div className="unified-print-folder">{stringField('printFolder', 'Папка печати')}</div>
            {options.routeReapply && members.some(member => member.store && member.machine) && <Button disabled={busy} aria-expanded={productionAction === 'route'} onClick={() => setProductionAction(previous => previous === 'route' ? null : 'route')}>Изменить задания Печати <ChevronDown size={14}/></Button>}
          </div>
          {productionAction === 'route' && <div className="unified-section-details actions">{members.filter(member => member.store && member.machine).map(member => <Button key={member.id} disabled={busy || dirty} onClick={() => void reviewSaved(member)}>{shopLabel(member)}</Button>)}{dirty && <p className="muted">Сначала сохраните изменения.</p>}</div>}
          {routeNotice && <p role="status">{routeNotice}</p>}
        </section>
        <section className="unified-compact-section" data-main-section="packaging"><h3><Package size={18}/> Упаковка</h3>{packageFields}</section>
        <section className="unified-compact-section" data-main-section="marketplaces">
          <h3><Link2 size={18}/> Маркетплейсы</h3>
          <div className="unified-market-pair">{visibleCards.map(miniCard)}</div>
          {!visibleCards.length && !loading && <p className="muted">Введите базовый артикул для добавления карточек WB и Ozon.</p>}
          <div className="unified-section-actions"><Button className="unified-more-button" disabled={busy} aria-expanded={sidePanel?.kind === 'parameters'} onClick={() => openParameters()}><SlidersHorizontal size={16}/> Все параметры <ChevronDown size={14}/></Button></div>
        </section>
      </div>
    </div>
    {sidePanel && <aside className="unified-side-panel" aria-label={sideTitle}>
      <div className="unified-side-header"><Button disabled={busy} onClick={() => setSidePanel(null)}><ArrowLeft size={16}/> К карточке</Button><h2>{sideTitle}</h2></div>
      <div className="unified-side-body" ref={sideBodyRef}>
        {error && <p className="status-error" role="alert">{error}</p>}
        {sidePanel.kind === 'parameters' && <>
          <section className="unified-compact-section"><h3><Package size={18}/> Товар</h3><div className="unified-grid two">{choiceType()}{stringField('category', 'Категория')}</div></section>
          <section className="unified-compact-section" data-parameter="multiplicity"><h3><Printer size={18}/> Кратность печати</h3><div className="unified-grid two">{stringField('rollMultiplicity', 'Кратность рулонной печати')}{stringField('xeroxMultiplicity', 'Кратность Xerox')}</div></section>
          <section className="unified-compact-section"><h3><SlidersHorizontal size={18}/> Нормы за смену</h3><div className="unified-grid three">{operations.map(operation => <div key={operation} className="unified-field"><Field label={operationLabels[operation]} type="number" min={0.01} step="any" value={normValue(operation) ?? ''} placeholder="По виду товара" hint={'Для новых записей: ' + (computed[operation] ?? '—') + ' шт./смену'} disabled={busy} onChange={event => setNorm(operation, event.target.value)}/>
            {!own(common.workNorms ?? {}, operation) && <FieldConflict label={operationLabels[operation]} values={normValues(operation)} onChoose={value => setNorm(operation, String(value ?? ''))} disabled={busy}/>}</div>)}</div></section>
          <section className="unified-compact-section"><h3><Link2 size={18}/> Связанные артикулы</h3>
            <div className="unified-market-pair">{visibleCards.map(card => <div key={card.key} className={'unified-market-card unified-market-' + card.product.market.toLowerCase()}><MarketHeader card={card} showShop={shopConflict} showArticle/>
              <Field label={'Связанные артикулы ' + card.product.market} hint="Через запятую" value={inputs[card.key]?.aliases ?? card.product.aliases.filter(alias => alias !== card.product.sku).join(', ')} disabled={busy} onChange={event => onInput(card.key, { aliases: event.target.value })}/>
              {card.product.market === 'WB' && <Field label="Дополнительные штрихкоды WB" hint="Через запятую" value={inputs[card.key]?.wbBarcodes ?? card.member?.wbExport?.barcodes.join(', ') ?? ''} disabled={busy} autoComplete="off" onChange={event => onInput(card.key, { wbBarcodes: event.target.value })}/>}
            </div>)}</div>
          </section>
          <section className="unified-compact-section" data-parameter="photo"><h3><ImagePlus size={18}/> Фото товара</h3>
            <Field label="Загрузить фото" type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={event => void uploadPhoto(event.target.files?.[0])}/>
            <div className="unified-label-line"><Field label="Ссылка на фото WB" value={photoLink} disabled={busy} onChange={event => setPhotoLink(event.target.value)}/><Button disabled={busy || !photoLink.trim()} onClick={() => void usePhotoLink()}>Подтянуть фото</Button></div>
            {uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? '').length > 1 && <FieldConflict label="Фото" values={uniqueValues(members, member => member.photoUrl ?? member.photo?.primary ?? '')} disabled={busy} onChoose={value => { setPhotoLink(value); if (isCatalogMedia(value) || photoAllowed(value)) setCommon(previous => ({ ...previous, photoUrl: value })); }} />}
          </section>
          <section className="unified-compact-section" data-parameter="similar"><Button disabled={busy} className="unified-section-toggle" aria-expanded={similarOpen} onClick={() => setSimilarOpen(previous => !previous)}><Copy size={18}/> Подтянуть данные похожих <ChevronDown size={14}/></Button>
            {similarOpen && <>
            <CatalogFamilyPicker sku={baseSku} market={templateCard?.market ?? 'WB'} store={templateCard?.store ?? shop} currentEntryId={templateCard?.id} disabled={busy} onApply={card => selectReference(card.id)}/>
            {reference && <div className="catalog-fill-hint"><strong>{reference.sku} · {shopLabel(reference)}</strong><Button disabled={busy} onClick={fillReference}>Заполнить пустые поля</Button><Button disabled={busy} onClick={() => setReference(undefined)}>Отмена подстановки</Button></div>}
            </>}
          </section>
        </>}
        {sidePanel.kind === 'label' && (selectedLabelCard ? <MemberLabel key={selectedLabelCard.key} card={selectedLabelCard} input={inputs[selectedLabelCard.key] ?? {}} pending={busy} importId={importId} showShop={shopConflict} onInput={patch => onInput(selectedLabelCard.key, patch)} onPrint={() => { if (selectedLabelCard.savedLabel) setPrinting(selectedLabelCard.savedLabel); }} onFill={() => focusMain(missingLabelFields(selectedLabelCard.product))} onError={setError} onWorking={setBusyLocal}/> : <p className="muted">Выберите этикетку в карточке.</p>)}
        {sidePanel.kind === 'history' && <div className="unified-history"><div className="unified-history-controls"><NativeSelect label="Изменения" value={historyFilter} onChange={event => setHistoryFilter(event.target.value)}><option value="all">Все изменения</option><option value="common">Общие данные</option><option value="WB">WB</option><option value="OZON">OZON</option></NativeSelect><Button disabled={busy} onClick={() => setHistoryRetry(n => n + 1)}><RefreshCw size={15}/> Обновить</Button></div>
          {history === null ? <p role="status">{readyFamily ? 'Загружаем историю…' : 'Сначала сохраните карточку.'}</p> : !currentHistory.length ? <p className="muted">Изменений через редактор пока нет.</p> : <div className="unified-history-table"><div className="unified-history-head"><span>Дата</span><span>Изменение</span><span>Маркетплейс</span><span>Было → Стало</span></div>
            {currentHistory.map((entry, index) => { const changes = historyChanges(entry); return <details key={entry.member.id + ':' + entry.after.editRevision + ':' + index} className="unified-history-row"><summary><span>{dateTime(entry.createdAt)} МСК</span><strong>{entry.before ? 'Карточка обновлена' : 'Товар добавлен'}</strong><span className={'unified-market-badge is-' + entry.member.market.toLowerCase()}>{entry.member.market}</span><span>{changes.map(change => change.label).join(' · ') || 'Данные карточки'}</span></summary>{changes.map(change => <div className="unified-history-change" key={change.field}><strong>{change.label}</strong><span>{displayHistoryValue(change.field, change.old)}</span><span>→</span><span>{displayHistoryValue(change.field, change.next)}</span></div>)}</details>; })}</div>}
        </div>}
      </div>
    </aside>}
    <div className="unified-catalog-footer"><span role="status">{loading ? 'Сверяем параметры…' : saving ? 'Сохраняем изменения…' : pendingGroup ? 'Выберите профиль нормы во всех параметрах' : layoutSaveBlocked ? 'Ожидаем кратность для сохранения параметров печати…' : !workspaceReady ? 'Подключаем рабочее пространство…' : dirty ? 'Есть несохранённые изменения' : 'Общие параметры заполняются один раз.'}</span><div className="actions"><Button disabled={saving} onClick={() => safely(onClose)}>Отмена</Button><Button primary disabled={busy || !!pendingGroup || !workspaceReady || loading || layoutSaveBlocked || !readyFamily || !dirty || !!lookupError} onClick={() => void save()}><Check size={17}/> Сохранить</Button></div></div>
    {printing && <LabelDialog catalogEntryId={printing.id} catalogImportId={importId} catalogProduct={printing}
      onClose={() => setPrinting(undefined)}
      onEditLabel={() => { setPrinting(undefined); openLabelEditor(encodeMember(printing)); }}
      onFillData={() => {
        const missing = missingLabelFields(printing);
        setPrinting(undefined);
        focusMain(missing);
      }}
      onGenerated={(file, product) => {
        onInput(encodeMember(printing), { label: { file, generatedFor: labelInputKey(product) } });
        setPrinting(undefined); openLabelEditor(encodeMember(printing));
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
