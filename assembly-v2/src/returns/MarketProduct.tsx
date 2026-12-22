import { Barcode, ChevronRight } from "lucide-react";

type Product = {
  market?: string | null;
  store?: string | null;
  sku: string;
  name: string;
  barcode?: string;
  wbCode?: string;
};

export function MarketBadge({ market, store }: Pick<Product, "market" | "store">) {
  return (
    <span className="rv-market-identity">
      <span className="rv-market-badge">{market || "—"}</span>
      Магазин {store || "не указан"}
    </span>
  );
}

export function MarketProduct({ product }: { product: Product }) {
  return (
    <span className="rv-market-copy">
      <MarketBadge market={product.market} store={product.store} />
      <strong>{product.sku}</strong>
      {product.name && <span className="rv-market-name">{product.name}</span>}
      {product.barcode && (
        <span className="rv-market-code">
          <Barcode size={17} aria-hidden="true" />
          {product.barcode}
        </span>
      )}
      {product.wbCode && <small>Код WB {product.wbCode}</small>}
    </span>
  );
}

export function MarketChevron() {
  return <ChevronRight className="rv-market-chevron" size={22} aria-hidden="true" />;
}
