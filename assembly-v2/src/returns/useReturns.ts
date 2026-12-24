import { watchChanges, connected } from "../changeHints";
import { useEffect, useState } from "react";
import type { ReturnEmployee, ReturnState } from "../../shared/returns";
import { catalogRequest } from "../catalog-client";

export function useReturns(day: string, employee?: ReturnEmployee, targets = false) {
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; value: ReturnState }>();
  const [error, setError] = useState("");
  const url = "/api/returns?day=" + day + (employee ? "&employee=" + encodeURIComponent(employee) : "") +
    (targets ? "&targets=1" : "");
  const key = url + "#" + revision;
  useEffect(() => {
    let current: AbortController | undefined;
    let pending = false;
    function load() {
      if (current) { pending = true; return; }
      const request = (current = new AbortController());
      catalogRequest<ReturnState>(url, undefined, request.signal)
        .then((value) => {
          if (!request.signal.aborted) {
            setSnapshot({ key, value });
            setError("");
          }
        })
        .catch((e) => {
          if (!request.signal.aborted) setError(e.message || "Не удалось обновить короба.");
        })
        .finally(() => {
          current = undefined;
          if (!request.signal.aborted && pending) { pending = false; load(); }
        });
    }
    load();
    let delayed: number | undefined;
    const unwatch = watchChanges(["returns"], () => {
      delayed ??= window.setTimeout(() => { delayed = undefined; load(); }, 1500);
    });
    let last = Date.now();
    const timer = setInterval(() => {
      if (!document.hidden && (!connected() || Date.now() - last >= 90000)) { last = Date.now(); load(); }
    }, 30000);
    window.addEventListener("focus", load);
    return () => {
      current?.abort();
      unwatch();
      window.clearTimeout(delayed);
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [key, url]);
  return {
    state: snapshot?.key === key ? snapshot.value : undefined,
    error,
    refresh: () => setRevision((r) => r + 1),
  };
}
