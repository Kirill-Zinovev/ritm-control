import React, { useState } from 'react';

export function selectionWithinRow(event) {
  if (!event.detail) return false;
  const selection = window.getSelection();
  return selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode);
}

export function useShipmentTitleCopy() {
  const [result, setResult] = useState(null);
  async function copyTitle(id, label) {
    setResult(null);
    try {
      await navigator.clipboard.writeText(label);
      setResult({ id, copied: true });
    } catch {
      setResult({ id, copied: false });
    }
  }
  return { result, copyTitle };
}

export function CopyShipmentTitle({id, label, stock, copy}) {
  const result = copy.result?.id === id ? copy.result : null;
  const copied = result?.copied === true;
  return <>
    <button className="shipment-copy" type="button" data-copied={copied}
      aria-label={`Скопировать название ${stock ? 'списка запасов' : 'поставки'} ${label}`}
      title={copied ? 'Название скопировано' : 'Скопировать название'}
      onClick={() => copy.copyTitle(id,label)}>{copied && <span aria-hidden="true">✓</span>}</button>
    {copied && <span className="sr-only" role="status">Название скопировано</span>}
    {result && !copied && <small className="error" role="alert">Выделите название и нажмите Ctrl+C.</small>}
  </>;
}
