import { watchChanges, connected } from "./changeHints.js";
import { useEffect, useEffectEvent, useRef } from 'react';

const pollInterval = 3000;

export function useCatalogRevision(url, enabled, onChange) {
  const notify = useEffectEvent(onChange);
  const observed = useRef(null);
  useEffect(() => {
    if (!enabled) return;
    let active;
    let timer;
    let revision = observed.current?.url === url ? observed.current.revision : undefined;
    let layouts = observed.current?.url === url ? observed.current.layouts : undefined;
    let stopped = false;
    let hinted = false;
    let pending = false;

    function pause() {
      clearTimeout(timer);
      active?.abort();
      active = undefined;
    }

    async function check() {
      if (active) { pending = true; return; }
      if (stopped || document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      pending = false;
      const request = new AbortController();
      active = request;
      try {
        const response = await fetch(url,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(10000)]),cache:'no-store'});
        if (request.signal.aborted) return;
        if (!response.ok) {
          if (response.status === 401) stopped = true;
          return;
        }
        const data = await response.json();
        if (request.signal.aborted) return;
        const next = data?.catalogRevision;
        if (typeof next !== 'string' || !next) {
          if (revision === undefined) stopped = true;
          return;
        }
        const nextLayouts = data.layoutRevision;
        // The first observation belongs to the initial load. A concurrent
        // change hint still requires reconciliation, even on the first read.
        const initial = revision === undefined && !hinted;
        if (initial || ((next !== revision || layouts !== nextLayouts || hinted) &&
            notify({workspace:next !== revision || hinted, layouts:layouts !== nextLayouts || hinted}) !== false)) {
          hinted = false;
          revision = next;
          layouts = nextLayouts;
          observed.current = {url, revision, layouts};
        }
      } catch {
        // The last loaded workspace stays usable while polling is unavailable.
      } finally {
        if (active === request) {
          active = undefined;
          if (!stopped && document.visibilityState === 'visible') timer = setTimeout(check,pending ? 100 : connected() ? 12000 : pollInterval);
        }
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'visible') void check();
      else pause();
    }

    const unwatch = watchChanges(["catalog","printing","layouts","main"], changes => {
      if (revision === undefined && !changes.includes("reconnect")) hinted = true;
      void check();
    });
    void check();
    document.addEventListener('visibilitychange',onVisibilityChange);
    window.addEventListener('focus',check);
    return () => {
      unwatch();
      stopped = true;
      pause();
      document.removeEventListener('visibilitychange',onVisibilityChange);
      window.removeEventListener('focus',check);
    };
  },[enabled,url]);
}
