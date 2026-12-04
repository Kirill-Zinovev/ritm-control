import React, { useState } from 'react';

export const defaultLayoutDisableReason = 'Макет не актуален';

export function LayoutCatalogState({row}) {
  return row.disabled === true
    ? <span className="layout-state designer">Отключён</span>
    : <span className="layout-state approved">Действует</span>;
}

export function LayoutCatalogAvailability({row, editable, onUpdate}) {
  const [reason,setReason] = useState(null);
  const disabled = row.disabled === true;
  const disableReason = row.disableReason || row.disabledReason;

  async function save(nextDisabled) {
    const result = await onUpdate(row,'set-availability',{
      expectedAvailabilityRevision:row.availabilityRevision ?? 0,
      disabled:nextDisabled,
      ...(nextDisabled ? {reason:reason.trim()} : {}),
    });
    if (result === 'saved' || result === 'conflict') setReason(null);
  }

  return <div className="layout-availability">
    {disabled && disableReason && <p className="quiet">Причина отключения · {disableReason}</p>}
    {editable && (disabled
      ? <button type="button" className="outline" onClick={() => void save(false)}>Включить макет</button>
      : reason === null
        ? <button type="button" className="outline" onClick={() => setReason(defaultLayoutDisableReason)}>Отключить макет</button>
        : <form onSubmit={event => {
          event.preventDefault();
          if (reason.trim()) void save(true);
        }}>
          <label>Причина отключения<input autoFocus required maxLength={240} value={reason}
            onChange={event => setReason(event.target.value)}/></label>
          <div className="layout-create-actions">
            <button type="submit" className="primary" disabled={!reason.trim()}>Отключить</button>
            <button type="button" className="outline" onClick={() => setReason(null)}>Отмена</button>
          </div>
        </form>)}
  </div>;
}
