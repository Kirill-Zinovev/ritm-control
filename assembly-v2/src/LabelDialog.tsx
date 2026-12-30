import { useEffect, useState } from "react";
import { FileImage, Printer } from "lucide-react";
import { catalogArticleForMarket } from "../shared/catalog-editor";
import { labelArticle, labelCopyLimit, labelStatusText, validLabelCopies, type PrintableLabel } from "../shared/labels";
import { hasLabelPackaging, labelInputKey, missingLabelFields, sameLabelIdentity, type LabelProduct } from "../shared/product-label-fields";
import { Button, Dialog, Field } from "./ui";
import { request } from "./useWorkspace";
import { canGenerateLabel, printLabelCopies, type LabelPrintItem } from "./label-print";
import { resolveLabelCatalogPackaging } from './label-catalog-packaging';

type LabelDialogProps = {
  onClose(): void;
  labelVersion?: string;
  warmLabel?: ReturnType<typeof warmPositionLabel>;
  shipment?: Pick<LabelProduct, "market" | "store" | "barcode" | "sku">;
  catalogProduct?: LabelProduct;
  onGenerated?(file: Blob, product: LabelProduct): void;
  onEditLabel?(): void;
  onFillData?(): void;
  onPackagingSaved?(): void;
} & (
  { positionIds: string[]; warehouseReceiptId?: never; catalogEntryId?: never; catalogImportId?: never } |
  { positionIds?: never; warehouseReceiptId: string; catalogEntryId?: never; catalogImportId?: never } |
  { positionIds?: never; warehouseReceiptId?: never; catalogEntryId: string; catalogImportId: string }
);
const emptyIds: string[] = [];
function dialogProduct(catalog: LabelProduct | undefined, resolved: LabelProduct | null | undefined) {
  if (!catalog) return resolved;
  if (resolved && catalog.market === 'WB' && !hasLabelPackaging(catalog.packaging) &&
      hasLabelPackaging(resolved.packaging) && sameLabelIdentity(catalog, resolved))
    return { ...catalog, packaging: resolved.packaging };
  return catalog;
}
// Start on pointer down. Consume once and only from this mounted desk.
export function warmPositionLabel(id:string, version:string) {
  const started = Date.now();
  const result = request<{items:PrintableLabel[]}>("/api/labels?" + new URLSearchParams({position:id}), {cache:"no-store"});
  void result.catch(()=>{}); // A cancelled gesture has no dialog to show an error.
  return {id,version,started,result};
}
export function LabelDialog({ warmLabel, shipment, positionIds = emptyIds, warehouseReceiptId, catalogEntryId, catalogImportId, labelVersion, catalogProduct, onGenerated, onEditLabel, onFillData, onPackagingSaved, onClose }: LabelDialogProps) {
  const [items, setItems] = useState<PrintableLabel[]>([]);
  const [copies, setCopies] = useState<Record<string, string>>(() => Object.fromEntries(positionIds.map(id => [id, "1"])));
  const [loading, setLoading] = useState(true), [printing, setPrinting] = useState(false);
  const [error, setError] = useState(""), [attempt, setAttempt] = useState(0);
  const [imageError, setImageError] = useState(false);
  const [packaging, setPackaging] = useState("");
  const [savingPackaging, setSavingPackaging] = useState(false);
  const [packagingError, setPackagingError] = useState("");
  const [generating, setGenerating] = useState(false), [generationError, setGenerationError] = useState("");
  const [generatedState, setGenerated] = useState<{ file: Blob; url: string; key: string }>();
  const sourceKey = catalogProduct && catalogEntryId && catalogImportId
    ? JSON.stringify([catalogImportId, catalogEntryId, labelInputKey(catalogProduct)]) : JSON.stringify([positionIds, warehouseReceiptId, catalogEntryId, catalogImportId, labelVersion, shipment]);
  const generated = generatedState && generatedState.key === sourceKey ? generatedState : undefined;
  const single = positionIds.length <= 1;
  useEffect(() => {
    const controller = new AbortController();
    let generatedUrl: string | undefined;
    setLoading(true); setError(""); setImageError(false); setGenerating(false); setGenerationError(""); setGenerated(undefined); setItems([]);
    const params = new URLSearchParams();
    positionIds.forEach(id => params.append("position", id));
    if (warehouseReceiptId) params.set("receipt", warehouseReceiptId);
    if (catalogEntryId && catalogImportId) { params.set("entry", catalogEntryId); params.set("catalogImport", catalogImportId); }
    const read = warmLabel && !attempt && positionIds.length === 1 && warmLabel.id === positionIds[0] &&
      warmLabel.version === labelVersion && Date.now() - warmLabel.started < 1200
      ? warmLabel.result.then(data => structuredClone(data))
      : request<{ items: PrintableLabel[] }>(`/api/labels?${params}`, { signal: controller.signal, cache: "no-store" });
    void read
      .then(async data => {
        if (controller.signal.aborted) return;
        // Old gateways return the file status only. Resolve the exact active
        // marketplace product without bypassing a newer server's negative check.
        const first = data.items.length === 1 ? data.items[0] : undefined;
        if (first && shipment && !("product" in first) && canGenerateLabel(first) &&
            first.positionId === positionIds[0] && first.market === shipment.market &&
            first.sku === shipment.sku && /^[1-9]\d*$/.test(shipment.store)) {
          const { market, store } = shipment;
          const sku = catalogArticleForMarket(first.sku, market);
          const query = new URLSearchParams({ sku, market, store });
          const card = await request<LabelProduct & { retiredIdentity?: boolean }>(
            `/api/catalog/entry?${query}`, { signal: controller.signal, cache: "no-store" });
          if (controller.signal.aborted) return;
          const base = labelArticle(first.sku, market);
          if (card && !card.retiredIdentity && card.market === market && card.store === store &&
              base && labelArticle(card.sku, market) === base && labelArticle(sku, market) === base &&
              card.barcode && (!shipment.barcode || shipment.barcode === card.barcode)) {
            first.sku = sku;
            first.product = { market, store, sku, barcode: card.barcode, name: card.name || first.name || "", packaging: card.packaging || "" };
          }
        }
        if (first && canGenerateLabel(first) && !first.sharedPackagingChecked && first.product && !hasLabelPackaging(catalogProduct?.packaging) &&
            first.product.market === 'WB' && !hasLabelPackaging(first.product.packaging)) {
          // Read only; the fallback applies to older worker versions too.
          const product = await resolveLabelCatalogPackaging(first.product, controller.signal);
          if (controller.signal.aborted) return;
          first.product = product;
        }
        setItems([...data.items]);
        setCopies(old => Object.fromEntries(data.items.map(item => [item.positionId, old[item.positionId] ?? "1"])));
        const label = data.items.length === 1 ? data.items[0] : undefined;
        const product = dialogProduct(catalogProduct, label?.product);
        if (!label || !product || label.positionId !== (catalogEntryId ?? warehouseReceiptId ?? positionIds[0]) ||
            label.market !== product.market || labelArticle(label.sku, label.market) !== labelArticle(product.sku, product.market) || !canGenerateLabel(label) || missingLabelFields(product).length) return;
        setGenerating(true);
        try {
          const { generateProductLabel } = await import("./generate-product-label");
          const file = await generateProductLabel(product);
          if (!controller.signal.aborted) {
            generatedUrl = URL.createObjectURL(file);
            setGenerated({ file, url: generatedUrl, key: sourceKey });
          }
        } catch (reason) {
          if (!controller.signal.aborted) setGenerationError(reason instanceof Error ? reason.message : "Не удалось сгенерировать этикетку.");
        } finally { if (!controller.signal.aborted) setGenerating(false); }
      })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Не удалось загрузить этикетки."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); if (generatedUrl) URL.revokeObjectURL(generatedUrl); };
  }, [attempt, positionIds, warehouseReceiptId, catalogEntryId, catalogImportId, labelVersion,
    shipment?.market, shipment?.store, shipment?.sku, shipment?.barcode,
    catalogProduct?.market, catalogProduct?.sku, catalogProduct?.name, catalogProduct?.barcode, catalogProduct?.store, catalogProduct?.packaging]);
  const current = single && (!catalogEntryId || items[0]?.positionId === catalogEntryId) ? items[0] : undefined;
  const currentId = current?.positionId ?? positionIds[0] ?? "";
  useEffect(()=>{setPackaging("");setPackagingError("");},[currentId]);
  const found = items.filter(item => item.status === "found" && (!catalogEntryId || item.positionId === catalogEntryId));
  const printItems: LabelPrintItem[] = generated && current
    ? [{ label: current, copies: Number(copies[currentId]), generated: generated.file }]
    : found.map(label => ({ label, copies: Number(copies[label.positionId]) }));
  const validCopies = printItems.length > 0 && printItems.every(({ label }) => validLabelCopies(copies[label.positionId] || ""));
  const total = printItems.reduce((n, item) => n + (item.copies || 0), 0);
  const previewReady = !imageError && !loading && !generating && !error && !generationError;
  const valid = validCopies && total <= labelCopyLimit && previewReady;
  const printable = !!generated || current?.status === "found";
  const showPrintControls = printable || loading || generating;
  const product = dialogProduct(catalogProduct, current?.product);
  const missing = current && product && canGenerateLabel(current) ? missingLabelFields(product) : [];
  const previewUrl = generated?.url ?? current?.imageUrl;
  const packagingOptions = current?.packagingOptions ?? [];
  const needsPackaging = product?.market === "WB" && missing.length === 1 &&
    !hasLabelPackaging(product.packaging) && packagingOptions.length > 0 && !catalogEntryId;
  async function savePackaging() {
    if (!needsPackaging || !product || !packagingOptions.includes(packaging) || savingPackaging) return;
    setSavingPackaging(true);setPackagingError("");
    try{
      await request("/api/command",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        action:"label.confirmPackaging",key:crypto.randomUUID(),payload:{product,packaging,
          ...(warehouseReceiptId?{receiptId:warehouseReceiptId}:{positionId:positionIds[0]})}
      })});
      onPackagingSaved?.();
      setPackaging("");setAttempt(n=>n+1);
    }catch(error){setPackagingError(error instanceof Error?error.message:"Не удалось сохранить упаковку.");}
    finally{setSavingPackaging(false);}
  }
  let labelStatus = current ? labelStatusText[current.status] : "";
  if (imageError) labelStatus = "Изображение не загрузилось. Печать недоступна.";
  else if (generationError) labelStatus = generationError;
  else if (generating) labelStatus = "Генерируем этикетку…";
  else if (generated) labelStatus = "Этикетка сгенерирована из данных товара";
  else if (missing.length) labelStatus = `Для генерации заполните: ${missing.join(", ")}.`;
  else if (current && !product && canGenerateLabel(current)) labelStatus = "Нет подтверждённых данных этикетки. Проверьте магазин, артикул и штрихкод в справочнике.";
  async function print() {
    if (!valid || printing) return;
    setPrinting(true); setError("");
    try { await printLabelCopies(printItems); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось открыть печать."); }
    finally { setPrinting(false); }
  }
  const amount = (id: string, value: string) => setCopies(old => ({ ...old, [id]: value }));
  return (
    <Dialog title={single ? "Печать этикетки" : "Этикетки для выбранных"}
      kicker={single ? "Этикетка товара" : `Выбрано товаров · ${positionIds.length}`}
      className="label-modal" onClose={onClose} busy={printing || savingPackaging}>
      <div className="label-modal-body">
        {single ? <>
          <div className="label-preview" aria-busy={loading || generating}>
            {generating || loading ? <span role="status">{generating ? "Генерируем этикетку…" : "Загружаем этикетку…"}</span> : previewUrl && current && !imageError ?
              <img key={`${attempt}:${previewUrl}`} src={previewUrl} referrerPolicy="no-referrer" alt={`Этикетка ${current.sku}`} onError={() => setImageError(true)} /> :
              <div className="label-preview-empty"><FileImage size={34} aria-hidden="true"/><span>Предпросмотр недоступен</span></div>}
          </div>
          <div className="label-details">
            {current ? <>
              <span className={`label-market-badge is-${current.market.toLowerCase()}`}>{current.market}</span>
              <div><strong className="sku">{current.sku}</strong><div className="subhead">{current.name}</div></div>
              <div className={`label-state ${imageError || generationError || (!printable && !canGenerateLabel(current)) ? "is-error" : !printable ? "is-warning" : ""}`} role="status">
                {labelStatus}
              </div>
            </> : <p className="subhead" role="status">{loading ? "Ищу этикетку в базе…" : ""}</p>}
            {needsPackaging && <div className="label-packaging-form">
              <label className="label-packaging-field">Вид упаковки
                <select value={packaging} disabled={savingPackaging||loading} onChange={event=>setPackaging(event.target.value)}>
                  <option value="">Выберите упаковку</option>
                  {packagingOptions.map(value=><option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <p className="subhead">Выберите фактическую упаковку. Сохраним в связанных карточках WB и Ozon.</p>
              {packagingError && <p className="field-error" role="alert">{packagingError}</p>}
              <Button primary disabled={!packaging||savingPackaging||loading} onClick={()=>void savePackaging()}>
                {savingPackaging?"Сохраняем…":"Сохранить и сформировать"}
              </Button>
            </div>}
            {showPrintControls && <>
              <Field label="Количество копий" type="number" inputMode="numeric" min={1} max={999} step={1}
                value={copies[currentId] || ""} disabled={loading || generating || printing || !printable}
                onChange={e => amount(currentId, e.target.value)}
                error={printable && !validLabelCopies(copies[currentId] || "") ? "Введите целое число от 1 до 999." : undefined} />
              <div className="label-quick-count" aria-label="Быстрый выбор копий">
                {[1, 10, 50, 100].map(n => <Button key={n} disabled={loading || generating || printing || !printable} onClick={() => amount(currentId, String(n))}>{n}</Button>)}
              </div>
              <div className="label-modal-actions">
                {previewReady && generated && current ? <a className="button" href={generated.url} download={`${current.sku}-${current.market}.png`}>Скачать этикетку</a> : previewReady && current?.status === "found" && current.imageUrl ? <a className="button" href={`${current.imageUrl}&download=1&name=${encodeURIComponent(current.sku)}`} download>Скачать этикетку</a> : null}
                {previewReady && current?.originalUrl ? <a className="button" href={current.originalUrl} target="_blank" rel="noopener noreferrer">Открыть оригинал</a> : null}
                <Button primary disabled={!valid || printing} onClick={() => void print()}><Printer size={16} aria-hidden="true" />{printing ? "Готовим печать…" : `Печать ${validCopies ? total : 1} шт.`}</Button>
              </div>
            </>}
            {catalogProduct && (onEditLabel || onFillData && missing.length > 0 || onGenerated && generated && previewReady) && <div className="label-generated-actions">
              {onGenerated && generated && previewReady && product && <Button disabled={printing} onClick={() => onGenerated(generated.file,product)}>Добавить в карточку</Button>}
              {onFillData && missing.length > 0 && <Button disabled={printing || loading || generating} onClick={onFillData}>Заполнить данные</Button>}
              {onEditLabel && <Button disabled={printing || loading || generating} onClick={onEditLabel}>Изменить этикетку</Button>}
            </div>}
          </div>
        </> : <>
          <div className="label-batch-list" aria-busy={loading}>
            {loading ? <p role="status">Проверяю этикетки…</p> : items.map(item => <div className="label-batch-row" key={item.positionId}>
              <strong>{item.sku}</strong>
              <span className={`label-batch-status ${item.status !== "found" ? "field-error" : ""}`}>{labelStatusText[item.status]}</span>
              <Field label={`Копий · ${item.sku}`} type="number" inputMode="numeric" min={1} max={999} step={1}
                value={copies[item.positionId] || ""} disabled={item.status !== "found" || printing}
                onChange={e => amount(item.positionId, e.target.value)}
                error={item.status === "found" && !validLabelCopies(copies[item.positionId] || "") ? "От 1 до 999." : undefined} />
            </div>)}
          </div>
          <div className="label-modal-actions label-batch-footer">
            <span className="subhead">{total > labelCopyLimit ? "Для одной печати выберите не более 1 000 копий." : `Файлов найдено: ${found.length} из ${items.length}`}</span>
            <Button primary disabled={!valid || printing} onClick={() => void print()}><Printer size={16} aria-hidden="true" />{printing ? "Готовим печать…" : `Печать ${total} шт.`}</Button>
          </div>
        </>}
        {error || imageError ? <div className="label-load-error" role="alert">
          <span>{error || "Оригинал не загрузился."}</span>
          <Button disabled={printing} onClick={() => setAttempt(n => n + 1)}>Повторить загрузку</Button>
        </div> : null}
        {(!single || showPrintControls) && <p className="readonly-note label-print-note">Размер этикетки задаётся в настройках принтера. Одна копия — одна страница.</p>}
      </div>
    </Dialog>
  );
}
