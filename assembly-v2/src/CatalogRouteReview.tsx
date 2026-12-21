import { AlertCircle, ArrowRight, Package, Truck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { catalogKey } from '../shared/catalog';
import { Button, Field } from './ui';

export type CatalogRouteRow = {
  id: string;
  kind: 'supply' | 'stock';
  name: string;
  from: 'roll' | 'box';
  to: 'roll' | 'box';
  fromCode: string;
  toCode: string;
  fromMachine?: string;
  quantity: number;
  blocked?: string;
  step?: number;
  lower?: number;
  upper?: number;
  sheetsPerUnit?: number;
  multiplicity?: number;
};

export type CatalogRoutePreview =
  | { status: 'ready'; rows: CatalogRouteRow[]; token: string }
  | { status: 'unavailable' };

export type CatalogRouteConfirmation = { token: string; choices: { id: string; quantity: number }[] };

type QuantitySelection = { mode: 'lower' | 'upper' | 'custom'; custom?: string };
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const units = (quantity: number) => `${number.format(quantity)} шт.`;
const department = (value: CatalogRouteRow['from'], code: string) => {
  const name = value === 'roll' ? 'Рулонная печать' : 'Бокс';
  return code ? `${name} · ${code}` : name;
};

export const blockedReasons: Record<string, string> = {
  assembly_unconfirmed_or_started: 'Позиция уже в работе у сборщиков или её состояние не подтверждено.',
  catalog_identity_unconfirmed: 'Не подтверждён магазин этого задания.',
  printing_started: 'По заданию уже есть работа в Печати.',
  printing_unconfirmed: 'Печать не подтвердила состояние задания. Обновите список.',
  source_position_unconfirmed: 'Не удалось однозначно определить исходное задание.',
  source_route_changed: 'Станок или расширение в задании изменились. Обновите список.',
  target_list_unconfirmed: 'В этой поставке пока нет списка для нужного участка.',
  target_multiplicity_missing: 'Заполните кратность для нового станка или подтвердите её в макете.',
  target_position_conflict: 'На участке назначения уже есть совпадающая позиция.',
  target_quantity_invalid: 'Количество не подходит для нового станка.',
};

function sheets(row: CatalogRouteRow, quantity: number) {
  if (!row.sheetsPerUnit || !row.multiplicity) return '';
  return `${number.format(quantity * row.sheetsPerUnit / row.multiplicity)} лист.`;
}

function maximumQuantity(row: CatalogRouteRow) {
  return row.kind === 'supply' ? 1_000_000 : Number.MAX_SAFE_INTEGER;
}

export function validQuantity(row: CatalogRouteRow, quantity: number) {
  return Number.isSafeInteger(quantity) && quantity > 0 && quantity <= maximumQuantity(row) && quantity % (row.step ?? 1) === 0;
}

export function automaticRoute(preview: CatalogRoutePreview): CatalogRouteConfirmation | undefined {
  if (preview.status !== 'ready' || !preview.rows.length) return;
  const ready = preview.rows.filter(row => !row.blocked);
  if (!ready.every(row => validQuantity(row, row.quantity))) return;
  return { token: preview.token, choices: ready.map(({ id, quantity }) => ({ id, quantity })) };
}

function selectedQuantity(row: CatalogRouteRow, selection?: QuantitySelection) {
  if (selection?.mode === 'lower') return row.lower;
  if (selection?.mode === 'upper') return row.upper;
  if (selection?.mode === 'custom') return Number(selection.custom);
  return row.quantity;
}

export function CatalogRouteReview({ rows, busy, error, onBack, onConfirm, savedRoute }: {
  rows: CatalogRouteRow[];
  busy: boolean;
  error: string;
  onBack(): void;
  onConfirm(choices: CatalogRouteConfirmation['choices']): void;
  savedRoute?: { machine: string; extension: string };
}) {
  const [selections, setSelections] = useState<Record<string, QuantitySelection>>({});
  const [checked, setChecked] = useState<string[]>([]);
  const intro = useRef<HTMLParagraphElement>(null);
  useEffect(() => { intro.current?.focus(); }, []);
  const movable = rows.filter(row => !row.blocked);
  const targets = savedRoute ? movable.filter(row => checked.includes(row.id)) : movable;
  function unchanged(row: CatalogRouteRow, quantity?: number) {
    return !!savedRoute && quantity === row.quantity && row.from === row.to &&
      catalogKey(row.fromMachine ?? '') === catalogKey(savedRoute.machine) &&
      catalogKey(row.fromCode) === catalogKey(savedRoute.extension);
  }
  const choices = targets.flatMap(row => {
    const quantity = selectedQuantity(row, selections[row.id]);
    return quantity !== undefined && validQuantity(row, quantity) && !unchanged(row, quantity) ? [{ id: row.id, quantity }] : [];
  });
  const canSubmit = !busy && choices.length === targets.length && (!savedRoute || choices.length > 0);

  return <form className="catalog-route-review" onSubmit={event => {
    event.preventDefault();
    if (canSubmit) onConfirm(choices);
  }}>
    <div className="catalog-editor-body catalog-route-review-body">
      <p className="muted catalog-route-intro" ref={intro} tabIndex={-1}>
        {savedRoute
          ? 'Выберите задания, к которым нужно применить станок и расширение из карточки. Количество можно изменить с учётом кратности.'
          : 'Проверьте поставки и запасы, которых коснётся изменение. Количество можно изменить с учётом новой кратности.'}
      </p>
      {error && <p className="status-error" role="alert">{error}</p>}
      {rows.map((row, index) => {
        const selection = selections[row.id];
        const quantity = selectedQuantity(row, selection);
        const compatible = validQuantity(row, row.quantity);
        const selected = !savedRoute || checked.includes(row.id);
        const setSelection = (value: QuantitySelection) => setSelections(current => ({ ...current, [row.id]: value }));
        const options = [
          { mode: 'lower' as const, label: 'Округлить вниз', value: row.lower },
          { mode: 'upper' as const, label: 'Округлить вверх', value: row.upper },
        ].flatMap(option => option.value !== undefined && option.value !== row.quantity && validQuantity(row, option.value)
          ? [{ ...option, value: option.value }]
          : []);
        const KindIcon = row.kind === 'stock' ? Package : Truck;
        return <section className="catalog-route-row" key={row.id} aria-label={row.name}>
          <div className="catalog-route-row-head">
            <div className="catalog-route-row-name">
              {savedRoute && !row.blocked && <input type="checkbox" checked={selected} disabled={busy}
                aria-label={`Изменить задание «${row.name}»`} onChange={event => {
                  const include = event.currentTarget.checked;
                  setChecked(current => include ? [...current, row.id] : current.filter(id => id !== row.id));
                }}/>}
              <span className="catalog-route-kind"><KindIcon size={15} aria-hidden="true"/>{row.kind === 'stock' ? 'Запасы' : 'Поставка'}</span>
              <h3>{row.name}</h3>
            </div>
            <span className="catalog-route-current">Сейчас <strong>{units(row.quantity)}</strong></span>
          </div>
          <div className="catalog-route-direction"><span>{department(row.from, row.fromCode)}</span><ArrowRight size={14} aria-label="в"/><span>{department(row.to, row.toCode)}</span></div>
          {row.blocked ? <p className="catalog-route-message is-warning"><AlertCircle size={16} aria-hidden="true"/>{blockedReasons[row.blocked] ?? row.blocked}</p>
            : selected && (row.step || savedRoute) && <fieldset className="catalog-route-choices" disabled={busy}>
                <legend>{savedRoute ? 'Новое количество' : 'Количество после переноса'}</legend>
                {!compatible && <p className="catalog-route-reason">
                  {sheets(row, row.quantity) ? `${units(row.quantity)} — ${sheets(row, row.quantity)} ` : ''}
                  Количество должно быть кратно {number.format(row.step ?? 1)}.
                </p>}
                <div className="catalog-route-option-list">
                  {compatible && !unchanged(row, row.quantity) && <label className="catalog-route-option">
                    <input type="radio" name={`catalog-route-${index}`} checked={!selection} onChange={() => setSelections(current => {
                      const next = { ...current };
                      delete next[row.id];
                      return next;
                    })}/>
                    <span>Оставить количество <strong>{units(row.quantity)}</strong></span>
                  </label>}
                  {options.map(option => <label className="catalog-route-option" key={option.mode}>
                    <input type="radio" name={`catalog-route-${index}`} checked={selection?.mode === option.mode}
                      onChange={() => setSelection({ mode: option.mode })}/>
                    <span>{option.label}<strong>{units(option.value)}{sheets(row, option.value) && ` · ${sheets(row, option.value)}`}</strong></span>
                  </label>)}
                </div>
                <Field label="Другое количество, шт." type="number" min={row.step ?? 1} max={maximumQuantity(row)} step={row.step ?? 1}
                  placeholder={row.step ? `Кратно ${number.format(row.step)}` : 'Количество'} value={selection?.mode === 'custom' ? selection.custom ?? '' : ''}
                  disabled={busy} onChange={event => setSelection({ mode: 'custom', custom: event.target.value })}
                  error={selection?.mode === 'custom' && !!selection.custom && !validQuantity(row, quantity ?? 0)
                    ? (row.step ? `Введите положительное количество, кратное ${number.format(row.step)}.` : 'Введите положительное целое количество.') : undefined}
                  hint={unchanged(row, quantity) ? 'Станок и расширение совпадают с карточкой. Укажите новое количество.' : undefined}/>
              </fieldset>}
        </section>;
      })}
    </div>
    <div className="catalog-editor-footer">
      <div>
        <Button onClick={onBack} disabled={busy}>Назад к карточке</Button>
        <Button primary type="submit" disabled={!canSubmit}>
          {busy ? 'Сохраняем…' : savedRoute ? 'Применить изменения' : movable.length ? 'Сохранить и перенести' : 'Сохранить карточку'}
        </Button>
      </div>
    </div>
  </form>;
}
