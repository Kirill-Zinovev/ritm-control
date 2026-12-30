import { ProductKindField, type GroupOptions } from "./ProductKindField";
import { CatalogDelivery } from './CatalogDelivery';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, Check, Copy, ImagePlus, Printer, Package, SlidersHorizontal, ChevronDown } from 'lucide-react';
import { catalogKey, photoAllowed, spreadsheetError } from '../shared/catalog';
import { catalogArticleForMarket, catalogFamilyKey, catalogMachineSection, catalogSectionSuggestion, emptyCatalogProduct, isCatalogMedia, productFields, type CatalogPrintSection, type ManagedDetail, type ManagedProduct } from '../shared/catalog-editor';
import type { PrintableLabel } from '../shared/labels';
import { effectiveWorkNorms } from '../shared/work-norm';
import { dateTime, operationLabels, type Operation } from '../shared/model';
import { Button, Dialog, Field, NativeSelect } from './ui';
import { ProductPhoto } from './ProductPhoto';
import { catalogRequest, fetchOfficeCatalogPhoto, type WithCatalogThumbnail } from './catalog-client';
import { useDirty, useDraftNavigation } from './DraftGuard';
import type { Workspace } from './useWorkspace';
import { LabelDialog } from './LabelDialog';
import { CatalogProductPreview, CatalogProductTitle } from './CatalogProductPreview';
import { CatalogLabelPreview, type LabelLookup } from './CatalogLabelPreview';
import { labelInputKey, missingLabelFields } from '../shared/product-label-fields';
import { CatalogChoiceField } from './CatalogChoiceField';
import { CatalogFamilyPicker } from './CatalogFamilyPicker';
import { automaticRoute, blockedReasons, validQuantity, CatalogRouteReview, type CatalogRouteConfirmation, type CatalogRoutePreview } from './CatalogRouteReview';
import { CatalogPrintingReport, type CatalogPrintingFeedback } from './CatalogPrintingReport';
import { printingCatalogDifferences, readPrintingCatalogReport } from '../shared/printing-catalog-report';

type HistoryItem = { before: ManagedProduct | null; after: ManagedProduct; createdAt: string };
type LabelDraft = { file: Blob; identity: string; generatedFor?: string };
type ReferenceCard = Pick<ManagedDetail, 'id' | 'market' | 'store' | 'name'>;
type FillHelp = {cards: ReferenceCard[]; capacities: number[]};
type RouteCheck = { key: string; preview?: CatalogRoutePreview; error?: string };
type RouteReview = { key: string; preview: Extract<CatalogRoutePreview, { status: 'ready' }>; createPair: boolean; version: number };
export type CatalogPrintingSave = { entryId: string; revision: number; product: ManagedProduct; feedback: CatalogPrintingFeedback };
const reusableFields = productFields.filter(([key]) => key !== 'barcode');
const productionTemplateFields = reusableFields.filter(([key]) => key !== 'name' && key !== 'category');
function templateValues(source: ManagedProduct) {
  return Object.fromEntries(reusableFields.flatMap(([key]) => {
    const value = source[key]?.trim();
    return value && !spreadsheetError(value) ? [[key,value]] : [];
  }));
}
const shopLabel = (card: ReferenceCard) => `${card.market} · ${card.store ? 'магазин '+card.store : 'магазин не указан'}`;
const editableAliases = (card: ManagedProduct) => card.aliases.filter(a=>a!==card.sku).join(', ');
const operations = ['cut','assembly','packing'] as const;
function savedMultiplicity(product: ManagedProduct, item: ManagedDetail | null, field: 'rollMultiplicity' | 'xeroxMultiplicity') {
  return product[field] === item?.[field] ? item?.storedLayoutMultiplicities?.[field] ?? product[field] : product[field];
}
function historyValue(product: ManagedProduct | null, key: keyof ManagedProduct) {
  if (key === 'workNorms') return Object.fromEntries(Object.entries(product?.workNorms ?? {}).filter(([, value]) => value != null));
  return product?.[key] ?? null;
}
async function uploadMedia(file: Blob) {
  const response = await fetch('/api/catalog/media', {
    method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' },
  });
  const data = await response.json() as { sha256: string; url: string; error?: string };
  if (!response.ok) throw Error(data.error || 'Файл не загрузился.');
  return data;
}

