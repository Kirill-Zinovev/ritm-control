import { useId } from "react";
import { ArrowRight, Barcode, Minus, PackageCheck, Plus } from "lucide-react";
import { missingLabelFields } from "../../shared/product-label-fields";
import { maxReturnQty, sheetCount, type ReturnSearchCard } from "../../shared/returns";
import type { WithCatalogThumbnail } from "../catalog-client";
import { ProductPhoto } from "../ProductPhoto";
import { Button } from "../ui";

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

function ResultProduct({ card }: { card: ReturnSearchResultCard }) {
  return (
    <span className="rv-search-result-product">
      <ProductPhoto
        importId={card.importId}
        id={card.photoId}
        sku={card.sku}
        sourceUrl={card.photoUrl}
        thumbnailUrl={card.thumbnailUrl || undefined}
      />
      <span className="rv-search-result-copy">
        <strong>{card.sku}</strong>
        {card.name && <span>{card.name}</span>}
        <small>
          {card.market} · Магазин {card.store || "не указан"}{card.barcode && " · " + card.barcode}
        </small>
      </span>
    </span>
  );
}

function ResolvedResult({
  row,
  card,
  disabled,
  onChoose,
  onVerified,
  onQuantity,
  onSelect,
  onOpen,
}: {
  row: ReturnSearchResultRow;
  card: ReturnSearchResultCard;
} & Pick<ResultActions, "disabled" | "onChoose" | "onVerified" | "onQuantity" | "onSelect" | "onOpen">) {
  const id = useId();
  const qty = resultQuantity(row.quantity);
  const missing = missingLabelFields(card, true);
  const variants = [...new Set(card.wbExport?.barcodes.filter(Boolean) ?? [])];
  const selected = row.selected !== false && missing.length === 0;
  const missingSheets = selected && !sheetCount(card);
  const name = `${card.sku}, ${card.market}, магазин ${card.store || "не указан"}`;

  return (
    <li className="rv-search-result-row rv-search-result-row-resolved">
      <label className="rv-search-result-select">
        <input
          type="checkbox"
          aria-label={`Выбрать ${name}`}
          aria-describedby={missing.length ? `${id}-label` : missingSheets ? `${id}-sheets` : undefined}
          checked={selected}
          disabled={disabled || missing.length > 0}
          onChange={(event) => onSelect(row.code, event.target.checked)}
        />
      </label>
      <div className="rv-search-result-detail">
        <ResultProduct card={card} />
        {row.matches.length > 1 && (
          <label className="rv-search-result-variant">
            Магазин
            <select disabled={disabled} value={card.id} onChange={event => {
              const next = row.matches.find(item => item.id === event.target.value);
              if (next) onChoose(row.code, next);
            }}>
              {row.matches.map(item => (
                <option key={item.id} value={item.id}>
                  {item.market} · Магазин {item.store || "не указан"} · {item.barcode || "Нет штрихкода"}
                </option>
              ))}
            </select>
          </label>
        )}
        {variants.length > 1 && (
          <label className="rv-search-result-variant">
            Баркод варианта
            <select
              aria-label={`Баркод варианта ${name}`}
              value={card.barcode}
              disabled={disabled}
              onChange={(event) => onChoose(row.code, { ...card, barcode: event.target.value })}
            >
              {!card.barcode && (
                <option value="" disabled>
                  Выберите баркод
                </option>
              )}
              {[...new Set([card.barcode, ...variants])].filter(Boolean).map((barcode) => (
                <option key={barcode} value={barcode}>
                  {barcode}
                </option>
              ))}
            </select>
          </label>
        )}
        {missing.length > 0 && (
          <small id={`${id}-label`} className="rv-search-result-issue">
            Для этикетки нужно заполнить: {missing.join(", ")}.
          </small>
        )}
        {missingSheets && (
          <small id={`${id}-sheets`} className="rv-search-result-issue">
            Для добавления в короб заполните число листов в справочнике.
          </small>
        )}
      </div>
      <div className="rv-search-result-actions">
        <div className="rv-quantity">
          <label htmlFor={`${id}-quantity`}>Кол-во, шт.</label>
          <div>
            <button
              type="button"
              aria-label={`Уменьшить количество ${name}`}
              disabled={disabled || qty === null || qty <= 1}
              onClick={() => {
                if (qty !== null) onQuantity(row.code, String(qty - 1));
              }}
            >
              <Minus size={16} aria-hidden="true" />
            </button>
            <input
              id={`${id}-quantity`}
              inputMode="numeric"
              aria-label={`Количество ${name}`}
              aria-invalid={qty === null}
              aria-describedby={qty === null ? `${id}-qty` : undefined}
              value={row.quantity ?? "1"}
              disabled={disabled}
              onFocus={(event) => event.target.select()}
              onChange={(event) => onQuantity(row.code, event.target.value.trim())}
            />
            <button
              type="button"
              aria-label={`Увеличить количество ${name}`}
              disabled={disabled || qty === null || qty >= maxReturnQty}
              onClick={() => {
                if (qty !== null) onQuantity(row.code, String(qty + 1));
              }}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        {onVerified && (
          <label className="rv-check rv-verify">
            <input
              type="checkbox"
              checked={!!row.verified}
              disabled={disabled || !qty || !sheetCount(card) || !!missing.length}
              onChange={(event) => onVerified(row.code, event.target.checked)}
            />
            {row.verified ? "Проверено" : "Проверить"}
          </label>
        )}
        <Button
          aria-label={`Открыть товар ${name}`}
          disabled={disabled || qty === null}
          onClick={() => {
            if (qty !== null) onOpen(card, qty);
          }}
        >
          Открыть <ArrowRight size={16} aria-hidden="true" />
        </Button>
        {qty === null && (
          <small id={`${id}-qty`} className="rv-search-result-issue">
            Введите от 1 до {maxReturnQty} шт.
          </small>
        )}
      </div>
    </li>
  );
}

