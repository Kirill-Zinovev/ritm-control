import { useEffect, useMemo, useState } from 'react';
import { exactLayoutIndex, layoutRequest } from './layout-status.mjs';

const empty = [];

export function useLayoutQueueStatuses(department, supplyId, enabled, reload) {
  const [rows,setRows] = useState(empty);
  useEffect(() => {
    if (!enabled) return;
    let active;
    function load() {
      if (document.visibilityState === 'hidden') return;
      active?.abort();
      const request = new AbortController();
      active = request;
      layoutRequest({view:'status',signal:request.signal}).then(data => {
        if (!request.signal.aborted && Array.isArray(data.rows)) setRows(data.rows);
      }).catch(() => { /* Keep the last confirmed layout states while the separate layout endpoint is unavailable. */ });
    }
    load();
    const timer = setInterval(load,30_000);
    window.addEventListener('focus',load);
    return () => {
      active?.abort();
      clearInterval(timer);
      window.removeEventListener('focus',load);
    };
  },[enabled,department,supplyId,reload]);

  return useMemo(() => exactLayoutIndex(enabled ? rows : empty,supplyId),[rows,supplyId,enabled]);
}