export function CatalogEditor({ item, initialDraft, importId, workspace:w, onClose, onSaved, onOpenExisting, normRequest, normFocus, printingSave, barcodeHandoff=false }: {
  item:WithCatalogThumbnail<ManagedDetail> | null; initialDraft?:ManagedProduct; importId:string; workspace:Workspace;
  onClose():void; onSaved(nextDraft?:ManagedProduct, workNotice?:{ text:string; pending:boolean }, printingNotice?:string, printingSave?:CatalogPrintingSave):void;
  printingSave?: CatalogPrintingSave;
  onOpenExisting?(entry: ManagedDetail): void;
  normRequest?: { workIds:string[]; article:string; market:string|null; store:string|null };
  normFocus?: "kind";
  barcodeHandoff?: boolean;
}) {
  const initial = item ?? initialDraft;
  const [edited,setProduct]=useState<ManagedProduct>(() => {
    if (!item) return initialDraft ? { ...initialDraft } : emptyCatalogProduct();
    const { thumbnailUrl: _thumbnailUrl, storedLayoutMultiplicities: _storedLayoutMultiplicities, ...editable } = item;
    return editable;
  });
  const [aliases,setAliases]=useState(item ? editableAliases(item) : '');
  const [capacity,setCapacity]=useState(initial?.unitsPerBox?.toString() || '');
  const [norms,setNorms]=useState<Record<Operation,string>>({cut:String(initial?.workNorms?.cut ?? ''),assembly:String(initial?.workNorms?.assembly ?? ''),packing:String(initial?.workNorms?.packing ?? '')});
  const [tab,setTab]=useState(printingSave || (item && item.store && !barcodeHandoff && normFocus !== 'kind') ? 'Производство' : 'Товар'),[error,setError]=useState(''),[uploading,setUploading]=useState('');
  const [focusField,setFocusField]=useState('');
  const [changed,setChanged]=useState(!!initialDraft),[history,setHistory]=useState<HistoryItem[]|null>(null);
  const [options,setOptions]=useState<GroupOptions & {machines:string[];packaging:string[];boxTypes:string[];printSections?:CatalogPrintSection[];routeReapply?:boolean}>({norms:[],machines:[],packaging:[],boxTypes:[]});
  const [departmentMode,setDepartmentMode] = useState<'saved'|'auto'|'manual'>('saved');
  // Keep the stored value intact until a route edit. Late option responses must respect manual input.
  const awaitingSections = departmentMode === 'auto' && !!edited.printExtension?.trim() && !options.printSections;
  const suggestion = awaitingSections ? {section:'', hint:'Проверяем расширение…'}
    : catalogSectionSuggestion(edited.printExtension ?? '', edited.machine, options.printSections ?? []);
  const autoSection = departmentMode === 'auto' && suggestion.section;
  const product = autoSection ? {...edited, catalogDepartment:autoSection} : edited;
  const [help,setHelp]=useState<{key:string;value:FillHelp}>();
  const [base,setBase]=useState<ManagedDetail>();
  const [productionReferenceOpen,setProductionReferenceOpen]=useState(false);
  const [productionApplied,setProductionApplied]=useState('');
  const [referenceLoading,setReferenceLoading]=useState('');
  const [printing,setPrinting]=useState(false);
  const [labelLookup, setLabelLookup] = useState<LabelLookup>({ state: item ? 'loading' : 'new' });
  const [labelRetry, setLabelRetry] = useState(0);
  const [labelDraft, setLabelDraft] = useState<LabelDraft>();
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [routeCheck, setRouteCheck] = useState<RouteCheck>();
  const [routeReview, setRouteReview] = useState<RouteReview>();
  const [savedRouteReview, setSavedRouteReview] = useState<Extract<CatalogRoutePreview, { status: 'ready' }>>();
  const [routeReapplyNotice, setRouteReapplyNotice] = useState('');
  const [checkingRoute, setCheckingRoute] = useState(false);
  const labelFile = useRef<HTMLInputElement>(null);
  const editorBody = useRef<HTMLDivElement>(null);
  const routeNotice = useRef<HTMLParagraphElement>(null);
  const saveStatusId = useId();
  const entryId = item?.id;
  const storeMissing = item?.store === '';
  const normalizedSku = catalogKey(product.sku);
  const appliesToWork = !!normRequest?.article && normRequest.market === product.market &&
    (!normRequest.store || normRequest.store === product.store) &&
    (normalizedSku === normRequest.article || item?.aliases.includes(normRequest.article) ||
      catalogArticleForMarket(normalizedSku, product.market) === catalogArticleForMarket(normRequest.article, product.market));
  const identityKey = JSON.stringify([product.market,product.store.trim(),normalizedSku]);
  const identityChanged = !!item && (normalizedSku !== item.sku || product.market !== item.market || product.store.trim() !== item.store);
  const thumbnailUrl = item && !identityChanged && product.photoId === item.photoId && product.photoUrl === item.photoUrl
    ? item.thumbnailUrl : undefined;
  const photoSource = product.photoUrl?.trim() ?? '';
  const newPhotoSource = photoSource !== item?.photoUrl?.trim() && photoAllowed(photoSource) ? photoSource : null;
  const photoPreview = <ProductPhoto importId={importId} id={product.photoId} sourceUrl={newPhotoSource ?? product.photoUrl}
    thumbnailUrl={thumbnailUrl} exactSource={newPhotoSource !== null} sku={product.sku}/>;
  const pairedMarket = product.market === 'OZON' ? 'WB' : 'OZON';
  const pairedName = pairedMarket === 'OZON' ? 'Ozon' : 'WB';
  const draftOutdated = !!labelDraft && (labelDraft.identity !== identityKey ||
    !!labelDraft.generatedFor && labelDraft.generatedFor !== labelInputKey(product));
  const [pendingGroup,setPendingGroup]=useState('');
  useDirty(changed || !!pendingGroup); const safely=useDraftNavigation();
  const busy=w.busy || !!uploading || generating || !!referenceLoading || checkingRoute;
  const routeMachine = product.machine;
  const routeExtension = product.printExtension ?? '';
  const routeSheets = product.sheetsPerUnit;
  const routeRoll = savedMultiplicity(product, item, 'rollMultiplicity');
  const routeXerox = savedMultiplicity(product, item, 'xeroxMultiplicity');
  const routeRevision = item?.editRevision ?? 0;
  const routeChanged = !!item && (catalogKey(routeMachine) !== catalogKey(item.machine) ||
    catalogKey(routeExtension) !== catalogKey(item.printExtension ?? ''));
  const canReviewRoute = routeChanged && !identityChanged;
  const canReapplyRoute = options.routeReapply && item && !storeMissing && !!item.machine.trim() && !identityChanged;
  const routeRequest = useMemo(() => canReviewRoute ? {
    id: entryId, expectedRevision: routeRevision,
    draft: { machine: routeMachine, printExtension: routeExtension, sheetsPerUnit: routeSheets, rollMultiplicity: routeRoll, xeroxMultiplicity: routeXerox },
  } : null, [entryId, canReviewRoute, routeRevision, routeMachine, routeExtension, routeSheets, routeRoll, routeXerox]);
  const routeKey = JSON.stringify(routeRequest);
  const currentRouteCheck = routeCheck?.key === routeKey ? routeCheck : undefined;
  const needsBarcode = !!initialDraft && (!product.barcode.trim() || spreadsheetError(product.barcode));
  useEffect(() => {
    if (!routeRequest || currentRouteCheck || checkingRoute || routeReview) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', routeRequest, controller.signal).then(preview => {
        if (!controller.signal.aborted) setRouteCheck({ key: routeKey, preview });
      }).catch(error => {
        if (!controller.signal.aborted) setRouteCheck({ key: routeKey, error: (error as Error).message });
      });
    }, 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [routeRequest, routeKey, currentRouteCheck, checkingRoute, routeReview]);
  function suggestDepartment() {
    setDepartmentMode(mode => mode === 'manual' ? mode : 'auto');
  }
  const set = <K extends keyof ManagedProduct>(key:K,value:ManagedProduct[K]) => {
    if (key === 'catalogDepartment') setDepartmentMode('manual');
    if (key === 'printExtension' || key === 'machine') suggestDepartment();
    setProduct(p=>({...p,[key]:value}));
    setChanged(true);
  };
  function changeMarket(market: ManagedProduct['market']) {
    setBase(undefined);
    const returning = item && market === item.market;
    setAliases(returning ? editableAliases(item) : '');
    setLabelDraft(undefined);
    setProduct(p => ({
      ...p, market,
      ...(item ? {
        sku: returning && p.sku === catalogArticleForMarket(item.sku, p.market) ? item.sku : catalogArticleForMarket(p.sku, market),
        barcode: returning ? item.barcode : '',
      } : {}),
    }));
    setChanged(true);
  }
  useEffect(() => { if (editorBody.current) editorBody.current.scrollTop = 0; }, [tab]);
  useEffect(() => {
    if (!focusField) return;
    const field = editorBody.current?.querySelector<HTMLElement>(`[data-label-input="${focusField}"]`);
    if (field) {
      const details = field.closest('details');
      if (details) details.open = true;
      field.focus();
      field.scrollIntoView({block:'nearest'});
    }
    setFocusField('');
  },[focusField,tab]);
  useEffect(()=>{
    const c = new AbortController();
    void catalogRequest<typeof options>('/api/catalog/options',undefined,c.signal)
      .then(data=>setOptions({...data,printSections:data.printSections ?? []}))
      .catch(()=>{if (!c.signal.aborted) setOptions(current=>({...current,printSections:[]}));});
    return ()=>c.abort();
  },[]);
  const sku = !item || identityChanged ? normalizedSku : '';
  const fillQuery = String(new URLSearchParams({market:product.market, sku, kind:product.kind.trim(), box:product.boxType.trim()}));
  useEffect(() => {
    if (!sku && !(product.kind.trim() && product.boxType.trim())) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void catalogRequest<FillHelp>(`/api/catalog/fill?${fillQuery}`,undefined,controller.signal)
        .then(value => {if(!controller.signal.aborted)setHelp({key:fillQuery,value});})
        .catch(() => {});
    }, 250);
    return () => {clearTimeout(timer);controller.abort();};
  }, [fillQuery,sku,product.kind,product.boxType]);
  const assistance = help?.key === fillQuery ? help.value : undefined;
  const duplicate = sku ? assistance?.cards.find(card => card.id!==entryId && card.market===product.market && card.store===product.store.trim()) : undefined;
  const references = !item && sku ? assistance?.cards.filter(card => card.store && card.id!==duplicate?.id) ?? [] : [];
  const unchanged = !!item && !changed && !appliesToWork;
  const saveStatus = uploading ? 'Загружаем файл…'
    : generating ? 'Генерируем этикетку…'
    : referenceLoading ? 'Открываем карточку…'
    : w.busy ? 'Сохраняем карточку…'
    : checkingRoute ? 'Проверяем поставки и запасы…'
    : awaitingSections ? 'Проверяем расширение печати…'
    : needsBarcode ? `Введите штрихкод ${product.market === 'OZON' ? 'Ozon' : 'WB'}.`
    : changed ? 'Есть несохранённые изменения'
    : unchanged ? 'Внесите изменения, чтобы сохранить карточку.' : '';
  const selectedBase = base && references.some(reference=>reference.id===base.id) ? base : undefined;
  const fillFields = reusableFields.filter(([key]) => {
    const value = selectedBase?.[key]?.trim() || '';
    return value && !spreadsheetError(value) && !product[key]?.trim() && !(key==='catalogDepartment' && departmentMode==='manual');
  });
  const fillPhoto = !product.photoUrl && !product.photoId ? selectedBase?.photoUrl || selectedBase?.photo?.primary : null;
  const productionBase = item ? base : undefined;
  const productionFill = productionBase ? productionTemplateFields.flatMap(([key,label]) => {
    const value = productionBase[key]?.trim();
    return value && !spreadsheetError(value) && !product[key]?.trim() && !(key==='catalogDepartment' && departmentMode==='manual')
      ? [{key,label,value}] : [];
  }) : [];
  const donorCapacity = productionBase?.unitsPerBox ?? 0;
  const fillCapacity = !!productionBase && !capacity.trim() && donorCapacity > 0 && Number.isSafeInteger(donorCapacity) &&
    (['kind','boxType','packaging'] as const).every(key => !product[key]?.trim() ||
      catalogKey(product[key]) === catalogKey(productionBase[key] ?? ''));
  async function loadReference(card:ReferenceCard, action:'open'|'preview'|'family') {
    setReferenceLoading(card.id);setError('');
    try {
      const params = new URLSearchParams({import:importId,id:card.id});
      const detail = await catalogRequest<ManagedDetail>(`/api/catalog/entry?${params}`);
      if (action==='open') onOpenExisting?.(detail);
      if (action==='preview') {setBase(detail);setProductionApplied('');}
      if (action==='family') {
        const values = templateValues(detail);
        if (departmentMode === 'manual') delete values.catalogDepartment;
        if (values.printExtension || values.machine) suggestDepartment();
        setProduct(current=>({...current,...values}));
        setCapacity(detail.unitsPerBox?.toString() || '');
        setNorms({cut:String(detail.workNorms?.cut ?? ''),assembly:String(detail.workNorms?.assembly ?? ''),packing:String(detail.workNorms?.packing ?? '')});
        setBase(undefined);
        setChanged(true);
      }
      return true;
    } catch (error) {setError((error as Error).message);return false;}
    finally {setReferenceLoading('');}
  }
  function applyReference() {
    if (!selectedBase) return;
    if (fillFields.some(([key])=>key==='machine' || key==='printExtension')) suggestDepartment();
    setProduct(current=>({...current,...Object.fromEntries(fillFields.map(([key])=>[key,selectedBase[key]])),
      ...(fillPhoto ? {photoUrl:fillPhoto} : {})}));
    setBase(undefined);
    setChanged(true);
  }
  function applyProductionReference() {
    if (!productionBase || (!productionFill.length && !fillCapacity)) return;
    const values = Object.fromEntries(productionFill.map(({key,value})=>[key,value]));
    if (!product.catalogDepartment?.trim() && (values.printExtension || values.machine)) suggestDepartment();
    setProduct(current=>({...current,...values}));
    if (fillCapacity) setCapacity(String(donorCapacity));
    setProductionApplied(productionBase.sku);
    setBase(undefined);
    setChanged(true);
  }
  useEffect(() => {
    if (!entryId) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ entry: entryId, catalogImport: importId });
    setLabelLookup({ state: 'loading' });
    void catalogRequest<{ items: PrintableLabel[] }>(`/api/labels?${params}`, undefined, controller.signal)
      .then(({ items: [label] }) => {
        if (!controller.signal.aborted) setLabelLookup(label ? { state: 'ready', label } : { state: 'error' });
      })
      .catch(() => { if (!controller.signal.aborted) setLabelLookup({ state: 'error' }); });
    return () => controller.abort();
  }, [entryId, importId, labelRetry]);
  useEffect(() => {
    if (!labelDraft) return;
    const url = URL.createObjectURL(labelDraft.file);
    setDraftUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [labelDraft]);
  useEffect(()=>{if(tab!=='История' || !item)return;const c=new AbortController();void catalogRequest<{items:HistoryItem[]}>(`/api/catalog/history?id=${encodeURIComponent(item.id)}`,undefined,c.signal).then(r=>setHistory(r.items)).catch(e=>{if(!c.signal.aborted)setError(e.message)});return()=>c.abort();},[tab,item]);
  const computed=useMemo(()=>effectiveWorkNorms({...product,editRevision:1,workNorms:Object.fromEntries(Object.entries(norms).map(([k,v])=>[k,v ? Number(v.replace(',','.')) : null]))},options.norms),[product,norms,options.norms]);
  async function uploadPhoto(file:File|undefined) {
    if(!file)return;setError('');setUploading('photo');
    try {
      if(file.size>8*1024*1024)throw Error('Максимальный размер изображения — 8 МБ.');
      set('photoUrl', (await uploadMedia(file)).url);
    } catch(e){setError((e as Error).message)} finally{setUploading('')}
  }
  async function stageLabel(file: File | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setError('Максимальный размер этикетки — 8 МБ.');
      return;
    }
    setError('');
    setUploading('label');
    try {
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      setLabelDraft({ file, identity: identityKey });
      setChanged(true);
    } catch {
      setError('Не удалось прочитать этикетку. Выберите изображение PNG, JPG или WebP.');
    } finally {
      setUploading('');
    }
  }
  async function generateLabel() {
    if (busy) return;
    setError('');
    setGenerating(true);
    try {
      const { generateProductLabel } = await import('./generate-product-label');
      const file = await generateProductLabel(product);
      setLabelDraft({ file, identity: identityKey, generatedFor: labelInputKey(product) });
      setChanged(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось сгенерировать этикетку.');
    } finally {
      setGenerating(false);
    }
  }
  async function save(createPair: boolean) {
    if (busy || pendingGroup || duplicate || needsBarcode || awaitingSections || (createPair ? initialDraft : unchanged)) return;
    setError('');
    if (draftOutdated) {
      setError('Данные товара изменились. Сгенерируйте этикетку заново или загрузите новый файл.');
      return;
    }
    if (routeRequest) {
      setRouteCheck(undefined);
      setCheckingRoute(true);
      try {
        const preview = await catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', routeRequest);
        setRouteCheck({ key: routeKey, preview });
        if (preview.status === 'ready' && preview.rows.length) {
          const confirmation = automaticRoute(preview);
          if (confirmation) {
            await saveProduct(createPair, confirmation, preview.rows);
            return;
          }
          setRouteReview({ key: routeKey, preview, createPair, version: 0 });
          return;
        }
        await saveProduct(createPair, preview.status === 'ready' ? { token: preview.token, choices: [] } : undefined);
      } catch (error) {
        setRouteCheck({ key: routeKey, error: (error as Error).message });
        setTab('Производство');
      } finally {
        setCheckingRoute(false);
      }
      return;
    }
    await saveProduct(createPair);
  }

  async function saveProduct(createPair: boolean, routeConfirmation?: CatalogRouteConfirmation,
    automaticRows: Extract<CatalogRoutePreview, {status:'ready'}>['rows'] = []) {
    try {
      const draft:ManagedProduct={...product,sku:normalizedSku,aliases:[normalizedSku,...aliases.split(/[,;\n]/).map(catalogKey).filter(Boolean)],unitsPerBox:capacity ? Number(capacity) : null,
        workNorms:Object.fromEntries(Object.entries(norms).map(([k,v])=>[k,v ? Number(v.replace(',','.')) : null]))};
      for (const field of ['rollMultiplicity', 'xeroxMultiplicity'] as const) {
        draft[field] = savedMultiplicity(draft, item, field);
      }
      if (identityChanged) draft.labelSha = null;
      if (newPhotoSource) {
        setUploading('photo');
        const file = await fetchOfficeCatalogPhoto(newPhotoSource);
        if (file) {
          const { url } = await uploadMedia(file);
          if (!isCatalogMedia(url)) throw new Error('Не удалось сохранить файл фотографии. Повторите попытку.');
          draft.photoUrl = url;
        }
      }
      if (labelDraft) {
        setUploading('label');
        draft.labelSha = (await uploadMedia(labelDraft.file)).sha256;
      }
      let savedEntryId = item?.id;
      let savedRevision = item?.editRevision ?? 0;
      let saved = false;
      let printingNotice: string | undefined;
      let savedPrinting: CatalogPrintingSave | undefined;
      if ((!createPair || !item || changed) && (!appliesToWork || changed || !item)) {
        const result = await w.command('catalog.save',{
          id:item?.id ?? null,create:!item,revision:item?.editRevision || 0,importId,product:draft,
          ...(barcodeHandoff ? { barcodeHandoff: true } : {}),
          ...(routeConfirmation ? { routeConfirmation } : {}),
        },'Карточка сохранена');
        savedEntryId = typeof result.entryId === 'string' ? result.entryId : savedEntryId;
        savedRevision = typeof result.revision === 'number' ? result.revision : savedRevision;
        saved = true;
        const status = result.printingCatalogSync;
        const changes = printingCatalogDifferences(item, draft);
        if (!createPair && savedEntryId && draft.store && !barcodeHandoff && !normRequest) {
          savedPrinting = {
            entryId: savedEntryId, revision: savedRevision, product: draft,
            feedback: { status: status === 'applied' || status === 'incomplete' ? status : 'pending', changes, article: draft.sku, report: readPrintingCatalogReport(result.printingCatalogReport) },
          };
          setTab('Производство');
          if (editorBody.current) editorBody.current.scrollTop = 0;
        } else if (status === 'pending') {
          printingNotice = 'Карточка сохранена. Печать ещё ждёт обновления размера и числа листов.';
        } else if (status === 'incomplete') {
          printingNotice = 'Карточка сохранена. Для обновления Печати заполните размер и число листов на изделие.';
        }
      }
      const skipped = automaticRows.filter(row => row.blocked);
      const routeMessage = skipped.map(row =>
        row.name + ' · ' + (row.fromMachine || row.from) + ' / ' + row.fromCode + ' → ' + draft.machine + ' / ' +
        draft.printExtension + ' — ' + (blockedReasons[row.blocked!] ?? 'Требуется проверка.')).join(' ');
      if (routeMessage) {
        printingNotice = [printingNotice, 'Карточка сохранена. Оставлены без изменения: ' + routeMessage].filter(Boolean).join(' ');
        if (savedPrinting) savedPrinting.feedback.routeWarning = routeMessage;
      }
      setChanged(false);
      let workNotice: { text:string; pending:boolean } | undefined;
      if (!createPair && appliesToWork && normRequest && savedEntryId) {
        try {
          const result = await w.command('catalog.applyWorkNorms', {
            entryId: savedEntryId, revision: savedRevision, workIds: normRequest.workIds,
          }, 'КЭФ обновлён');
          workNotice = { text: `КЭФ обновлён · записей ${result.repaired}`, pending: false };
        } catch (error) {
          if (!saved) throw error;
          workNotice = { text: `Карточка сохранена. КЭФ ждёт проверки. ${(error as Error).message}`, pending: true };
        }
      }
      if (automaticRows.length && !workNotice && !printingNotice) {
        workNotice = { pending: false, text: 'Карточка сохранена. Заданий передано на обновление без изменения тиража: ' + automaticRows.length + '.' };
      }
      onSaved(createPair ? {
        ...emptyCatalogProduct(),...templateValues(draft),market:pairedMarket,store:draft.store,
        sku:catalogArticleForMarket(draft.sku,pairedMarket),
        unitsPerBox:draft.unitsPerBox,workNorms:draft.workNorms,
        photoUrl:draft.photoUrl ?? item?.photo?.primary ?? null,
      } : undefined, workNotice, printingNotice, savedPrinting);
    } catch (failure) {
      const message = (failure as Error).message;
      setError(message);
      if (routeRequest && message.startsWith('Список заданий изменился.')) {
        setCheckingRoute(true);
        try {
          const preview = await catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', routeRequest);
          setRouteCheck({ key: routeKey, preview });
          setRouteReview(current => preview.status === 'ready' && preview.rows.length ? {
            key: routeKey, preview, createPair, version: (current?.version ?? 0) + 1,
          } : undefined);
        } catch (error) {
          setRouteReview(undefined);
          setRouteCheck({ key: routeKey, error: (error as Error).message });
          setError('');
          setTab('Производство');
        } finally {
          setCheckingRoute(false);
        }
      }
    } finally {setUploading('')}
  }
  async function reviewSavedRoute() {
    if (!item || busy || changed) return;
    setCheckingRoute(true);
    setRouteReapplyNotice('');
    setError('');
    try {
      const preview = await catalogRequest<CatalogRoutePreview>('/api/catalog/route-preview', {
        id: item.id, expectedRevision: item.editRevision ?? 0, reapply: true,
      });
      if (preview.status === 'unavailable') throw new Error('Проверка заданий сейчас недоступна.');
      if (preview.rows.length) setSavedRouteReview(preview);
      else setRouteReapplyNotice('Активных заданий по этой карточке нет.');
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setCheckingRoute(false);
    }
  }
  async function applySavedRoute(choices: CatalogRouteConfirmation['choices']) {
    if (!item || !savedRouteReview || busy) return;
    setCheckingRoute(true);
    setError('');
    try {
      const receipt = await catalogRequest<{ status: 'submitted'; count: number }>('/api/catalog/route-reapply', {
        id: item.id, expectedRevision: item.editRevision ?? 0, token: savedRouteReview.token, choices,
      });
      if (receipt.status !== 'submitted') throw new Error('Печать не подтвердила приём изменений.');
      setSavedRouteReview(undefined);
      setRouteReapplyNotice(`Изменения отправлены. Заданий к обновлению — ${receipt.count}.`);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setCheckingRoute(false);
    }
  }
  const changedFields=(h:HistoryItem)=>[{key:'sku',label:'Артикул'},{key:'market',label:'Маркетплейс'},{key:'store',label:'Магазин'},...productFields.map(([k,label])=>({key:k,label})),{key:'unitsPerBox',label:'Вместимость'},{key:'photoUrl',label:'Фото'},{key:'labelSha',label:'Этикетка'},{key:'aliases',label:'Связанные артикулы'},{key:'workNorms',label:'Нормы'}]
    .filter(({key})=>JSON.stringify(historyValue(h.before,key as keyof ManagedProduct))!==JSON.stringify(historyValue(h.after,key as keyof ManagedProduct)));
  const marketName = product.market === 'OZON' ? 'Ozon' : 'WB';
  const labelFields = missingLabelFields(product);
  const firstLabelField = labelFields[0]?.startsWith('упаковка') ? 'упаковка' : labelFields[0];
  const labelPreview = (compact: boolean) => <CatalogLabelPreview compact={compact}
    lookup={identityChanged ? {state:'new'} : labelLookup} draftUrl={draftUrl} draftOutdated={draftOutdated} busy={busy} generating={generating}
    market={marketName} missingFields={labelFields}
    onFill={firstLabelField ? () => {setTab('Товар');setFocusField(firstLabelField);} : undefined}
    barcodeField={<Field label="Штрихкод" placeholder={`Введите штрихкод ${marketName}`}
      value={product.barcode} required={!!initialDraft} disabled={busy} autoComplete="off" spellCheck={false} data-label-input="штрихкод"
      onChange={e => set('barcode',e.target.value)}/>}
    onGenerate={() => void generateLabel()} onPrint={() => setPrinting(true)} onRetry={() => setLabelRetry(n => n + 1)}
    onUpload={() => labelFile.current?.click()}/>;
  const kicker = item ? `${item.sku} · ${item.market} · ${item.store ? `Магазин ${item.store}` : 'Магазин не указан'}`
    : initialDraft ? `Черновик ${marketName}` : 'Справочник RITM Сборка';
  const choiceLists = {machine:options.machines,packaging:options.packaging,boxType:options.boxTypes,
    printExtension:options.printSections?.map(rule=>rule.extension) ?? []};
  const kindField = <ProductKindField kind={product.kind} packaging={product.packaging} options={options}
    pending={pendingGroup} setPending={setPendingGroup} disabled={busy} onChange={v=>set('kind',v)}/>;
  function choice(field:keyof typeof choiceLists,label:string) {
    return <CatalogChoiceField label={label} value={product[field] ?? ''} disabled={busy}
      inputTag={field==='packaging'?'упаковка':undefined}
      options={choiceLists[field] ?? []} onChange={value=>set(field,value)}/>;
  }
  const xerox = catalogKey(product.machine) === 'XEROX';
  function productionInput(key:'catalogDepartment'|'printFolder'|'size'|'sheetsPerUnit'|'rollMultiplicity'|'xeroxMultiplicity', label:string) {
    return <Field label={label} value={product[key] ?? ''} disabled={busy}
      hint={key==='catalogDepartment' && departmentMode==='auto' ? suggestion.hint : undefined}
      onChange={e=>set(key,e.target.value)}/>;
  }
  const section = catalogMachineSection(product.machine);
  const storeField = <NativeSelect label="Магазин" required data-label-input="номер магазина" value={product.store} disabled={busy}
    onChange={e=>{setBase(undefined);set('store',e.target.value);}}>
    {storeMissing && <option value="" disabled>Выберите магазин</option>}
    {product.store && !['1','2'].includes(product.store) && <option value={product.store}>Магазин {product.store}</option>}
    <option value="1">Магазин 1</option><option value="2">Магазин 2</option>
  </NativeSelect>;
  const identity = <details className="catalog-identity" open={!item}><summary>Артикул и магазин</summary>
    <div className="catalog-edit-grid">
      <Field label="Артикул" required value={product.sku} data-label-input="артикул" disabled={busy} onChange={e=>{setBase(undefined);set('sku',e.target.value);}}/>
      <NativeSelect label="Маркетплейс" value={product.market} disabled={!!initialDraft||busy}
        onChange={e=>changeMarket(e.target.value as ManagedProduct['market'])}><option>OZON</option><option>WB</option></NativeSelect>
      {!storeMissing && storeField}
    </div>
    {!duplicate && references.length>0 && <div className="catalog-fill-hint">
      {selectedBase ? <>
        <strong>{selectedBase.name || selectedBase.sku} · {shopLabel(selectedBase)}</strong>
        <p>{fillFields.length || fillPhoto ? [...fillFields.map(([,label])=>label),...(fillPhoto?['Фото']:[])].join(' · ') : 'Подходящие поля уже заполнены.'}</p>
        <div className="catalog-fill-actions">
          <Button disabled={busy || (!fillFields.length&&!fillPhoto)} onClick={applyReference}>Заполнить пустые поля</Button>
          <Button disabled={busy} onClick={()=>setBase(undefined)}>Назад</Button>
        </div>
      </> : <>
        <strong>Взять за основу</strong>
        <div className="catalog-fill-actions">{references.map(card=><Button key={card.id} disabled={busy} onClick={()=>void loadReference(card,'preview')}>
          {shopLabel(card)}{referenceLoading===card.id ? ' · Открываем…' : ''}
        </Button>)}</div>
      </>}
    </div>}
    {!item && !duplicate && <CatalogFamilyPicker key={catalogFamilyKey(sku)} sku={sku} market={product.market} store={product.store.trim()}
      disabled={busy} onApply={card=>loadReference(card,'family')}/>}
    {item && product.market!==item.market && <p className="muted help">Укажите штрихкод для {marketName} в блоке «Этикетка товара».</p>}
  </details>;
  const capacityChoices = assistance?.capacities ?? [];
  const capacityHint = capacityChoices.length>0 && <div className="catalog-fill-hint">
    <strong>{capacityChoices.length===1 ? 'Вместимость по справочнику' : 'Для этого товара и короба есть разные варианты'}</strong>
    <div className="catalog-fill-actions">
      {capacityChoices.map(quantity=><Button key={quantity} disabled={busy || capacity===String(quantity)}
        onClick={()=>{setCapacity(String(quantity));setChanged(true);}}>
        {capacityChoices.length===1 && capacity!==String(quantity) ? 'Подставить ' : ''}{quantity} шт.
      </Button>)}
    </div>
  </div>;
  const normsHint = product.kind.trim() && <p className="muted help" aria-live="polite">
    {operations.map(op=>`${operationLabels[op]}: ${computed[op] ?? '—'}`).join(' · ')} шт./смену
  </p>;
  const review = routeReview?.key === routeKey ? routeReview : undefined;
  function backToProduction() {
    setRouteReview(undefined);
    setSavedRouteReview(undefined);
    setError('');
    setTab('Производство');
    window.requestAnimationFrame(() => routeNotice.current?.focus());
  }
  const routePreview = currentRouteCheck?.preview;
  const affected = routePreview?.status === 'ready' ? routePreview.rows : [];
  const routeSummary = identityChanged ? 'Для переноса заданий сначала сохраните изменения артикула, маркетплейса или магазина отдельно.'
    : !currentRouteCheck ? 'Станок или код печати изменён. Проверяем поставки и запасы…'
    : currentRouteCheck.error ? currentRouteCheck.error
    : routePreview?.status === 'unavailable' ? 'Проверка переноса доступна в РИТМ, подключённом к Печати.'
    : affected.length ? affected.some(row => !row.blocked && !validQuantity(row, row.quantity))
      ? 'Нужна проверка кратности. При сохранении откроется список заданий.'
      : `При сохранении автоматически обновятся доступные задания без изменения тиража: ${affected.filter(row => !row.blocked).length}.`
    : 'Активных заданий, которых коснётся изменение, нет.';
  if (savedRouteReview && item) return <Dialog title="Изменить задания Печати" kicker={kicker} className="catalog-editor" busy={busy} onClose={backToProduction}>
    <CatalogRouteReview key={savedRouteReview.token} rows={savedRouteReview.rows} busy={busy} error={error}
      savedRoute={{ machine: item.machine, extension: item.printExtension ?? '' }}
      onBack={backToProduction} onConfirm={choices => void applySavedRoute(choices)}/>
  </Dialog>;
  if (review) return <Dialog title="Перенос заданий" kicker={kicker} className="catalog-editor" busy={busy} onClose={backToProduction}>
    <CatalogRouteReview key={`${review.preview.token}:${review.version}`} rows={review.preview.rows} busy={busy} error={error}
      onBack={backToProduction} onConfirm={choices => {
        setError('');
        void saveProduct(review.createPair, { token: review.preview.token, choices });
      }}/>
  </Dialog>;
  return <Dialog title={item ? 'Карточка товара' : 'Новый товар'} className="catalog-editor catalog-product-dialog" busy={busy} onClose={()=>safely(onClose)}>
    <CatalogProductPreview barcode={product.barcode} lookup={identityChanged ? {state:'new'} : labelLookup}
      draft={!!draftUrl} outdated={draftOutdated} openMedia={()=>setTab('Фото и этикетка')}>
      {photoPreview}
    </CatalogProductPreview>
    <form onSubmit={event => {event.preventDefault(); void save(false);}}>
      <CatalogProductTitle product={product}/>
      {item?.wbExport && <p className="muted">Выгрузка с WB</p>}
      <input ref={labelFile} type="file" accept="image/png,image/jpeg,image/webp" aria-label="Загрузить этикетку" hidden disabled={busy}
        onChange={e=>{void stageLabel(e.target.files?.[0]);e.currentTarget.value='';}}/>
      <div className="catalog-editor-tabs" role="tablist" aria-label="Разделы карточки">{['Товар','Производство','Фото и этикетка',...(item?['История']:[])].map(t=><button key={t} type="button" role="tab" aria-selected={tab===t} className={tab===t?'active':''} onClick={()=>setTab(t)}>{t}</button>)}</div>
      <div className="catalog-editor-body" ref={editorBody}>
        {error && <p className="status-error" role="alert">{error}</p>}
        {tab==='Товар' && <>
          {!item && identity}
          {item && <>
            {storeMissing && storeField}
            <section className="catalog-media-card catalog-label-overview">{labelPreview(true)}</section>
          </>}
          <section className="catalog-quick-fields">
            <h3>Упаковка</h3>
            {choice('packaging','Вид упаковки')}
            {choice('machine','Станок')}
            {section && <p className="muted help" aria-live="polite">Участок · {section}</p>}
            {catalogKey(product.machine)==='XEROX' && <div className="catalog-edit-grid">
              <Field label="Листов на изделие" type="number" min={1} step={1} value={product.sheetsPerUnit}
                disabled={busy} onChange={e=>set('sheetsPerUnit',e.target.value)}/>
              <Field label="Кратность Xerox" type="number" min={1} step={1} value={product.xeroxMultiplicity}
                disabled={busy} onChange={e=>set('xeroxMultiplicity',e.target.value)}/>
            </div>}
            <h3 className="catalog-box-heading">В коробке</h3>
            <div className="catalog-edit-grid">
              <Field label="Количество, шт." type="number" min={1} step={1} value={capacity} disabled={busy}
                onChange={e=>{setCapacity(e.target.value);setChanged(true)}}/>
              {choice('boxType','Тип короба')}
            </div>
          </section>
          <Field label="Название товара" data-label-input="название товара" required={!storeMissing || !!item?.name} value={product.name} disabled={busy} onChange={e=>set('name',e.target.value)}/>
          {kindField}
          {normsHint}
          {capacityHint}
          {item && identity}
          {!item && <section className="catalog-media-card catalog-label-overview">{labelPreview(true)}</section>}
          <Field label="Связанные артикулы" value={aliases} disabled={busy} hint="Через запятую. Например, артикул без суффикса (OZ)." onChange={e=>{setAliases(e.target.value);setChanged(true)}}/>
          <Field label="Категория" value={product.category} disabled={busy} onChange={e=>set('category',e.target.value)}/>
          {!initialDraft && <Button className={`catalog-pair-create is-${pairedMarket.toLowerCase()}`} type="button"
            onClick={event => {if (event.currentTarget.form?.reportValidity()) void save(true);}}
            disabled={busy || !!pendingGroup || !!duplicate || awaitingSections || !product.sku.trim() || !product.name.trim() || !product.store.trim()}>
            <Plus size={16} aria-hidden="true"/>Создать карточку артикула для {pairedName}
          </Button>}
        </>}
        {tab==='Производство' && <>
          {printingSave?.feedback.routeWarning && <p role="alert" className="catalog-route-message is-warning">Оставлены без изменения: {printingSave.feedback.routeWarning}</p>}
          {item && item.store && !barcodeHandoff && <CatalogDelivery key={JSON.stringify([item.id,routeRevision,routeReapplyNotice,printingSave?.revision])}
            id={item.id} importId={importId} revision={routeRevision} disabled={busy||changed}
            expanded={!!printingSave||!!routeReapplyNotice} onRoute={()=>void reviewSavedRoute()}/>}
          {!!printingSave?.feedback.changes.length && <CatalogPrintingReport key={printingSave.revision} feedback={printingSave.feedback}/>}
          {item && <details className="catalog-norm-panel" open={productionReferenceOpen}
            onToggle={event=>setProductionReferenceOpen(event.currentTarget.open)}>
            <summary><Copy size={18} aria-hidden="true"/>Подтянуть данные похожих<ChevronDown size={18} aria-hidden="true"/></summary>
            {productionReferenceOpen && <>
              <CatalogFamilyPicker key={catalogFamilyKey(normalizedSku)} sku={normalizedSku} market={product.market} store={product.store.trim()}
                currentEntryId={item.id} disabled={busy} onApply={card=>loadReference(card,'preview')}/>
              {productionBase && <div className="catalog-fill-hint">
                <strong>{productionBase.sku} · {shopLabel(productionBase)}</strong>
                <p>{productionFill.length || fillCapacity ? [
                  ...productionFill.map(({label,value})=>`${label} — ${value}`),
                  ...(fillCapacity ? [`Вместимость короба — ${donorCapacity} шт.`] : []),
                ].join(' · ') : 'Подходящие поля уже заполнены.'}</p>
                <div className="catalog-fill-actions">
                  <Button disabled={busy || (!productionFill.length && !fillCapacity)} onClick={applyProductionReference}>Заполнить пустые поля</Button>
                  <Button disabled={busy} onClick={()=>setBase(undefined)}>Отмена подстановки</Button>
                </div>
              </div>}
              {productionApplied && <p role="status">Подставлены данные из <b>{productionApplied}</b>.</p>}
            </>}
          </details>}
          {routeChanged && <div className={`catalog-route-message${currentRouteCheck?.error ? ' is-warning' : ''}`}>
            <p role="status" tabIndex={-1} ref={routeNotice}>{routeSummary}</p>
            {affected.filter(row => row.blocked).map(row => <p key={row.id} className="catalog-route-message is-warning">
              {row.name} · {row.fromMachine || row.from} / {row.fromCode} → {routeMachine} / {routeExtension}. Без переноса. {blockedReasons[row.blocked!] ?? 'Требуется проверка.'}
            </p>)}
            {currentRouteCheck?.error && <Button disabled={busy} onClick={() => setRouteCheck(undefined)}>Повторить проверку</Button>}
          </div>}
          <section className="catalog-production">
            <h3><Printer size={21}/>Печать</h3>
            <div className="catalog-production-grid">
              {choice('printExtension','Расширение печати')}
              {choice('machine','Станок')}
              {productionInput('catalogDepartment','Участок печати')}
            </div>
            <div className="catalog-production-grid is-four">
              {productionInput('printFolder','Папка печати')}
              {productionInput('size','Размер')}
              {productionInput('sheetsPerUnit','Листов на изделие')}
              {xerox ? productionInput('xeroxMultiplicity','Кратность Xerox') : productionInput('rollMultiplicity','Кратность рулонной печати')}
            </div>
            {canReapplyRoute && <div className="catalog-route-message">
              <Button disabled={busy || changed} onClick={() => void reviewSavedRoute()}>Изменить задания Печати</Button>
              {changed && <p>Сначала сохраните изменения в карточке.</p>}
              {routeReapplyNotice && <p role="status">{routeReapplyNotice}</p>}
            </div>}
          </section>
          <section className="catalog-production">
            <h3><Package size={21}/>Упаковка</h3>
            <div className="catalog-production-grid">
              {choice('packaging','Вид упаковки')}
              {choice('boxType','Тип короба')}
              <Field label="Вместимость короба, шт." type="number" min={1} step={1} value={capacity} disabled={busy}
                onChange={e=>{setCapacity(e.target.value);setChanged(true)}}/>
            </div>
            {capacityHint}
          </section>
          <details className="catalog-norm-panel" open={appliesToWork || undefined}>
            <summary><SlidersHorizontal size={18}/>Нормы за смену<ChevronDown size={18}/></summary>
            <div className="catalog-edit-grid">
              {kindField}
              {xerox ? productionInput('rollMultiplicity','Кратность рулонной печати') : productionInput('xeroxMultiplicity','Кратность Xerox')}
            </div>
            <p>Готовых изделий за смену. Пустое поле берёт норму выбранного вида товара.</p>
            {appliesToWork && <p role="status">Подтвердите норму для выбранных операций из отчёта.</p>}
            <div className="catalog-edit-grid">{(['cut','assembly','packing'] as const).map(op=><Field key={op} label={operationLabels[op]} type="number" min={0.01} step="any" value={norms[op]} disabled={busy} placeholder="По виду товара" hint={`Для новых записей: ${computed[op] ?? 'норма не задана'}${computed[op] ? ' шт./смену' : ''}`} onChange={e=>{setNorms(n=>({...n,[op]:e.target.value}));setChanged(true)}}/>)}</div>
          </details>
          {capacity !== String(item?.unitsPerBox ?? '') && <p className="muted help">Вместимость пересчитывается в коробах, ещё не выбранных на отгрузку. Количество товара не меняется.</p>}
        </>}
        {tab==='Фото и этикетка' && <div className="catalog-media-grid">
          <section className="catalog-media-card"><h3><ImagePlus size={18}/>Фото товара</h3><div className="catalog-media-preview">{photoPreview}</div>
            <Field label="Загрузить фото" type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={e=>void uploadPhoto(e.target.files?.[0])}/>
            <Field label="Ссылка на фото WB" value={product.photoUrl?.startsWith('https:')?product.photoUrl:''} disabled={busy} onChange={e=>set('photoUrl',e.target.value)}/>
          </section>
          <section className="catalog-media-card">{labelPreview(false)}
            <p className="muted help">PNG, JPG или WebP до 8 МБ. Размер этикетки при генерации — 58 × 40 мм.</p>
          </section>
        </div>}
        {tab==='История' && (history===null ? <p>Загружаем историю…</p>:history.length ? <div className="catalog-edit-history">{history.map(h=><article key={h.after.editRevision}><strong>{h.before?'Карточка обновлена':'Товар добавлен'}</strong><time>{dateTime(h.createdAt)} МСК</time><p>{changedFields(h).map(f=>f.label).join(' · ')}</p><details><summary>Что изменилось</summary>{changedFields(h).map(({key,label})=><p key={key}><b>{label}: </b>{['photoUrl','labelSha'].includes(key)?'Файл обновлён':`${JSON.stringify(h.before?.[key as keyof ManagedProduct] ?? '—')} → ${JSON.stringify(h.after[key as keyof ManagedProduct] ?? '—')}`}</p>)}</details></article>)}</div>:<p className="muted">Изменений через редактор пока нет. Исходная карточка сохранена.</p>)}
      </div>
      <div className="catalog-editor-footer">
        {duplicate ? (
          <section className="catalog-fill-hint catalog-save-conflict">
            <strong id={saveStatusId} role="status">Такая карточка уже есть · {shopLabel(duplicate)}</strong>
            {onOpenExisting && <Button disabled={busy} onClick={()=>safely(()=>void loadReference(duplicate,'open'))}>Открыть карточку</Button>}
          </section>
        ) : <span id={saveStatusId} aria-live="polite">{saveStatus}</span>}
        <div>
          <Button disabled={busy} onClick={()=>safely(onClose)}>Отмена</Button>
          <Button primary type="submit" aria-describedby={saveStatusId} disabled={busy || !!pendingGroup || !!duplicate || needsBarcode || unchanged || awaitingSections}>
            {item ? <Check size={18}/> : <Plus size={16}/>} {w.busy ? 'Сохраняем…' : appliesToWork ? (changed ? 'Сохранить и подтянуть КЭФ' : 'Подтянуть КЭФ') : item ? 'Сохранить изменения' : 'Добавить товар'}
          </Button>
        </div>
      </div>
    </form>
    {printing && item && <LabelDialog catalogEntryId={item.id} catalogImportId={importId} onClose={()=>setPrinting(false)}/>}
  </Dialog>;
}
