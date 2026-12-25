import { ChevronRight, CircleCheck, LayoutGrid, List, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { CatalogListItem } from "../shared/catalog";
import type { CatalogGroupedListItem } from "../shared/catalog-family";
import { number } from "../shared/model";
import type { WithCatalogThumbnail } from "./catalog-client";
import { ProductPhoto } from "./ProductPhoto";

type Layout = "table" | "tiles";
type Product = WithCatalogThumbnail<CatalogListItem> & Partial<Pick<CatalogGroupedListItem, "family">>;
const preference = "ritm.assembly.catalog.view";
const addedDay = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "Europe/Moscow" });

export function catalogNewExpiryDelay(expiresAt: string | null | undefined, asOf?: string) {
  if (!expiresAt) return undefined;
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(expires)) return undefined;
  // A fresh server timestamp also lets the timer work if the local Windows clock is off.
  const now = Date.now();
  const serverTime = Date.parse(asOf ?? "");
  const comparedTime = Number.isFinite(serverTime) && Math.abs(serverTime - now) > 60_000 ? serverTime : now;
  return Math.max(1000, expires - comparedTime + 100);
}

export function CatalogNewMark({ isNew, firstSeenAt, showDate = false }: { isNew?: boolean; firstSeenAt?: string | null; showDate?: boolean }) {
  if (!isNew) return null;
  const date = firstSeenAt ? new Date(firstSeenAt) : null;
  const day = date && Number.isFinite(date.getTime()) ? addedDay.format(date) : "";
  return <>
    <span className="catalog-new-badge" aria-label="Новый товар, добавлен за последние 7 дней" title={day ? `Добавлен ${day} (МСК)` : "Новый товар, добавлен за последние 7 дней"}>NEW</span>
    {showDate && day && <small className="catalog-new-date">Добавлен {day}</small>}
  </>;
}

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

