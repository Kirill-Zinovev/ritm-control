import JsBarcode from "jsbarcode";
import { Check, CircleCheck, Copy } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ManagedProduct } from "../shared/catalog-editor";
import type { LabelLookup } from "./CatalogLabelPreview";

export function CatalogProductTitle({ product }: { product: ManagedProduct }) {
  const [copied, setCopied] = useState<"ok" | "error">();
  const sku = product.sku.trim();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2200);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(sku);
      setCopied("ok");
    } catch { setCopied("error"); }
  }
  return <div className="catalog-product-title">
    <div>
      <strong>{sku || "Новый товар"}</strong>
      {sku && <button type="button" aria-label="Скопировать артикул" title="Скопировать артикул" onClick={copy}>
        {copied === "ok" ? <Check size={20}/> : <Copy size={20}/>}
      </button>}
      {copied && <small role="status">{copied === "ok" ? "Скопировано" : "Не удалось скопировать"}</small>}
    </div>
    <div>
      <span className={"market-pill " + product.market.toLowerCase()}>{product.market}</span>
      <span className="catalog-shop">{product.store ? "Магазин " + product.store : "Магазин не указан"}</span>
    </div>
    {product.name && <p title={product.name}>{product.name}</p>}
  </div>;
}

export function Barcode({ value }: { value: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    canvas.hidden = true;
    if (!value || value.length > 48) return;
    try {
      JsBarcode(canvas, value, { format: "CODE128", displayValue: false, height: 50, width: 2, margin: 4 });
      canvas.hidden = false;
    } catch { /* Leave the original text visible for unsupported barcode formats. */ }
  }, [value]);
  return <span className="catalog-barcode"><canvas ref={ref} aria-hidden="true"/>{value || "Нет штрихкода"}</span>;
}

interface PreviewProps {
  children: ReactNode;
  barcode: string;
  draft: boolean;
  outdated: boolean;
  lookup: LabelLookup;
  openMedia(): void;
}

export function CatalogProductPreview({ children, barcode, draft, outdated, lookup, openMedia }: PreviewProps) {
  const found = lookup.state === "ready" && lookup.label.status === "found" && !!lookup.label.imageUrl;
  const message = outdated ? "Обновите этикетку" : draft ? "Черновик этикетки"
    : lookup.state === "loading" ? "Проверяем…"
    : lookup.state === "error" ? "Проверить этикетку" : found ? "Этикетка есть" : "Без этикетки";
  return <aside className="catalog-product-preview">
    {children}
    <button className="catalog-barcode-band" type="button" onClick={openMedia}>
      <Barcode value={barcode}/>
      <span className={found && !draft ? "label-found" : ""}>
        {found && !draft && <CircleCheck size={21}/>}{message}
      </span>
    </button>
  </aside>;
}
