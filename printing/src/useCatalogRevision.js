import { watchChanges, connected } from "./changeHints.js";
import { useEffect, useEffectEvent } from 'react';

const pollInterval = 3000;

export function useCatalogRevision(url, enabled, onChange) {
  const notify = useEffectEvent(onChange);
  useEffect(() => {
    if (!enabled) return;
    let active;
    let timer;
    let revision;
    let layouts;
    let stopped = false;

    function pause() {
      clearTimeout(timer);
      active?.abort();
      active = undefined;
    }

    async function check() {
      if (stopped || active || document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      const request = new AbortController();
      active = request;
      try {
        const response = await fetch(url,{signal:request.signal,cache:'no-store'});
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
        if ((next !== revision || layouts !== nextLayouts) &&
            notify({workspace:next !== revision, layouts:layouts !== nextLayouts}) !== false) {
          revision = next;
          layouts = nextLayouts;
        }
      } catch {
        // The last loaded workspace stays usable while polling is unavailable.
      } finally {
        if (active === request) {
          active = undefined;
          if (!stopped && document.visibilityState === 'visible') timer = setTimeout(check,connected() ? 12000 : pollInterval);
        }
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'visible') void check();
      else pause();
    }

    const unwatch = watchChanges(["catalog","printing","layouts","main"], check);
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
