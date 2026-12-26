import { watchChanges, connected } from "./changeHints";
import { useEffect, useRef } from "react";

// Only ZZZ has a cross-application catalog revision. Keep drafts intact on refresh.
export function useCatalogRefresh(refresh: () => void, paused = false, observeRevision?: (revision: string) => boolean) {
  const callback = useRef(refresh);
  const observer = useRef(observeRevision);
  const revision = useRef<string | undefined>(undefined);
  useEffect(() => { callback.current = refresh; observer.current = observeRevision; });
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    let active: AbortController | null = null;
    async function check() {
      if (document.hidden || active) return;
      const read = new AbortController(); active = read;
      try {
        const signal = AbortSignal.any([controller.signal, read.signal, AbortSignal.timeout(10000)]);
        const response = await fetch("/api/catalog-revision", {cache:"no-store", signal});
        if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return;
        const data = await response.json();
        if (signal.aborted || document.hidden || typeof data.revision !== "string") return;
        const observedChange = observer.current?.(data.revision) ?? false;
        if (observedChange || revision.current !== undefined && data.revision !== revision.current) callback.current();
        revision.current = data.revision;
      } catch { /* Retry on the next poll. */ }
      finally { if (active === read) active = null; }
    }
    void check();
    const unwatch = watchChanges(["catalog"], check);
    let last = Date.now();
    const timer = window.setInterval(() => {
      if (connected() && Date.now() - last < 15000) return;
      last = Date.now();
      void check();
    }, 3000);
    const visibility = () => {
      if (document.hidden) { active?.abort(); active = null; }
      else void check();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unwatch();
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [paused]);
}
