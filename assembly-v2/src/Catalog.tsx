import { watchChanges } from "./changeHints";
import { invalidateFamilies } from "./catalog-page-cache";
import { useCatalogRefresh } from "./useCatalogRefresh";
import { cancelUnusedCatalogPage, catalogSearchInput, invalidateCatalogPages, observeCatalogRevision, readCatalogPage, requestCatalogPage, requestCatalogFamily } from "./catalog-page-cache";
import { Plus, Upload, X } from "lucide-react";
import { CatalogResults, catalogNewExpiryDelay, useCatalogLayout } from "./CatalogResults";
import { CatalogEditor, type CatalogPrintingSave } from "./CatalogEditor";
import { UnifiedCatalogEditor } from "./UnifiedCatalogEditor";
import { catalogBaseSku, type CatalogGroupedPage, type CatalogGroupedListItem } from "../shared/catalog-family";
import { CatalogWbPhotos } from "./CatalogWbPhotos";
import { useAccess } from "./Access";
import { catalogKey, missingPrintExtension } from "../shared/catalog";
import {
  catalogArticleForMarket, catalogHandoffBarcode, catalogHandoffStore, emptyCatalogProduct,
  type CatalogHandoffLookup, type ManagedDetail, type ManagedProduct,
} from "../shared/catalog-editor";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ComponentProps } from "react";
import type {
  CatalogBundle,
  CatalogDetail,
  CatalogListItem,
} from "../shared/catalog";
import { dateTime, number } from "../shared/model";
import {
  Button,
  Dialog,
  Empty,
  Field,
  NativeSelect,
  Pagination,
  Search,
} from "./ui";
import {
  catalogPhotoUrl,
  catalogRequest,
  uploadCatalog,
  type WithCatalogThumbnail,
} from "./catalog-client";
import { useDirty, useDraftNavigation } from "./DraftGuard";
import type { Workspace } from "./useWorkspace";
import "./catalog.css";
import { ProductPhoto } from "./ProductPhoto";

type DisplayCatalogPage = Omit<CatalogGroupedPage, "items"> & { items: WithCatalogThumbnail<CatalogGroupedListItem>[] };
type DisplayCatalogDetail = WithCatalogThumbnail<ManagedDetail>;
type NormRepair = NonNullable<ComponentProps<typeof CatalogEditor>["normRequest"]>;

const cardCountRules = new Intl.PluralRules("ru-RU");
function cardCount(total: number) {
  const form = cardCountRules.select(total);
  return number(total) + " " + (form === "one" ? "артикул" : form === "few" ? "артикула" : "артикулов");
}

