import { useEffect, useMemo, useState } from 'react';
import { exactLayoutIndex, layoutRequest, requiredLayoutExtensions, standaloneLayoutIndex } from './layout-status.mjs';

const empty = [];

export function useLayoutQueueStatuses(department, supplyId, enabled, reload, layoutReload) {
  const [snapshot,setSnapshot] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    let active;
    let last = 0;
    function load() {
      if (document.visibilityState === 'hidden' || active || Date.now() - last < 5000) return;
      const request = new AbortController();
      active = request;
      last = Date.now();
      layoutRequest({view:'status',signal:request.signal}).then(data => {
        if (!request.signal.aborted && Array.isArray(data.rows)) setSnapshot(data);
      }).catch(() => { /* Keep the last confirmed layout states while the separate layout endpoint is unavailable. */ })
        .finally(() => { if (active === request) active = undefined; });
    }
    const visibility = () => {
      if (document.hidden) { active?.abort(); active = undefined; last = 0; }
      else load();
    };
    load();
    const timer = setInterval(load,30_000);
    window.addEventListener('focus',load);
    document.addEventListener('visibilitychange',visibility);
    return () => {
      active?.abort();
      clearInterval(timer);
      window.removeEventListener('focus',load);
      document.removeEventListener('visibilitychange',visibility);
    };
  },[enabled,department,reload,layoutReload]);

  return useMemo(() => {
    const rows = (enabled && snapshot?.rows) || empty;
    return {
      index:exactLayoutIndex(rows,supplyId), standaloneVariants:standaloneLayoutIndex(rows),
      requiredExtensions:enabled ? requiredLayoutExtensions(snapshot?.requiredExtensions) : null,
    };
  },[snapshot,supplyId,enabled]);
}
