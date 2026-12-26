import { useId } from "react";
import { AlertCircle, ArrowRight, Barcode, ChevronDown, Minus, PackageCheck, Plus, Printer } from "lucide-react";
import { labelBatchLimit, labelCopyLimit } from "../../shared/labels";
import { missingLabelFields } from "../../shared/product-label-fields";
import { catalogBaseSku } from "../../shared/catalog-family";
import { maxReturnQty, returnBarcodeChoices, type ReturnSearchCard } from "../../shared/returns";
import type { WithCatalogThumbnail } from "../catalog-client";
import { ProductPhoto } from "../ProductPhoto";
import { Button } from "../ui";
import { MarketBadge } from "./MarketProduct";

export type ReturnSearchResultCard = WithCatalogThumbnail<ReturnSearchCard>;
export type ReturnSearchResultRow = {
  code: string;
  matches: ReturnSearchResultCard[];
  card: ReturnSearchResultCard | null;
  quantity?: string;
  selected?: boolean;
  verified?: boolean;
};
export type ReturnSearchSelection = { code: string; card: ReturnSearchResultCard; qty: number };
type ResultActions = {
  disabled?: boolean;
  onChoose: (code: string, card: ReturnSearchResultCard) => void;
  onVerified?: (code: string, verified: boolean) => void;
  onQuantity: (code: string, value: string) => void;
  onSelect: (code: string, selected: boolean) => void;
  onOpen: (card: ReturnSearchResultCard, qty: number) => void;
};

function resultQuantity(value = "1"): number | null {
  const qty = Number(value);
  return /^\d+$/.test(value) && qty >= 1 && qty <= maxReturnQty ? qty : null;
}

function productName(card: ReturnSearchResultCard) {
  return [card.sku, card.market, "магазин " + (card.store || "не указан")].join(", ");
}

function ResultProduct({ card, code, issue }: { card?: ReturnSearchResultCard; code?: string; issue?: string }) {
  return (
    <div className="rv-search-result-product">
      {card && <ProductPhoto importId={card.importId} id={card.photoId} sku={card.sku}
        sourceUrl={card.photoUrl} thumbnailUrl={card.thumbnailUrl || undefined} />}
      <div className="rv-result-product-copy">
        <strong>{code || card?.sku}</strong>
        {card?.name && <span className="rv-result-name" title={card.name}>{card.name}</span>}
        {issue && <small className="rv-result-warning"><AlertCircle size={13} />{issue}</small>}
      </div>
    </div>
  );
}

function ResultMarket({ row, card, disabled, onChoose }: {
  row: ReturnSearchResultRow; card: ReturnSearchResultCard;
} & Pick<ResultActions, "disabled" | "onChoose">) {
  const changeable = row.matches.length > 1;
  return (
    <div className={"rv-result-market" + (changeable ? " rv-result-market-select" : "")} data-rv-market={card.market}>
      <MarketBadge market={card.market} store={card.store} />
      {changeable && <>
        <ChevronDown size={14} aria-hidden="true" />
        <select aria-label={"Маркетплейс и магазин " + card.sku} disabled={disabled} value={card.id}
          onChange={event => {
            const next = row.matches.find(item => item.id === event.target.value);
            if (next) onChoose(row.code, next);
          }}>
          {row.matches.map(item => <option key={item.id} value={item.id}>
            {item.market} · Магазин {item.store || "не указан"} · {item.sku} · {item.barcode || "Нет штрихкода"}
          </option>)}
        </select>
      </>}
    </div>
  );
}