function UnresolvedResult({
  row,
  disabled,
  onChoose,
}: {
  row: ReturnSearchResultRow;
} & Pick<ResultActions, "disabled" | "onChoose">) {
  const foundMatches = row.matches.length > 0;
  return (
    <li className="rv-search-result-row rv-search-result-row-unresolved">
      <div className="rv-search-result-heading">
        <strong>{row.code}</strong>
        <small>{foundMatches ? "Выберите товар и магазин" : "Не найден в справочнике"}</small>
      </div>
      {foundMatches && (
        <ul className="rv-search-result-matches">
          {row.matches.map((card) => (
            <li key={card.id}>
              <Button
                aria-label={`Выбрать ${card.sku}, ${card.market}, магазин ${card.store || "не указан"}`}
                disabled={disabled}
                onClick={() => onChoose(row.code, card)}
              >
                <ResultProduct card={card} />
                <ArrowRight size={16} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function ReturnSearchResults({
  rows,
  onPdf,
  onQueue,
  onAccept,
  acceptDisabled,
  onSelectAll,
  ...actions
}: ResultActions & {
  rows: ReturnSearchResultRow[];
  onPdf?: (entries: ReturnSearchSelection[]) => void;
  onQueue: (entries: ReturnSearchSelection[]) => void;
  onAccept: (entries: ReturnSearchSelection[]) => void;
  acceptDisabled?: boolean;
  onSelectAll?: (selected: boolean) => void;
}) {
  const found = rows.filter((row) => row.card).length;
  const clarify = rows.filter((row) => !row.card && row.matches.length > 0).length;
  const eligible = rows.filter((row) => row.card && missingLabelFields(row.card, true).length === 0);
  const selected = eligible.filter((row) => row.selected !== false);
  const entries = selected.flatMap(({ code, card, quantity }) => {
    const qty = resultQuantity(quantity);
    return card && qty !== null ? [{ code, card, qty }] : [];
  });
  const total = entries.reduce((sum, entry) => sum + entry.qty, 0);
  const canQueue = !actions.disabled && total > 0 && entries.length === selected.length;
  const missingSheets = selected.some((row) => !sheetCount(row.card));
  const canAccept = canQueue && !acceptDisabled && total <= maxReturnQty && !missingSheets;
  const allSelected = eligible.length > 0 && selected.length === eligible.length;
  function selectAll(include: boolean) {
    if (onSelectAll) onSelectAll(include);
    else for (const row of eligible) actions.onSelect(row.code, include);
  }

  return (
    <section className="rv-search-results" aria-label="Результаты поиска">
      <header className="rv-search-results-header">
        <h3>Результаты поиска</h3>
        <div className="rv-search-results-counts">
          <span>
            Найдено <strong>{found}</strong>
          </span>
          <span>
            Уточнить <strong>{clarify}</strong>
          </span>
          <span>
            Не найдено <strong>{rows.length - found - clarify}</strong>
          </span>
        </div>
      </header>
      {eligible.length > 0 && (
        <label className="rv-check rv-search-results-select-all">
          <input
            type="checkbox"
            ref={(element) => {
              if (element) element.indeterminate = selected.length > 0 && !allSelected;
            }}
            checked={allSelected}
            disabled={actions.disabled}
            onChange={(event) => selectAll(event.target.checked)}
          />
          Выбрать все
        </label>
      )}
      <ol className="rv-search-result-list">
        {rows.map((row) =>
          row.card ? (
            <ResolvedResult key={row.code} row={row} card={row.card} {...actions} />
          ) : (
            <UnresolvedResult key={row.code} row={row} {...actions} />
          ),
        )}
      </ol>
      <div className="rv-footer rv-search-result-footer">
        <strong>
          Выбрано · {selected.length} поз. · {total} шт.
        </strong>
        <Button
          disabled={!canQueue}
          onClick={() => {
            if (canQueue) onQueue(entries);
          }}
        >
          <Barcode size={18} aria-hidden="true" />В список этикеток
        </Button>
        {onPdf && (
          <Button disabled={!canQueue} onClick={() => onPdf(entries)}>
            Этикетки PDF · {total} шт.
          </Button>
        )}
        <Button
          primary
          disabled={!canAccept}
          onClick={() => {
            if (canAccept) onAccept(entries);
          }}
        >
          <PackageCheck size={18} aria-hidden="true" />
          Добавить в короб · {total} шт.
        </Button>
      </div>
      {total > maxReturnQty && (
        <p className="rv-search-result-issue">За раз можно добавить в короб до {maxReturnQty} шт.</p>
      )}
      {missingSheets && (
        <p className="rv-search-result-issue">Для добавления в короб снимите выбор с товаров без числа листов.</p>
      )}
    </section>
  );
}
