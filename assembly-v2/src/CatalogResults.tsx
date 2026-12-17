import { ChevronRight, CircleCheck, LayoutGrid, List, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { CatalogListItem } from "../shared/catalog";
import { number } from "../shared/model";
import type { WithCatalogThumbnail } from "./catalog-client";
import { ProductPhoto } from "./ProductPhoto";

type Layout = "table" | "tiles";
type Product = WithCatalogThumbnail<CatalogListItem>;
const preference = "ritm.assembly.catalog.view";

export function useCatalogLayout() {
  const [layout, setLayout] = useState<Layout>(() => {
    try { return localStorage.getItem(preference) === "tiles" ? "tiles" : "table"; }
    catch { return "table"; }
  });
  function choose(mode: Layout) {
    setLayout(mode);
    try { localStorage.setItem(preference, mode); } catch { /* Private browsing. */ }
  }
  const switcher = (
    <div className="catalog-layout" role="group" aria-label="Вид справочника">
      <button type="button" aria-pressed={layout === "table"} onClick={() => choose("table")}>
        <List size={20}/>Таблица
      </button>
      <button type="button" aria-pressed={layout === "tiles"} onClick={() => choose("tiles")}>
        <LayoutGrid size={18}/>Плитка
      </button>
    </div>
  );
  return { layout, switcher };
}

function LabelStatus({ hasLabel }: Pick<Product, "hasLabel">) {
  const title = hasLabel === undefined ? "Этикетка не проверена" : hasLabel ? "Этикетка есть" : "Без этикетки";
  return (
    <span className="catalog-label-state" title={title} role="img" aria-label={title}>
      {hasLabel === undefined ? "—" : hasLabel ? <CircleCheck size={24}/> : <TriangleAlert size={24}/>}
    </span>
  );
}

interface ResultsProps {
  items: Product[];
  layout: Layout;
  selected?: string;
  onOpen?: (item: Product) => void;
  onReview: (item: Product) => void;
}

export function CatalogResults({ items, layout, selected, onOpen, onReview }: ResultsProps) {
  const tiles = layout === "tiles";
  const results = items.map(item => {
    const open = onOpen && (() => onOpen(item));
    const rowClass = [open && "is-clickable", item.id === selected && "is-selected"].filter(Boolean).join(" ");
    const photo = <ProductPhoto importId={item.importId} id={item.photoId}
      sourceUrl={item.photoUrl} thumbnailUrl={item.thumbnailUrl} sku={item.sku}/>;
    const identity = (
      <div className="catalog-sku">
        <button type="button" className="catalog-link" disabled={!open} title={item.barcode || "Штрихкод не указан"}>
          {item.sku}
        </button>
        {item.issues.length > 0 && (
          <button type="button" className="catalog-review text-action" onClick={event => {
            event.stopPropagation();
            onReview(item);
          }}>{item.issues.length} замеч.</button>
        )}
      </div>
    );
    const name = <p className="catalog-product-name" title={item.name}>{item.name || "Название требует проверки"}</p>;
    const source = item.wbExport && <small className="muted">Выгрузка с WB</small>;
    const market = <span className={"market-pill " + item.market.toLowerCase()}>{item.market}</span>;
    const store = <span className="catalog-shop">{item.store ? "Магазин " + item.store : "Магазин не определён"}</span>;
    const capacity = item.unitsPerBox
      ? <span title={[item.boxType && "Короб " + item.boxType, item.capacitySource === "user" && "Подтверждено вами"].filter(Boolean).join(" · ")}>
          {number(item.unitsPerBox)} шт.
        </span>
      : <span className="catalog-review">Нужна проверка</span>;
    const status = <LabelStatus hasLabel={item.hasLabel}/>;
    const arrow = <ChevronRight className="catalog-arrow" size={18} aria-hidden="true"/>;
    if (tiles) return (
      <li key={item.id} className={"catalog-tile " + rowClass} onClick={open}>
        {photo}
        <div className="catalog-tile-body">
          <div className="catalog-tile-title">{identity}{market}{store}</div>
          {name}{source}
          <dl>
            <div><dt>Станок</dt><dd>{[item.machine, item.printExtension].filter(Boolean).join(" · ") || "—"}</dd></div>
            <div><dt>Упаковка</dt><dd>{item.packaging || "—"}</dd></div>
            <div><dt>В коробке</dt><dd>{capacity}</dd></div>
          </dl>
        </div>
        {status}{arrow}
      </li>
    );
    return (
      <tr key={item.id} className={rowClass} onClick={open}>
        <td><div className="catalog-product">{photo}<div>{identity}{name}{source}</div></div></td>
        <td>{market}</td>
        <td>{store}</td>
        <td>{item.machine || "—"}</td>
        <td>{item.printExtension || "—"}</td>
        <td>{item.packaging || "—"}</td>
        <td>{capacity}</td>
        <td>{status}{arrow}</td>
      </tr>
    );
  });
  if (tiles) return <ul className="catalog-tiles" aria-label="Товары">{results}</ul>;
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="Товары">
    <table className="catalog-table">
      <thead><tr>
        <th>Товар</th><th>Маркетплейс</th><th>Магазин</th><th>Станок</th>
        <th>Расширение</th><th>Упаковка</th><th>В коробке</th><th>Этикетка</th>
      </tr></thead>
      <tbody>{results}</tbody>
    </table>
  </div>;
}