function ResultBarcode({ card, row, disabled, onChoose }: {
  card: ReturnSearchResultCard; row: ReturnSearchResultRow;
} & Pick<ResultActions, "disabled" | "onChoose">) {
  const variants = returnBarcodeChoices(card);
  return (
    <div className="rv-result-barcode">
      {variants.length > 1 ? (
        <select aria-label={"Баркод варианта " + productName(card)} value={card.barcode}
          disabled={disabled} className="rv-result-barcode-select"
          onChange={event => onChoose(row.code, { ...card, barcode: event.target.value })}>
          {!card.barcode && <option value="" disabled>Выберите баркод</option>}
          {variants.map(barcode => <option key={barcode} value={barcode}>{barcode}</option>)}
        </select>
      ) : <span className="rv-result-code"><Barcode size={16} aria-hidden="true" />{card.barcode || "Нет штрихкода"}</span>}
      {card.wbCode && <small>Код WB {card.wbCode}</small>}
    </div>
  );
}

function ResolvedResult({ row, card, disabled, onChoose, onVerified, onQuantity, onSelect, onOpen }: {
  row: ReturnSearchResultRow; card: ReturnSearchResultCard;
} & ResultActions) {
  const id = useId();
  const qty = resultQuantity(row.quantity);
  const missing = missingLabelFields(card, true);
  const selected = row.selected !== false && missing.length === 0;
  const name = productName(card);

  return (
    <li className="rv-search-result-row rv-result-grid rv-result-resolved" data-rv-market={card.market}>
      <label className="rv-search-result-select">
        <input type="checkbox" aria-label={"Выбрать " + name}
          aria-describedby={missing.length ? id + "-label" : undefined}
          checked={selected} disabled={disabled || missing.length > 0}
          onChange={event => onSelect(row.code, event.target.checked)} />
      </label>
      <ResultProduct card={card} />
      <ResultMarket row={row} card={card} disabled={disabled} onChoose={onChoose} />
      <ResultBarcode row={row} card={card} disabled={disabled} onChoose={onChoose} />
      <div className="rv-quantity rv-result-quantity">
        <label className="rv-result-mobile-label" htmlFor={id + "-quantity"}>Кол-во, шт.</label>
        <div>
          <button type="button" aria-label={"Уменьшить количество " + name}
            disabled={disabled || qty === null || qty <= 1}
            onClick={() => { if (qty !== null) onQuantity(row.code, String(qty - 1)); }}><Minus size={16} /></button>
          <input id={id + "-quantity"} inputMode="numeric" aria-label={"Количество " + name}
            aria-invalid={qty === null} aria-describedby={qty === null ? id + "-qty" : undefined}
            value={row.quantity ?? "1"} disabled={disabled}
            onFocus={event => event.target.select()} onChange={event => onQuantity(row.code, event.target.value.trim())} />
          <button type="button" aria-label={"Увеличить количество " + name}
            disabled={disabled || qty === null || qty >= maxReturnQty}
            onClick={() => { if (qty !== null) onQuantity(row.code, String(qty + 1)); }}><Plus size={16} /></button>
        </div>
      </div>
      <div className="rv-result-verify">
        {onVerified && <label className="rv-check rv-verify">
          <input type="checkbox" checked={!!row.verified} disabled={disabled || !qty || !!missing.length}
            onChange={event => onVerified(row.code, event.target.checked)} />
          {row.verified ? "Проверено" : "Проверить"}
        </label>}
      </div>
      <Button className="rv-result-open" aria-label={"Открыть товар " + name} disabled={disabled || qty === null}
        onClick={() => { if (qty !== null) onOpen(card, qty); }}>Открыть <ArrowRight size={15} /></Button>
      {!!missing.length && <small id={id + "-label"} className="rv-result-row-message">
        Для этикетки нужно заполнить: {missing.join(", ")}.
      </small>}
      {qty === null && <small id={id + "-qty"} className="rv-result-row-message">Введите от 1 до {maxReturnQty} шт.</small>}
    </li>
  );
}

