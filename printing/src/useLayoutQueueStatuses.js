import { useEffect, useMemo, useState } from 'react';
import { exactLayoutIndex, layoutRequest, requiredLayoutExtensions, standaloneLayoutIndex } from './layout-status.mjs';

const empty = [];

export function useLayoutQueueStatuses(department, supplyId, enabled, reload, layoutReload) {
  const [snapshot,setSnapshot] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    let active;
    function load() {
      if (document.visibilityState === 'hidden') return;
      active?.abort();
      const request = new AbortController();
      active = request;
      layoutRequest({view:'status',signal:request.signal}).then(data => {
        if (!request.signal.aborted && Array.isArray(data.rows)) setSnapshot(data);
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
  },[enabled,department,supplyId,reload,layoutReload]);

  return useMemo(() => {
    const rows = (enabled && snapshot?.rows) || empty;
    return {
      index:exactLayoutIndex(rows,supplyId), standaloneVariants:standaloneLayoutIndex(rows),
      requiredExtensions:enabled ? requiredLayoutExtensions(snapshot?.requiredExtensions) : null,
    };
  },[snapshot,supplyId,enabled]);
}
