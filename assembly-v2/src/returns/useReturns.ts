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
    function load() {
      current?.abort();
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
        });
    }
    load();
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, 30000);
    window.addEventListener("focus", load);
    return () => {
      current?.abort();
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
