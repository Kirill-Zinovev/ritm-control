import { labelCopyLimit } from "../../shared/labels";
import { MarketProduct } from "./MarketProduct";
import { useState } from "react";
import { PackageCheck } from "lucide-react";
import { maxReturnQty, sheetCount } from "../../shared/returns";
import { Button, Dialog } from "../ui";
import type { ReturnSearchSelection } from "./ReturnSearchResults";

export function ReturnBatchAcceptDialog({ entries, target, fromLabels, onClose, onConfirm, disabled }: {
  entries: ReturnSearchSelection[];
  target: string;
  fromLabels?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  const [checked, setChecked] = useState(false);
  const [labelled, setLabelled] = useState(false);
  const total = entries.reduce((sum, { qty }) => sum + qty, 0);
  const valid = total >= 1 && total <= (fromLabels ? labelCopyLimit : maxReturnQty) && entries.every(({ qty }) =>
    Number.isSafeInteger(qty) && qty > 0);
  const canConfirm = !disabled && valid && checked && labelled;

  return (
    <Dialog title="Добавить выбранные в короб" className="rv-batch-accept-dialog" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (canConfirm) onConfirm();
      }}>
        <div className="rv-batch-accept-target">
          <strong>{target}</strong>
          <span>{total} шт.</span>
        </div>
        {fromLabels && <p>После приёмки добавленные товары исчезнут из списка этикеток.</p>}
        <ul className="rv-batch-accept-items" aria-label="Товары для добавления">
          {entries.map(({ code, card, qty }) => {
            const count = sheetCount(card);
            return <li key={code} data-rv-market={card.market}>
              <MarketProduct product={card} />
              <div>
                <b>{qty} шт.</b>
                {count > 0 && <small>Листов на изделие · {count}</small>}
              </div>
            </li>;
          })}
        </ul>
        <div className="rv-batch-accept-checks">
          <label className="rv-check">
            <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => setChecked(event.target.checked)} />
            Комплектность всех изделий проверена
          </label>
          <label className="rv-check">
            <input type="checkbox" checked={labelled} disabled={disabled} onChange={(event) => setLabelled(event.target.checked)} />
            Этикетки наклеены на все изделия
          </label>
        </div>
        <div className="rv-footer">
          <Button onClick={onClose}>Отмена</Button>
          <Button primary type="submit" disabled={!canConfirm}>
            <PackageCheck size={18} aria-hidden="true" /> Добавить в короб · {total} шт.
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