function MarketChoices({ cards, code, disabled, onChoose }: {
  cards: ReturnSearchResultCard[];
  code: string;
  disabled?: boolean;
  onChoose: (card: ReturnSearchResultCard) => void;
}) {
  const first = cards[0];
  return (
    <div className="rv-result-choices" role="group" aria-label={"Выберите товар и магазин " + code}>
      {cards.map(card => {
        const distinct = catalogBaseSku(card.sku, card.market) !== catalogBaseSku(first.sku, first.market);
        const detail = distinct ? card.sku : "";
        const barcodes = returnBarcodeChoices(card);
        return (
          <button key={card.id} type="button" className="rv-result-choice" data-rv-market={card.market}
            aria-label={"Выбрать " + productName(card)} title={[card.sku, card.name, card.barcode, card.wbCode && "Код WB " + card.wbCode].filter(Boolean).join(" · ")}
            disabled={disabled} onClick={() => onChoose(card)}>
            <span className="rv-result-choice-market"><span className="rv-result-radio" aria-hidden="true" />
              <MarketBadge market={card.market} store={card.store} /></span>
            <span className="rv-result-choice-code">
              <span className={"rv-result-code" + (!barcodes.length ? " rv-result-code-missing" : "")}><Barcode size={15} aria-hidden="true" />{card.barcode || (barcodes.length ? "Выберите баркод" : "Нет штрихкода")}</span>
              {card.wbCode && <small>Код WB {card.wbCode}</small>}
              {detail && <small className="rv-result-choice-name" title={detail}>{detail}</small>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function ReturnSingleMatches({ cards, disabled, onChoose }: {
  cards: ReturnSearchResultCard[];
  disabled?: boolean;
  onChoose: (card: ReturnSearchResultCard) => void;
}) {
  const groups = new Map<string, ReturnSearchResultCard[]>();
  for (const card of cards) {
    const key = catalogBaseSku(card.sku, card.market) || card.id;
    const group = groups.get(key);
    if (group) group.push(card);
    else groups.set(key, [card]);
  }
  return (
    <section className="rv-result-workspace rv-single-matches" aria-label="Выберите товар и магазин">
      <header className="rv-search-results-header"><h3>Выберите товар и магазин</h3></header>
      <div className="rv-result-table">
        <div className="rv-single-match-grid rv-result-table-head"><span>Товар</span><span>Маркетплейс / магазин и штрихкод</span></div>
        <ol className="rv-search-result-list">
          {[...groups.entries()].map(([key, group]) => (
            <li className="rv-search-result-row rv-result-unresolved rv-single-match-grid" key={key}>
              <ResultProduct card={group[0]} code={key} />
              <MarketChoices cards={group} code={key} disabled={disabled} onChoose={onChoose} />
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function UnresolvedResult({ row, disabled, onChoose }: {
  row: ReturnSearchResultRow;
} & Pick<ResultActions, "disabled" | "onChoose">) {
  const first = row.matches[0];
  return (
    <li className={"rv-search-result-row rv-result-grid rv-result-unresolved" + (!first ? " rv-result-not-found" : "")}>
      <label className="rv-search-result-select"><input type="checkbox" checked={false} disabled
        aria-label={"Нельзя выбрать " + row.code + " до уточнения"} readOnly /></label>
      <ResultProduct card={first} code={row.code}
        issue={first ? "Выберите товар и магазин" : "Не найден в справочнике"} />
      {first && <MarketChoices cards={row.matches} code={row.code} disabled={disabled} onChoose={card => onChoose(row.code, card)} />}
      {first && <span className="rv-result-pending">После выбора</span>}
    </li>
  );
}

export function ReturnSearchResults({
  rows, onPdf, onPrint, onQueue, onAccept, acceptDisabled, onSelectAll, ...actions
}: ResultActions & {
  rows: ReturnSearchResultRow[];
  onPdf?: (entries: ReturnSearchSelection[]) => void;
  onPrint: (entries: ReturnSearchSelection[]) => void;
  onQueue: (entries: ReturnSearchSelection[]) => void;
  onAccept: (entries: ReturnSearchSelection[]) => void;
  acceptDisabled?: boolean;
  onSelectAll?: (selected: boolean) => void;
}) {
  const found = rows.filter(row => row.card).length;
  const clarify = rows.filter(row => !row.card && row.matches.length > 0).length;
  const eligible = rows.filter(row => row.card && missingLabelFields(row.card, true).length === 0);
  const selected = eligible.filter(row => row.selected !== false);
  const entries = selected.flatMap(({ code, card, quantity }) => {
    const qty = resultQuantity(quantity);
    return card && qty !== null ? [{ code, card, qty }] : [];
  });
  const total = entries.reduce((sum, entry) => sum + entry.qty, 0);
  const canQueue = !actions.disabled && total > 0 && entries.length === selected.length;
  const canPrint = canQueue && entries.length <= labelBatchLimit && total <= labelCopyLimit;
  const canAccept = canQueue && !acceptDisabled && total <= maxReturnQty;
  const allSelected = eligible.length > 0 && selected.length === eligible.length;
  function selectAll(include: boolean) {
    if (onSelectAll) onSelectAll(include);
    else for (const row of eligible) actions.onSelect(row.code, include);
  }
  return (
    <section className="rv-search-results rv-result-workspace" aria-label="Результаты поиска">
      <header className="rv-search-results-header">
        <h3>Результаты поиска</h3>
        <div className="rv-search-results-counts">
          <span>Найдено <strong>{found}</strong></span>
          <span className={clarify ? "rv-result-count-warning" : undefined}>Уточнить <strong>{clarify}</strong></span>
          <span>Не найдено <strong>{rows.length - found - clarify}</strong></span>
        </div>
      </header>
      <div className="rv-result-table">
        <div className="rv-result-grid rv-result-table-head">
          <label className="rv-result-all">
            <input type="checkbox" ref={element => { if (element) element.indeterminate = selected.length > 0 && !allSelected; }}
              checked={allSelected} disabled={actions.disabled || !eligible.length}
              onChange={event => selectAll(event.target.checked)} aria-label="Выбрать все" />
            <span className="rv-result-mobile-label">Выбрать все</span>
          </label>
          <span>Товар</span><span>Маркетплейс / магазин</span><span>Штрихкод</span>
          <span>Кол-во, шт.</span><span>Проверка</span><span>Действие</span>
        </div>
        <ol className="rv-search-result-list">
          {rows.map(row => row.card
            ? <ResolvedResult key={row.code} row={row} card={row.card} {...actions} />
            : <UnresolvedResult key={row.code} row={row} {...actions} />)}
        </ol>
      </div>
      <div className="rv-footer rv-search-result-footer rv-result-bottom">
        <div className="rv-result-summary">
          <strong>Выбрано · {selected.length} поз. · {total} шт.</strong>
          {clarify > 0 && <span className="rv-result-warning"><AlertCircle size={15} />Требуют выбора: {clarify}</span>}
        </div>
        <div className="rv-result-buttons">
          <Button disabled={actions.disabled || !selected.length} onClick={() => selectAll(false)}>Снять выбор</Button>
          <Button disabled={!canQueue} onClick={() => { if (canQueue) onQueue(entries); }}>
            <Barcode size={18} aria-hidden="true" />В список этикеток
          </Button>
          <Button className="rv-result-print" disabled={!canPrint} onClick={() => onPrint(entries)}>
            <Printer size={18} aria-hidden="true" />Печать ШК · {total} шт.
          </Button>
          {onPdf && <Button disabled={!canQueue} onClick={() => onPdf(entries)}>Этикетки PDF · {total} шт.</Button>}
          <Button primary disabled={!canAccept} onClick={() => { if (canAccept) onAccept(entries); }}>
            <PackageCheck size={18} aria-hidden="true" />Добавить в короб · {total} шт.
          </Button>
        </div>
        {total > maxReturnQty && <p className="rv-search-result-issue">За раз можно добавить в короб до {maxReturnQty} шт.</p>}
        {total > labelCopyLimit && <p className="rv-search-result-issue">За одну печать можно подготовить до {labelCopyLimit} этикеток.</p>}
      </div>
    </section>
  );
}