function FamilyStore({ members }: { members: CatalogListItem[] }) {
  const stores = [...new Set(members.map(member => member.store.trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "ru", { numeric: true }));
  const incomplete = members.some(member => !member.store.trim());
  const details = members.map(member =>
    `${member.market} · ${member.sku}: ${member.store.trim() ? "Магазин " + member.store.trim() : "магазин не указан"}`,
  ).join("; ");
  if (!stores.length) return (
    <span className="catalog-review catalog-family-shop-warning" title={details}>
      <TriangleAlert size={14} aria-hidden="true"/>Магазин не определён
    </span>
  );
  if (stores.length > 1) return (
    <span className="catalog-review catalog-family-shop-warning" title={details}>
      <TriangleAlert size={14} aria-hidden="true"/>Магазины {stores.join(", ")}
    </span>
  );
  return (
    <div className="catalog-family-shop">
      <span className="catalog-shop">Магазин {stores[0]}</span>
      {incomplete && (
        <span className="catalog-review catalog-family-shop-warning" title={details}>
          <TriangleAlert size={14} aria-hidden="true"/>Не у всех указан
        </span>
      )}
    </div>
  );
}

interface ResultsProps {
  items: Product[];
  layout: Layout;
  selected?: string;
  onOpen?: (item: Product) => void;
  onPreview?: (item: Product) => void;
  onPreviewEnd?: () => void;
  onReview: (item: Product) => void;
}

export function CatalogResults({ items, layout, selected, onOpen, onReview, onPreview, onPreviewEnd }: ResultsProps) {
  const tiles = layout === "tiles";
  const results = items.map(item => {
    const open = onOpen && (() => onOpen(item));
    const members = item.family?.members ?? [item];
    const conflicts = item.family?.conflicts ?? [];
    const groupIssueCount = new Set(members.flatMap(member => member.issues)).size;
    const rowClass = [open && "is-clickable", members.some(member => member.id === selected) && "is-selected"].filter(Boolean).join(" ");
    const photoMember = item.photoId || item.photoUrl || item.thumbnailUrl ? item :
      members.find(member => member.photoId || member.photoUrl) ?? item;
    const photo = <ProductPhoto importId={photoMember.importId} id={photoMember.photoId}
      sourceUrl={photoMember.photoUrl} thumbnailUrl={photoMember.id === item.id ? item.thumbnailUrl : undefined} sku={photoMember.sku}/>;
    const baseSku = item.family?.baseSku ?? item.sku;
    const identity = (
      <div className="catalog-sku">
        <button type="button" className="catalog-link" disabled={!open} title={item.barcode || "Штрихкод не указан"}>
          {baseSku}
        </button>
        <CatalogNewMark isNew={item.family?.isNew} firstSeenAt={item.family?.firstSeenAt} showDate={!tiles}/>
        {conflicts.length > 0 && (
          <button type="button" className="catalog-review text-action" disabled={!open} onClick={event => {
            event.stopPropagation();
            open?.();
          }}>{conflicts.length} расх.</button>
        )}
        {groupIssueCount > 0 && (
          <button type="button" className="catalog-review text-action" onClick={event => {
            event.stopPropagation();
            if (item.family && open) open();
            else onReview(item);
          }}>{groupIssueCount} замеч.</button>
        )}
      </div>
    );
    const shared = <K extends "name" | "machine" | "printExtension" | "packaging" | "unitsPerBox">(field: K): CatalogListItem[K] =>
      (members.find(member => member[field] !== undefined && member[field] !== null && member[field] !== "") ?? item)[field];
    const display = (field: "machine" | "printExtension" | "packaging") =>
      conflicts.some(conflict => conflict.field === field)
        ? <span className="catalog-review">Расхождение</span> : shared(field) || "—";
    const title = shared("name");
    const name = <p className="catalog-product-name" title={title}>{title || "Название требует проверки"}</p>;
    const source = members.some(member => member.wbExport) && <small className="muted">Выгрузка с WB</small>;
    const market = (member: CatalogListItem) => <span className={"market-pill " + member.market.toLowerCase()}>{member.market}</span>;
    const store = <FamilyStore members={members}/>;
    const quantity = shared("unitsPerBox");
    const capacity = conflicts.some(conflict => conflict.field === "unitsPerBox")
      ? <span className="catalog-review">Расхождение</span>
      : quantity
      ? <span title={[item.boxType && "Короб " + item.boxType, item.capacitySource === "user" && "Подтверждено вами"].filter(Boolean).join(" · ")}>
          {number(quantity)} шт.
        </span>
      : <span className="catalog-review">Нужна проверка</span>;
    const status = <div className="catalog-family-labels">{members.map(member => (
      <span key={member.id} title={member.market + (member.store ? " · Магазин " + member.store : "")}>
        <LabelStatus hasLabel={member.hasLabel}/>
      </span>
    ))}</div>;
    const identityStack = <div className="catalog-family-members">
      <div className="catalog-family-market-pills">{members.map(member =>
        <div key={member.id}>{market(member)}</div>
      )}</div>
      {store}
    </div>;
    const arrow = <ChevronRight className="catalog-arrow" size={18} aria-hidden="true"/>;
    if (tiles) return (
      <li key={item.family?.baseSku ?? item.id} className={"catalog-tile " + rowClass} onClick={open} onPointerEnter={() => onPreview?.(item)} onPointerLeave={onPreviewEnd} onFocus={() => onPreview?.(item)}>
        {photo}
        <div className="catalog-tile-body">
          <div className="catalog-tile-title">{identity}</div>
          {identityStack}
          {name}{source}
          <dl>
            <div><dt>Станок</dt><dd>{display("machine")} · {display("printExtension")}</dd></div>
            <div><dt>Упаковка</dt><dd>{display("packaging")}</dd></div>
            <div><dt>В коробке</dt><dd>{capacity}</dd></div>
          </dl>
        </div>
        {status}{arrow}
      </li>
    );
    return (
      <tr key={item.family?.baseSku ?? item.id} className={rowClass} onClick={open} onPointerEnter={() => onPreview?.(item)} onPointerLeave={onPreviewEnd} onFocus={() => onPreview?.(item)}>
        <td><div className="catalog-product">{photo}<div>{identity}{name}{source}</div></div></td>
        <td><div className="catalog-family-column">{members.map(member => <div key={member.id}>{market(member)}</div>)}</div></td>
        <td>{store}</td>
        <td>{display("machine")}</td>
        <td>{display("printExtension")}</td>
        <td>{display("packaging")}</td>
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