const labels: Record<string, string> = {
  article: "Артикул",
  alias: "Связанный артикул",
  barcode: "Штрихкод",
  ozonBarcode: "Штрихкод OZON",
  name: "Название",
  kind: "Вид",
  category: "Вид товара",
  printFolder: "Папка печати",
  department: "Кто печатает",
  sheetsPerUnit: "Кол-во листов",
  size: "Размер",
  packaging: "Упаковка",
  machine: "Станок",
  boxType: "Тип короба",
  unitsPerBoxNumber: "Кол-во вида",
  unitsPerBoxText: "В коробке",
  rollMultiplicity: "Кратность рулонная",
  xeroxMultiplicity: "Кратность Xerox",
  photo: "Фото",
  store: "Магазин",
};
export function Catalog({ workspace: w }: { workspace: Workspace }) {
  const access = useAccess();
  const owner = access === "owner";
  const [initial] = useState(() => new URLSearchParams(location.search));
  const handoffBarcode = initial.get("catalog_barcode");
  const handoffMarket = initial.get("catalog_market");
  const handoffArticle = initial.get("catalog_article") ?? "";
  const handoffStore = initial.get("catalog_store") ?? "";
  const supportedHandoff = (handoffMarket === "WB" || handoffMarket === "OZON") &&
    catalogHandoffBarcode(handoffBarcode, handoffMarket) &&
    handoffArticle.length <= 300 && !/[\x00-\x1f\x7f]/.test(handoffArticle);
  const [showHandoff, setShowHandoff] = useState(handoffBarcode !== null);
  const [selectedHandoffStore, setSelectedHandoffStore] = useState(
    catalogHandoffStore(handoffStore) ? handoffStore : "");
  const [handoffError, setHandoffError] = useState("");
  const repairWorkIds = (initial.get("catalog_norm_work") ?? "").split(",")
    .filter(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)).slice(0, 50);
  const initialNormRequest = initial.get("catalog_open") === "1" && repairWorkIds.length ? {
    workIds: repairWorkIds, article: catalogKey(initial.get("catalog_q") ?? ""),
    market: initial.get("catalog_market"), store: initial.get("catalog_store"),
  } : undefined;
  const [query, setQuery] = useState(initial.get("catalog_q") ?? "");
  const [market, setMarket] = useState(initial.get("catalog_market") ?? "");
  const [store, setStore] = useState(initial.get("catalog_store") ?? "");
  const [machine, setMachine] = useState(initial.get("catalog_machine") ?? "");
  const [printExtension, setPrintExtension] = useState(initial.get("catalog_printExtension") ?? "");
  const [review, setReview] = useState(initial.get("catalog_review") === "1");
  const [missingLabel, setMissingLabel] = useState(initial.get("catalog_missingLabel") === "1");
  const [newOnly, setNewOnly] = useState(initial.get("catalog_newOnly") === "1");
  const [page, setPage] = useState(Number(initial.get("catalog_page")) || 0);
  const { query: requestQuery, delayMs: searchDelayMs } = catalogSearchInput(query);
  const params = new URLSearchParams({ q: requestQuery, market, store, machine, printExtension,
    review: review ? "1" : "", missingLabel: missingLabel ? "1" : "", newOnly: newOnly ? "1" : "", page: String(page) });
  const pageUrl = `/api/catalog?grouped=1&${params}`;
  const [data, setData] = useState<DisplayCatalogPage | null>(() => readCatalogPage(pageUrl, access) ?? null);
  const [displayedUrl, setDisplayedUrl] = useState(() => data ? pageUrl : "");
  const activeCatalogId = data?.active?.id;
  const [loading, setLoading] = useState(!data);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<CatalogListItem | null>(null);
  const [editor,setEditor]=useState<DisplayCatalogDetail | { seed: WithCatalogThumbnail<CatalogListItem> } | { draft:ManagedProduct; barcodeImportId?:string } | "new" | null>(null);
  const [individualEditor, setIndividualEditor] = useState(false);
  const [activeNormRequest, setActiveNormRequest] = useState<NormRepair>();
  const [activeNormFocus, setActiveNormFocus] = useState<"kind">();
  const activeCard = editor && editor!=="new" && !("draft" in editor) && !("seed" in editor) ? editor : null;
  const listSeed = editor && editor !== "new" && "seed" in editor ? editor.seed : null;
  const unifiedItem = activeCard ?? listSeed;
  const draftEditor = editor && editor !== "new" && "draft" in editor ? editor : null;
  const initialDraft = draftEditor?.draft;
  const [printingSave, setPrintingSave] = useState<CatalogPrintingSave>();
  const [importing, setImporting] = useState(false);
  const [importingPhotos, setImportingPhotos] = useState(false);
  const [version, setVersion] = useState(0);
  const refreshCatalog = useCallback(() => {
    invalidateCatalogPages();
    setVersion(v => v + 1);
  }, []);
  useEffect(() => watchChanges(["layouts"], invalidateFamilies), []);
  useCatalogRefresh(refreshCatalog, false, observeCatalogRevision);
  useEffect(() => {
    const delay = catalogNewExpiryDelay(data?.nextNewExpiry, data?.newAsOf);
    if (delay === undefined) return;
    const timer = window.setTimeout(refreshCatalog, delay);
    return () => window.clearTimeout(timer);
  }, [data?.nextNewExpiry, data?.newAsOf, refreshCatalog]);
  const lastQuery = useRef(requestQuery);
  const lastPage = useRef({ url: pageUrl, access });
  const options = useRef<{ version: number; access: typeof access; machines: string[]; printExtensions: string[] } | undefined>(undefined);
  const [notice, setNotice] = useState("");
  const [saveWarning, setSaveWarning] = useState("");
  const [opening,setOpening]=useState(false);
  const safely=useDraftNavigation();
  const editorRequest=useRef<AbortController | null>(null);
  const familyPreview = useRef<{ timer?: number; controller?: AbortController }>({});
  const stopFamilyPreview = useCallback(() => {
    window.clearTimeout(familyPreview.current.timer);
    familyPreview.current.controller?.abort();
    familyPreview.current = {};
  }, []);
  const previewFamily = useCallback((item: CatalogListItem) => {
    stopFamilyPreview();
    familyPreview.current.timer = window.setTimeout(() => {
      const controller = new AbortController();
      familyPreview.current.controller = controller;
      void requestCatalogFamily(item.importId, item.id, { scope: access, signal: controller.signal, baseSku: catalogBaseSku(item.sku, item.market) }).catch(() => {});
    }, 140);
  }, [access, stopFamilyPreview]);
  useEffect(() => stopFamilyPreview, [stopFamilyPreview, pageUrl, access]);
  const { layout, switcher } = useCatalogLayout();
  const [lastOpened, setLastOpened] = useState<string>();
  useEffect(()=>()=>editorRequest.current?.abort(),[]);
  useEffect(() => {
    if (unifiedItem) setLastOpened(unifiedItem.id);
  }, [unifiedItem]);
  const openEntry = useCallback(async (params: URLSearchParams, keepPrintingSave = false, repair?: NormRepair, focus?: "kind") => {
    if (!keepPrintingSave) {
      setPrintingSave(undefined);
      setIndividualEditor(false);
      setActiveNormRequest(undefined);
      setActiveNormFocus(undefined);
    }
    editorRequest.current?.abort();
    const controller=new AbortController();editorRequest.current=controller;
    setOpening(true);setError('');
    try {
      const product = await catalogRequest<DisplayCatalogDetail>(`/api/catalog/entry?${params}`, undefined, controller.signal);
      if (!controller.signal.aborted) {
        if (repair?.market === product.market && (!repair.store || repair.store === product.store) &&
          (product.sku === repair.article || product.aliases.includes(repair.article) ||
            catalogArticleForMarket(product.sku, product.market) === catalogArticleForMarket(repair.article, product.market))) {
          setActiveNormRequest(repair);
          setActiveNormFocus(focus);
        }
        setEditor(product);
      }
    }
    catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
    finally{if(!controller.signal.aborted)setOpening(false);}
  }, []);
  function openEditor(item: CatalogListItem) {
    // The family endpoint loads the full current cards and print parameters.
    // Open the dialog immediately from the list's lightweight seed.
    editorRequest.current?.abort();
    setOpening(false);
    setPrintingSave(undefined);
    setActiveNormRequest(undefined);
    setActiveNormFocus(undefined);
    setIndividualEditor(false);
    setEditor({ seed: item });
  }
  const finishHandoff = useCallback(() => {
    setShowHandoff(false);
    const url = new URL(location.href);
    url.searchParams.delete("catalog_barcode");
    url.searchParams.delete("catalog_article");
    history.replaceState(null, "", url);
  }, []);
  const openBarcode = useCallback(async (shop: string) => {
    if (!supportedHandoff || !catalogHandoffStore(shop)) return;
    editorRequest.current?.abort();
    const controller = new AbortController();
    editorRequest.current = controller;
    setOpening(true);
    setHandoffError("");
    setPrintingSave(undefined);
    setActiveNormRequest(undefined);
    setActiveNormFocus(undefined);
    setIndividualEditor(false);
    try {
      const params = new URLSearchParams({ market: handoffMarket, store: shop, barcode: handoffBarcode });
      const result = await catalogRequest<CatalogHandoffLookup>(`/api/catalog/entry?${params}`, undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (result.status === "found") {
        setEditor(result.entry);
      } else if (result.status === "missing") {
        setEditor({
          draft: { ...emptyCatalogProduct(), market: handoffMarket, store: shop,
            barcode: handoffBarcode, sku: catalogKey(handoffArticle) },
          barcodeImportId: result.importId,
        });
      } else {
        throw new Error("Справочник не подтвердил результат проверки.");
      }
      setStore(shop);
      setPage(0);
      finishHandoff();
    } catch (error) {
      if (!controller.signal.aborted) setHandoffError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }, [supportedHandoff, handoffMarket, handoffBarcode, handoffArticle, finishHandoff]);
  useEffect(() => {
    if (catalogHandoffStore(handoffStore)) void openBarcode(handoffStore);
  }, [handoffStore, openBarcode]);
  useEffect(() => {
    const params = initial;
    const sku = params.get("catalog_q");
    const market = params.get("catalog_market");
    if (!params.has("catalog_barcode") && params.get("catalog_open") === "1" && sku && market) {
      // Deep-link repair intent belongs to one explicitly opened card. Consume
      // it once so ordinary table navigation cannot reopen the individual editor.
      const url = new URL(location.href);
      for (const key of ["catalog_open", "catalog_norm_work", "catalog_focus"]) url.searchParams.delete(key);
      history.replaceState(history.state, "", url);
      void openEntry(new URLSearchParams({ sku, market, store: params.get("catalog_store") ?? "" }), false,
        initialNormRequest, initial.get("catalog_focus") === "kind" ? "kind" : undefined);
    }
  }, [openEntry, initial]);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const url = new URL(location.href);
    for (const [k, v] of new URL(pageUrl, location.origin).searchParams) {
      if (k === "grouped") continue;
      if (v) url.searchParams.set(`catalog_${k}`, v);
      else url.searchParams.delete(`catalog_${k}`);
    }
    history.replaceState(null, "", url);
    const remember = (result: DisplayCatalogPage) => {
      if (controller.signal.aborted) return;
      options.current = { version, access, machines: result.machines, printExtensions: result.printExtensions };
      setData(result);
      setDisplayedUrl(pageUrl);
      if (newOnly && result.newTotal === undefined) setNewOnly(false);
      if (result.page !== page) setPage(result.page);
    };
    const previousPage = lastPage.current;
    if (previousPage.url !== pageUrl || previousPage.access !== access) {
      // Retain requests on ordinary navigation, but do not finish obsolete
      // searches once a different query is requested in this section.
      cancelUnusedCatalogPage(previousPage.url, previousPage.access);
      lastPage.current = { url: pageUrl, access };
    }
    const searchChanged = lastQuery.current !== requestQuery;
    lastQuery.current = requestQuery;
    const cached = readCatalogPage(pageUrl, access);
    if (cached) {
      remember(cached);
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    const timer = setTimeout(() => {
      const previous = options.current;
      const reusable = previous?.version === version && previous.access === access ? previous : undefined;
      void requestCatalogPage<DisplayCatalogPage>(reusable ? `${pageUrl}&catalogOptions=0` : pageUrl, {
        scope: access, signal: controller.signal, cacheKey: pageUrl,
        transform: result => result.filtersIncluded === false && reusable
          ? { ...result, machines: reusable.machines, printExtensions: reusable.printExtensions, filtersIncluded: true }
          : result,
      })
        .then(remember)
        .catch((e) => {
          if (!controller.signal.aborted && (e as Error).name !== "AbortError") setError((e as Error).message);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, searchChanged ? searchDelayMs : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [requestQuery, searchDelayMs, pageUrl, page, version, access, newOnly]);
  function filter(update: () => void) {
    update();
    setPage(0);
  }
  const canOpenEditor = !w.busy && !opening && displayedUrl === pageUrl;
  const staleResults = !!data && displayedUrl !== pageUrl;
  const printExtensions = data?.printExtensions ?? [];
  const closeEditor = () => {
    editorRequest.current?.abort();
    setOpening(false);
    setPrintingSave(undefined);
    setIndividualEditor(false);
    setActiveNormRequest(undefined);
    setActiveNormFocus(undefined);
    setEditor(null);
  };
  const openIndividualEditor = (entry: ManagedDetail) => {
    setIndividualEditor(true);
    setPrintingSave(undefined);
    setActiveNormRequest(undefined);
    setActiveNormFocus(undefined);
    setEditor(entry);
  };
  const editorSaved: ComponentProps<typeof CatalogEditor>["onSaved"] = (nextDraft, workNotice, printingNotice, savedPrinting) => {
    setPrintingSave(savedPrinting);
    if (savedPrinting && !nextDraft && activeCatalogId) {
      setIndividualEditor(true);
      if (activeCard?.id === savedPrinting.entryId) {
        setEditor({...activeCard, ...savedPrinting.product, editRevision: savedPrinting.revision});
      }
      void openEntry(new URLSearchParams({
        import: activeCard?.importId ?? activeCatalogId, id: savedPrinting.entryId,
      }), true);
    } else {
      setEditor(nextDraft ? {draft:nextDraft} : null);
      if (!nextDraft) {
        setIndividualEditor(false);
        setActiveNormRequest(undefined);
        setActiveNormFocus(undefined);
      }
    }
    refreshCatalog();
    setNotice(workNotice?.pending || printingNotice ? "" : workNotice?.text || (nextDraft ? `Открыт черновик для ${nextDraft.market === "OZON" ? "Ozon" : "WB"}. Введите штрихкод этого маркетплейса.` : "Карточка сохранена. Данные сборки обновлены."));
    setSaveWarning([workNotice?.pending && workNotice.text, printingNotice].filter(Boolean).join(" "));
    void w.refresh();
  };
  return (
    <main className="content catalog-page">
      <div className="catalog-workspace">
      <div className="catalog-list-pane">
      <div className="section-heading">
        <div className="catalog-title">
          <h1>Справочник</h1>
          {data?.active && <span>{cardCount(data.total)}{missingLabel && " без этикетки"}</span>}
        </div>
        <div className="catalog-heading-actions">
          {owner && <Button disabled={!data?.active} onClick={() => safely(() => setImportingPhotos(true))}>Загрузить фото WB</Button>}
          <Button onClick={() => safely(() => setImporting(true))}><Upload size={18}/>Загрузить Excel</Button>
          <Button primary disabled={!data?.active || !canOpenEditor} onClick={() => safely(() => {editorRequest.current?.abort();setOpening(false);setIndividualEditor(false);setEditor("new");})}><Plus size={19}/>Добавить товар</Button>
        </div>
      </div>
      {saveWarning && <p className="catalog-route-message is-warning" role="alert">{saveWarning}</p>}
      {notice ? (
        <p className="status-success" role="status">
          {notice}
        </p>
      ) : null}
      {showHandoff && (
        <section className="catalog-barcode-handoff" aria-label="Карточка по штрихкоду">
          {supportedHandoff ? <>
            <div>
              <strong>{handoffMarket} · {handoffBarcode}</strong>
              <p className="muted">Выберите магазин, чтобы открыть карточку товара или заполнить новую.</p>
            </div>
            <div className="catalog-barcode-actions">
              <NativeSelect label="Магазин для штрихкода" value={selectedHandoffStore} disabled={opening}
                onChange={(event) => setSelectedHandoffStore(event.target.value)}>
                <option value="">Выберите магазин</option>
                <option value="1">Магазин 1</option>
                <option value="2">Магазин 2</option>
              </NativeSelect>
              <Button primary disabled={!selectedHandoffStore || !canOpenEditor}
                onClick={() => safely(() => void openBarcode(selectedHandoffStore))}>
                {opening ? "Проверяем…" : "Проверить штрихкод"}
              </Button>
            </div>
            {handoffError && <p className="status-error" role="alert">{handoffError}</p>}
          </> : <p className="status-error" role="alert">Ссылка содержит неверный штрихкод, маркетплейс или артикул.</p>}
          <Button disabled={opening} onClick={finishHandoff}>Закрыть</Button>
        </section>
      )}
      <div className="catalog-filters">
        <Search
          label="Артикул, название или штрихкод"
          placeholder="Артикул, название, ШК"
          value={query}
          onChange={(v) => filter(() => setQuery(v))}
        />
        <NativeSelect
          label="Маркетплейс"
          value={market}
          onChange={(e) => filter(() => setMarket(e.target.value))}
        >
          <option value="">Маркетплейс</option>
          <option>WB</option>
          <option>OZON</option>
        </NativeSelect>
        <NativeSelect
          label="Магазин"
          value={store}
          onChange={(e) => filter(() => setStore(e.target.value))}
        >
          <option value="">Магазин</option>
          <option value="1">Магазин 1</option>
          <option value="2">Магазин 2</option>
        </NativeSelect>
        <NativeSelect
          label="Станок из базы"
          value={machine}
          onChange={(e) => filter(() => setMachine(e.target.value))}
        >
          <option value="">Станок</option>
          {data?.machines.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </NativeSelect>
        <NativeSelect
          label="Расширение печати"
          value={printExtension}
          onChange={(e) => filter(() => setPrintExtension(e.target.value))}
        >
          <option value="">Расширение</option>
          {printExtensions.map((extension) => (
            <option key={extension} value={extension}>{extension}</option>
          ))}
          {printExtension && printExtension !== missingPrintExtension && !printExtensions.includes(printExtension) && (
            <option value={printExtension}>{printExtension}</option>
          )}
          <option value={missingPrintExtension}>Не указано</option>
        </NativeSelect>
        <div className="catalog-filter-checks">
          <label className="check">
            <input
              type="checkbox"
              checked={review}
              onChange={(e) => filter(() => setReview(e.target.checked))}
            />
            Нужна проверка
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={missingLabel}
              onChange={(e) => filter(() => setMissingLabel(e.target.checked))}
            />
            Без этикетки
          </label>
          {data?.newTotal !== undefined && <button type="button" className="catalog-new-filter" aria-pressed={newOnly} title="Новые уникальные артикулы во всём справочнике за семь дней"
            onClick={() => filter(() => setNewOnly(previous => !previous))}>
            <span className="catalog-new-badge" aria-hidden="true">NEW</span>
            Новые за 7 дней <span className="catalog-new-total">({number(data.newTotal)})</span>
            {newOnly && <X size={15} aria-hidden="true"/>}
          </button>}
          {switcher}
        </div>
      </div>
      {error ? (
        <div className="status-error" role="alert">
          {error}
          <Button onClick={refreshCatalog}>
            Повторить загрузку
          </Button>
        </div>
      ) : null}
      <div className="catalog-results" aria-busy={loading || (!error && staleResults)}>
        {!error && (loading || staleResults) ? (
          <p role="status" className="muted">
            {staleResults ? (requestQuery ? `Ищем «${requestQuery}»…` : "Применяем фильтры…") :
              data ? "Обновляем справочник…" : "Загружаем справочник…"}
            {staleResults && " Ниже предыдущие результаты."}
          </p>
        ) : staleResults ? <p className="muted">Предыдущие результаты.</p> : null}
        {data?.active ? (
          <div className="catalog-result-page" data-stale={staleResults} inert={staleResults}>
            <CatalogResults items={data.items} layout={layout} selected={unifiedItem?.id ?? lastOpened}
              onOpen={canOpenEditor ? item => safely(() => void openEditor(item)) : undefined}
              onPreview={canOpenEditor ? previewFamily : undefined} onPreviewEnd={stopFamilyPreview}
              onReview={setDetail}/>
            {!data.items.length && !loading && !staleResults ? (
              <Empty title="По выбранным фильтрам ничего не найдено">
                <Button
                  onClick={() => {
                    setQuery("");
                    setMarket("");
                    setStore("");
                    setMachine("");
                    setPrintExtension("");
                    setReview(false);
                    setMissingLabel(false);
                    setNewOnly(false);
                    setPage(0);
                  }}
                >
                  Сбросить фильтры
                </Button>
              </Empty>
            ) : null}
            <Pagination
              page={data.page}
              total={data.total}
              size={30}
              onChange={setPage}
            />
          </div>
        ) : !loading && !error ? (
          <Empty title="Справочник пока не загружен">
            Выберите «Загрузить Excel» и добавьте базу артикулов и файл
            фотографий.
          </Empty>
        ) : null}
      </div>
      </div>
      {editor && activeCatalogId ? (individualEditor || initialDraft || activeNormRequest || printingSave ? (
        <CatalogEditor key={activeCard?.id ?? (initialDraft ? `draft:${initialDraft.market}:${initialDraft.sku}` : "new")} item={activeCard}
          initialDraft={initialDraft} importId={activeCard?.importId ?? draftEditor?.barcodeImportId ?? activeCatalogId} workspace={w}
          barcodeHandoff={!!draftEditor?.barcodeImportId}
          normRequest={!initialDraft ? activeNormRequest : undefined}
          normFocus={activeNormFocus}
          printingSave={printingSave?.entryId === activeCard?.id ? printingSave : undefined}
          onOpenExisting={setEditor} onClose={closeEditor} onSaved={editorSaved}/>
      ) : (
        <UnifiedCatalogEditor key={unifiedItem?.id ?? "new-family"} item={unifiedItem} importId={unifiedItem?.importId ?? activeCatalogId}
          workspace={w} onClose={closeEditor} onSaved={editorSaved} onOpenIndividual={openIndividualEditor}/>
      )) : null}
      </div>
      {opening && <p role="status">Открываем карточку…</p>}
      {data?.active ? (
        <details className="catalog-sources">
          <summary>Исходные файлы и правила переноса</summary>
          <div className="catalog-summary">
            <span>Исходных строк <strong>{number(data.active.manifest.sourceRows)}</strong></span>
            <span>Записей фотографий <strong>{number(data.active.manifest.photos)}</strong></span>
            <span>Обновлено {dateTime(data.active.createdAt)} МСК</span>
          </div>
          <p>{data.active.manifest.decision}</p>
          <p>
            Нормы выработки в этих файлах отсутствуют. Названия станков
            сохранены как в Excel. Фотографии загружаются по мере открытия; все
            ссылки галерей сохранены.
          </p>
          {data.active.manifest.sources.map((s) => (
            <p key={s.role}>
              <a
                href={`/api/catalog/source?import=${data.active!.id}&role=${s.role}`}
              >
                Скачать {s.name}
              </a>
              <small className="source-hash">SHA-256: {s.sha256}</small>
            </p>
          ))}
        </details>
      ) : null}
      {detail ? (
        <CatalogCard item={detail} onClose={() => setDetail(null)} onEdit={d=>safely(()=>{editorRequest.current?.abort();setOpening(false);setDetail(null);setIndividualEditor(false);setEditor(d)})} />
      ) : null}
      {importing ? (
        <CatalogImport
          onClose={() => setImporting(false)}
          onSuccess={() => {
            setImporting(false);
            refreshCatalog();
            setNotice(
              "Справочник перенесён. История работы и собранные короба сохранены.",
            );
            void w.refresh();
          }}
        />
      ) : null}
      {owner && importingPhotos && data?.active && (
        <CatalogWbPhotos importId={data.active.id} onClose={() => setImportingPhotos(false)} onSaved={(rows) => {
          setImportingPhotos(false);
          refreshCatalog();
          const count = (status: string) => rows.filter(row => row.status === status).length;
          setNotice("Новых карточек " + count("created") + " · фото добавлено в карточки " + count("updated") +
            " · уже с фото " + count("already") + " · требуют проверки " + count("review") + ".");
        }} />
      )}
    </main>
  );
}
function CatalogCard({
  item,
  onClose,
  onEdit,
}: {
  item: CatalogListItem;
  onClose(): void;
  onEdit(item:ManagedDetail):void;
}) {
  const [data, setData] = useState<WithCatalogThumbnail<CatalogDetail> | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    void catalogRequest<WithCatalogThumbnail<CatalogDetail>>(
      `/api/catalog/entry?import=${item.importId}&id=${encodeURIComponent(item.id)}`,
      undefined,
      c.signal,
    )
      .then(setData)
      .catch((e) => {
        if (!c.signal.aborted) setError((e as Error).message);
      });
    return () => c.abort();
  }, [item, attempt]);
  return (
    <Dialog
      title={item.sku}
      kicker={`${item.market} · ${item.store ? `Магазин ${item.store}` : "Магазин не определён"}`}
      onClose={onClose}
      className="catalog-dialog"
    >
      {error ? (
        <p className="status-error" role="alert">
          {error}
          <Button
            onClick={() => {
              setError("");
              setAttempt((n) => n + 1);
            }}
          >
            Повторить
          </Button>
        </p>
      ) : null}
      {!data && !error ? (
        <p role="status">Загружаем карточку…</p>
      ) : data ? (
        <>
          <div className="catalog-card-head">
            <ProductPhoto
              importId={data.importId}
              id={data.photoId}
              sourceUrl={data.photoUrl}
              thumbnailUrl={data.thumbnailUrl}
              sku={data.sku}
            />
            <div>
              <h3>{data.name || "Название требует проверки"}</h3>
              {data.wbExport && <p className="muted">Выгрузка с WB</p>}
              <p>{data.barcode || "Штрихкод не указан"}</p>
              <p className="muted">
                Связанные артикулы: {data.aliases.join(", ")}
              </p>
            </div>
          </div>
          <dl className="catalog-properties">
            {Object.entries({
              kind: data.kind,
              category: data.category,
              machine: data.machine,
              packaging: data.packaging,
              size: data.size,
              sheetsPerUnit: data.sheetsPerUnit,
              printFolder: data.printFolder,
              department: data.catalogDepartment,
              boxType: data.boxType,
              rollMultiplicity: data.rollMultiplicity,
              xeroxMultiplicity: data.xeroxMultiplicity,
            }).map(([k, v]) => (
              <div key={k}>
                <dt>{labels[k]}</dt>
                <dd>{v || "Не определено"}</dd>
              </div>
            ))}
            <div>
              <dt>Вместимость короба</dt>
              <dd>
                {data.unitsPerBox
                  ? `${number(data.unitsPerBox)} шт.`
                  : "Нужна проверка"}
              </dd>
            </div>
          </dl>
          {data.capacitySource === "user" ? (
            <p className="status-success">
              700 шт. — ваше подтверждение от 13.11.2026. Исходное «550 М»
              сохранено ниже.
            </p>
          ) : null}
            {data.kindCorrection&&<p className="status-success">Вид подтверждён владельцем: {data.kind}. {data.kindCorrection}</p>}
            {data.issues.length ? (
            <div className="catalog-warning">
              <strong>Нужна проверка</strong>
              <ul>
                {data.issues.map((i) => (
                  <li key={i}>
                    {i.replace(
                      /(?:Ошибка Excel|Расхождение строк|Не заполнено поле): (\w+)/g,
                      (_, key: string) =>
                        `Проверить поле «${labels[key] ?? key}»`,
                    )}
                  </li>
                ))}
              </ul>
              {data.unitsPerBox === null ? (
                <p>
                  Работу можно записывать. Добавление в короб станет доступно
                  после подтверждения вместимости.
                </p>
              ) : null}
            </div>
          ) : null}
          {data.photo ? (
            <div className="catalog-gallery">
              <p className="muted">
                Фотографий в галерее: {data.photo.urls.length}. Показаны первые
                пять.
              </p>
              <div>
                {data.photo.urls.slice(0, 5).map((_, i) => (
                  <img
                    key={i}
                    src={catalogPhotoUrl(data.importId, data.photo!.id, i)}
                    alt={`${data.sku} · фото ${i + 1}`}
                    loading="lazy"
                    width={100}
                    height={120}
                  />
                ))}
              </div>
            </div>
          ) : null}
<div className="dialog-actions"><Button primary onClick={()=>onEdit(data)}>Редактировать товар</Button></div>
          <h3>Исходные строки Excel</h3>
          {data.rows.map((r) => (
            <details className="catalog-source-row" key={`${r.sheet}:${r.row}`}>
              <summary>
                {r.sheet} · строка {r.row}
              </summary>
              <dl>
                {Object.entries(r.raw).map(([k, v]) => (
                  <div key={k}>
                    <dt>
                      {labels[k] ?? k}
                      <small>{r.refs[k]}</small>
                    </dt>
                    <dd>{v || "Пусто"}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ))}
        </>
      ) : null}
    </Dialog>
  );
}
function CatalogImport({
  onClose,
  onSuccess,
}: {
  onClose(): void;
  onSuccess(): void;
}) {
  const [base, setBase] = useState<File | null>(null);
  const [photos, setPhotos] = useState<File | null>(null);
  const [bundle, setBundle] = useState<CatalogBundle | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const worker = useRef<Worker | null>(null);
  useDirty(!!base || !!photos || busy);
  const safely = useDraftNavigation();
  const close = () => {
    if (!busy) safely(onClose);
  };
  useEffect(() => () => worker.current?.terminate(), []);
  function choose(e: ChangeEvent<HTMLInputElement>, role: "base" | "photos") {
    const file = e.target.files?.[0] ?? null;
    if (
      file &&
      (!file.name.toLowerCase().endsWith(".xlsx") || file.size > 12_000_000)
    ) {
      setError("Выберите Excel .xlsx размером не больше 12 МБ.");
      e.target.value = "";
      (role === "base" ? setBase : setPhotos)(null);
      setBundle(null);
      return;
    }
    (role === "base" ? setBase : setPhotos)(file);
    setBundle(null);
    setError("");
  }
  async function preview() {
    if (!base || !photos) return;
    setBusy(true);
    setError("");
    setProgress("Открываем Excel…");
    try {
      const task = new Worker(new URL("./catalog-worker.ts", import.meta.url), {
        type: "module",
      });
      worker.current = task;
      task.onmessage = (
        e: MessageEvent<{
          progress?: string;
          bundle?: CatalogBundle;
          error?: string;
        }>,
      ) => {
        if (e.data.progress) setProgress(e.data.progress);
        if (e.data.bundle) {
          setBundle(e.data.bundle);
          setBusy(false);
          setProgress("");
          task.terminate();
        }
        if (e.data.error) {
          setError(e.data.error);
          setBusy(false);
          setProgress("");
          task.terminate();
        }
      };
      task.onerror = () => {
        setError("Не удалось прочитать Excel. Проверьте файл и повторите.");
        setBusy(false);
        setProgress("");
        task.terminate();
      };
      task.postMessage({
        base: {
          name: base.name,
          bytes: new Uint8Array(await base.arrayBuffer()),
        },
        photos: {
          name: photos.name,
          bytes: new Uint8Array(await photos.arrayBuffer()),
        },
      });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      setProgress("");
    }
  }
  async function apply() {
    if (!bundle || !base || !photos) return;
    setBusy(true);
    setError("");
    try {
      await uploadCatalog(bundle, [base, photos], setProgress);
      onSuccess();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      setProgress("");
    }
  }
  return (
    <Dialog
      title="Перенести справочник из Excel"
      onClose={close}
      busy={busy}
      className="catalog-dialog"
    >
      <p className="muted">
        Загрузка в справочник RITM Сборка. Исходные Excel сохранятся отдельными копиями;
        рабочие таблицы не меняются.
      </p>
      <Field
        type="file"
        accept=".xlsx"
        label="База артикулов · листы WB и OZON"
        disabled={busy}
        onChange={(e) => choose(e, "base")}
      />
      <Field
        type="file"
        accept=".xlsx"
        label="Фотографии · лист «Фото»"
        disabled={busy}
        onChange={(e) => choose(e, "photos")}
      />
      {error ? (
        <p className="status-error" role="alert">
          {error} Принятые пакеты сохранены: повторная загрузка продолжится с
          места остановки.
        </p>
      ) : null}
      {progress ? <p role="status">{progress}</p> : null}
      {bundle ? (
        <div className="catalog-preview">
          <p>
            <strong>{number(bundle.manifest.entries)}</strong> карточек из{" "}
            {number(bundle.manifest.sourceRows)} строк Excel
          </p>
          <p>{number(bundle.manifest.photos)} записей фотографий</p>
          <p>
            Расхождения вместимости: {bundle.manifest.capacityConflicts}.
            Подтверждено исправлений: {bundle.manifest.userCorrections}.
          </p>
          <p className="muted">
            Спорная вместимость останется пустой. Работа сохраняется отдельно от
            добавления в короб.
          </p>
        </div>
      ) : null}
      <div className="dialog-actions">
        <Button disabled={busy} onClick={close}>
          Отмена
        </Button>
        {bundle ? (
          <Button primary disabled={busy} onClick={() => void apply()}>
            Загрузить в справочник
          </Button>
        ) : (
          <Button
            primary
            disabled={busy || !base || !photos}
            onClick={() => void preview()}
          >
            Проверить файлы
          </Button>
        )}
      </div>
    </Dialog>
  );
}
