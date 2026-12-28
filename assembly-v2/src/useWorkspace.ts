import { watchChanges, connected } from "./changeHints";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Command, DeskDetails, DeskSnapshotReply, Snapshot } from "../shared/model";
import type { RitmStatus } from "../shared/ritm";
import { useAccess } from "./Access";
import { applyDeskReply, deskPlaceholder } from "./desk-preview";
import { workingDirectionSources } from "../shared/directions";
import { compareSupplyPriority, supplyDeadlines } from "../shared/supply-deadlines";
// LAN workplaces can use HTTP, where randomUUID may be unavailable.
function commandId():string {
  if(typeof crypto.randomUUID==="function")return crypto.randomUUID();
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  const hex=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    const readOnly = !init?.method || ["GET", "HEAD"].includes(init.method.toUpperCase());
    const timeout = AbortSignal.timeout(22000);
    response = await fetch(path, {
      ...init,
      signal: init?.signal ? readOnly ? AbortSignal.any([init.signal, timeout]) : init.signal : timeout,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    throw new Error(
      "Нет ответа от сервера. Введённые данные сохранены в форме. Повторите операцию.",
    );
  }
  if (response.status === 401)
    throw new Error(
      "Рабочая ссылка больше не действует. Откройте её повторно; данные формы останутся на экране.",
    );
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok)
    throw new Error(
      data.error ?? "Не удалось выполнить запрос. Повторите попытку.",
    );
  return data;
}
const shipmentPreviewAge = 30_000;
const shipmentPreviewLimit = 320;
type ShipmentPreview = { data: Snapshot; storedAt: number };

export function useWorkspace(view = "all") {
  const role = useAccess();
  const statusOnly = role === "manager" && view === "setup";
  const operational = view !== "learning" && view !== "returns" && !statusOnly;
  const pollInterval = role === "collector" || view === "assembly" ? 5000 : 30000;
  const cartonScope =
    role === "collector" || view === "assembly" ? "supply" : ["catalog","setup","work"].includes(view) ? "directory" : "all";
  const directionsRef = useRef(view === "assembly");
  directionsRef.current = view === "assembly";
  const cartonScopeRef = useRef<"supply" | "all" | "directory">(cartonScope);
  cartonScopeRef.current = cartonScope;
  const scope = JSON.stringify([role, cartonScope, view === "assembly"]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [state, setState] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [ritm, setRitm] = useState<RitmStatus | null>(null);
  const [ritmStatusLoading, setRitmStatusLoading] = useState(false);
  const [ritmStatusError, setRitmStatusError] = useState("");
  const syncingRitm = useRef(false);
  const [selection, setSelection] = useState(() => {
    const fromUrl = new URLSearchParams(location.search).get("supply");
    try {
      return { id: fromUrl || localStorage.getItem("assembly.v2.lastSupply") };
    } catch {
      return { id: fromUrl };
    }
  });
  const [confirmingSelection, setConfirmingSelection] = useState(false);
  const [coldSelection, setColdSelection] = useState(false);
  const selectionUnconfirmed = useRef(false);
  const shipmentPreviews = useRef(new Map<string, ShipmentPreview>());
  const selectedPreview = useRef<{ key: string; data: Snapshot } | null>(null);
  const deskDetails = useRef<DeskDetails>("positions");
  const prefetchRead = useRef<AbortController | null>(null);
  const prefetchRetry = useRef(new Map<string, number>());
  const refreshRitmStatus = useCallback(async (signal?: AbortSignal) => {
    setRitmStatusLoading(true);
    setRitmStatusError("");
    try {
      const value = await request<RitmStatus>("/api/ritm/status", {
        cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(22000)]) : undefined,
      });
      if (!signal?.aborted) setRitm(value);
    } catch (e) {
      if (!signal?.aborted)
        setRitmStatusError(e instanceof Error ? e.message : "Не удалось получить статус обмена.");
    } finally {
      if (!signal?.aborted) setRitmStatusLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!statusOnly) return;
    const abort = new AbortController();
    void refreshRitmStatus(abort.signal);
    return () => abort.abort();
  }, [statusOnly, refreshRitmStatus]);
  useEffect(() => {
    if (state?.selectedSupplyId)
      try {
        localStorage.setItem("assembly.v2.lastSupply", state.selectedSupplyId);
      } catch {}
  }, [state?.selectedSupplyId]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const supplyRef = useRef(selection.id);
  const lastSupplyRef = useRef(selection.id);
  const busyRef = useRef(false);
  const generation = useRef(0);
  const activeRead = useRef<{ sequence: number; controller: AbortController; startedAt: number } | null>(null);
  const pendingCommand = useRef<{ signature: string; command: Command } | null>(
    null,
  );
  function remember(key: string, data: Snapshot) {
    const cache = shipmentPreviews.current;
    if ((cache.get(key)?.data.revision ?? -1) > data.revision) return;
    cache.delete(key);
    cache.set(key,{data,storedAt:Date.now()});
    if (cache.size > shipmentPreviewLimit) cache.delete(cache.keys().next().value!);
  }
  async function fetchDesk(id: string | null, details: DeskDetails, route: string, signal: AbortSignal) {
    const key = JSON.stringify([route,id]);
    const preview = shipmentPreviews.current.get(key)?.data;
    const base = preview?.deskDetails === details ? preview : undefined;
    const url = `/api/state?directions=1&cartons=supply&desk=${details}${id ? `&supply=${encodeURIComponent(id)}` : ""}`;
    const result = await request<DeskSnapshotReply | Snapshot>(url+(base ? `&knownRevision=${base.revision}` : ""),{signal});
    try { return applyDeskReply(result,base,id,details); }
    catch {
      // If the server's previous snapshot was evicted or changed shape, obtain
      // a complete copy before enabling writes.
      return applyDeskReply(await request<DeskSnapshotReply | Snapshot>(url,{signal}),undefined,id,details);
    }
  }
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++generation.current;
    prefetchRead.current?.abort();
    activeRead.current?.controller.abort();
    const controller = new AbortController();
    activeRead.current = { sequence, controller, startedAt: Date.now() };
    const requested = supplyRef.current;
    const route = scopeRef.current;
    const grouped = directionsRef.current;
    const cartons = cartonScopeRef.current;
    const timeout = AbortSignal.timeout(22000);
    const readSignal = AbortSignal.any(signal ? [controller.signal, signal, timeout] : [controller.signal, timeout]);
    const current = () => sequence === generation.current && route === scopeRef.current && !controller.signal.aborted && !signal?.aborted;
    try {
      let data: Snapshot | undefined;
      const preview = selectedPreview.current;
      if (grouped && cartons === "supply") data = await fetchDesk(requested,deskDetails.current,route,readSignal);
      else if (preview?.key === JSON.stringify([route, requested])) {
        const { revision } = await request<{ revision: number }>("/api/revision", { signal: readSignal, cache: "no-store" });
        if (!current()) return;
        if (revision === preview.data.revision) data = preview.data;
      }
      data ??= await request<Snapshot>(
        `/api/state?directions=${grouped ? 1 : 0}&cartons=${cartons}${requested ? `&supply=${encodeURIComponent(requested)}` : ""}`,
        { signal: readSignal },
      );
      if (!current()) return;
      if (data.cartonScope === cartons) {
        const key = JSON.stringify([route, data.selectedSupplyId]);
        remember(key,data);
      }
      supplyRef.current = data.selectedSupplyId;
      if (data.selectedSupplyId) lastSupplyRef.current = data.selectedSupplyId;
      stateRef.current = data;
      selectedPreview.current = null;
      selectionUnconfirmed.current = false;
      setConfirmingSelection(false);
      setColdSelection(false);
      setState(data);
      setError("");
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError") && current())
        setError(e instanceof Error ? e.message : "Не удалось загрузить данные.");
    } finally {
      if (activeRead.current?.sequence === sequence) activeRead.current = null;
      if (current()) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!operational) return;
    const abort = new AbortController();
    // Directory snapshots have no selected supply. Keep the last production
    // selection available for the next operational screen.
    supplyRef.current = cartonScopeRef.current === "directory" ? null : supplyRef.current || lastSupplyRef.current;
    const key = JSON.stringify([scope, supplyRef.current]);
    // The full carton workspace and the directory workspace can be revisited
    // just like a shipment. Display the exact saved scope while checking its
    // revision, and keep production commands locked until that check succeeds.
    const remembered = shipmentPreviews.current.get(key);
    if (selectedPreview.current?.key !== key &&
        remembered && (directionsRef.current || Date.now() - remembered.storedAt < shipmentPreviewAge &&
        remembered.data.revision === stateRef.current?.revision)) {
      selectedPreview.current = { key, data: remembered.data };
      setState(remembered.data);
    }
    selectionUnconfirmed.current = true;
    setConfirmingSelection(true);
    setLoading(selectedPreview.current?.key !== key);
    void refresh(abort.signal);
    return () => abort.abort();
  }, [operational, selection, scope, refresh]);
  const prefetchSupply = useCallback(async (id: string) => {
    if (!directionsRef.current || !id || id === supplyRef.current || busyRef.current || activeRead.current || prefetchRead.current || document.hidden) return;
    const route = scopeRef.current;
    const key = JSON.stringify([route,id]);
    if (shipmentPreviews.current.has(key) || (prefetchRetry.current.get(key) ?? 0) > Date.now()) return;
    const abort = new AbortController();
    prefetchRead.current = abort;
    try {
      const data = await fetchDesk(id,"positions",route,AbortSignal.any([abort.signal,AbortSignal.timeout(22000)]));
      if (!abort.signal.aborted && route === scopeRef.current && data.selectedSupplyId === id) remember(key,data);
    } catch { if (!abort.signal.aborted) prefetchRetry.current.set(key,Date.now()+30_000); }
    finally { if (prefetchRead.current === abort) prefetchRead.current = null; }
  }, []);
  useEffect(() => {
    if (!operational || view !== "assembly" || confirmingSelection || !state?.selectedSupplyId) return;
    const route = scope;
    const now = Date.now();
    const order = state.supplies.flatMap(group => {
      const sources = workingDirectionSources(group);
      const ranked = sources.map(source => ({source,deadline:supplyDeadlines(source,now)}))
        .sort((a,b) => compareSupplyPriority(a.deadline,b.deadline));
      return ranked.length ? [{id:ranked[0].source.id,deadline:ranked[0].deadline,ids:sources.map(source=>source.id)}] : [];
    }).sort((a,b)=>compareSupplyPriority(a.deadline,b.deadline));
    const center = order.findIndex(group => group.ids.includes(state.selectedSupplyId!));
    const nearby = order.map((group,index)=>({group,distance:Math.abs(center-index)})).sort((a,b)=>a.distance-b.distance).map(item=>item.group);
    // Bound speculative traffic per desk. Further rows still warm on demand.
    const ids = [...new Set(nearby.flatMap(group => [group.id,...group.ids]))]
      .filter(id => id !== state.selectedSupplyId).slice(0,3);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!disposed && !document.hidden) timer = setTimeout(() => void warm(), delay);
    };
    const warm = async () => {
      if (disposed || route !== scopeRef.current) return;
      if (!document.hidden && !busyRef.current && !activeRead.current && !prefetchRead.current) {
        const missing = ids.filter(id=>id!==supplyRef.current && !shipmentPreviews.current.has(JSON.stringify([route,id])));
        if (!missing.length) return;
        const next = missing.find(id=>(prefetchRetry.current.get(JSON.stringify([route,id])) ?? 0) <= Date.now());
        if (next) await prefetchSupply(next);
      }
      schedule(850);
    };
    const visibility = () => {
      if (document.hidden) { clearTimeout(timer); prefetchRead.current?.abort(); }
      else schedule(1500);
    };
    document.addEventListener("visibilitychange", visibility);
    schedule(450);
    return () => { disposed=true; clearTimeout(timer); prefetchRead.current?.abort(); document.removeEventListener("visibilitychange", visibility); };
  },[operational,view,scope,state?.selectedSupplyId,confirmingSelection,prefetchSupply]);
  useEffect(() => {
    if (!operational) return;
    const abort = new AbortController();
    let checking: AbortController | null = null;
    const check = async () => {
      if (checking || abort.signal.aborted || document.visibilityState !== "visible" || busyRef.current || activeRead.current !== null) return;
      const read = new AbortController();
      checking = read;
      try {
        const data = await request<{ revision: number }>("/api/revision", {
          signal: AbortSignal.any([abort.signal, read.signal, AbortSignal.timeout(10000)]),
        });
        if (!read.signal.aborted && !document.hidden && !busyRef.current && activeRead.current === null &&
            (selectionUnconfirmed.current || data.revision !== stateRef.current?.revision))
          await refresh(abort.signal);
      } catch (e) {
        if (!abort.signal.aborted && !read.signal.aborted && !document.hidden)
          setError(e instanceof Error ? e.message : "Связь потеряна.");
      } finally {
        if (checking === read) checking = null;
      }
    };
    const unwatch = watchChanges(["assembly", "catalog", "main", "printing"], check);
    let last = Date.now();
    const timer = window.setInterval(() => {
      if (connected() && Date.now() - last < 9000) return;
      last = Date.now();
      void check();
    }, 3000);
    const onVisible = () => {
      if (document.hidden) { checking?.abort(); checking = null; return; }
      const pending = activeRead.current;
      if (!busyRef.current && pending && Date.now() - pending.startedAt > 10000) void refresh(abort.signal);
      else void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      unwatch();
      clearInterval(timer);
      abort.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [operational, refresh]);
  const command = useCallback(
    async (
      action: string,
      payload: Record<string, unknown>,
      message: string,
      receiptOnly = false,
    ) => {
      if (busyRef.current)
        throw new Error("Дождитесь сохранения предыдущей записи.");
      if (selectionUnconfirmed.current || stateRef.current?.selectedSupplyId !== supplyRef.current)
        throw new Error("Сначала дождитесь загрузки выбранной поставки.");
      busyRef.current = true;
      setBusy(true);
      setNotice("");
      setError("");
      generation.current++;
      activeRead.current?.controller.abort();
      prefetchRead.current?.abort();
      const signature = JSON.stringify({ action, payload });
      if (pendingCommand.current?.signature !== signature)
        pendingCommand.current = {
          signature,
          command: {
            action,
            payload,
            key: commandId(),
            supplyId: supplyRef.current,
          },
        };
      try {
        pendingCommand.current.command.cartonScope = cartonScopeRef.current;
        pendingCommand.current.command.directions = directionsRef.current;
        pendingCommand.current.command.receiptOnly = receiptOnly;
        const data = await request<{
          result: Record<string, unknown>;
          state: Snapshot | null;
          receiptOnly?: boolean;
        }>("/api/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(pendingCommand.current.command),
        });
        pendingCommand.current = null;
        if (data.state) {
          stateRef.current = data.state;
          setState(data.state);
          setLoading(false);
          supplyRef.current = data.state.selectedSupplyId;
          if (data.state.selectedSupplyId && !directionsRef.current) remember(JSON.stringify([scopeRef.current,data.state.selectedSupplyId]),data.state);
        }
        setNotice(message);
        if (typeof data.result.supplyId === "string") {
          supplyRef.current = data.result.supplyId;
          setSelection({ id: data.result.supplyId });
        }
        if (!data.state) {
          // A receipt confirms the write, but the counters on screen still
          // belong to the previous snapshot. Permit navigation immediately
          // while keeping further writes locked until fresh data arrives.
          selectionUnconfirmed.current = true;
          setConfirmingSelection(true);
          if (!data.receiptOnly) setError("Запись сохранена. Не удалось обновить данные на экране.");
          void refresh();
        }
        return data.result;
      } catch (e) {
        const text = e instanceof Error ? e.message : "Не удалось сохранить.";
        setError(text);
        throw new Error(text);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [refresh],
  );
  const syncFromRitm = useCallback(
    async (force = false) => {
      if (syncingRitm.current || busyRef.current) return;
      syncingRitm.current = true;
      if (force)
        setRitm((previous) =>
          previous
            ? {
                ...previous,
                status: "syncing",
                message: "Получаем поставки из РИТМ…",
              }
            : null,
        );
      try {
        const value = await request<RitmStatus>("/api/ritm/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force }),
          signal: AbortSignal.timeout(65000),
        });
        setRitm(value);
        if (value.configured) {
          const revision = await request<{ revision: number }>("/api/revision");
          if (
            !busyRef.current && activeRead.current === null &&
            (selectionUnconfirmed.current || revision.revision !== stateRef.current?.revision)
          )
            await refresh();
        }
      } catch {
        setRitm((previous) =>
          previous
            ? {
                ...previous,
                status: "waiting",
                message:
                  "Связь с РИТМ временно недоступна. Прежние поставки сохранены.",
              }
            : null,
        );
      } finally {
        syncingRitm.current = false;
      }
    },
    [refresh],
  );
  useEffect(() => {
    if (!operational) return;
    let cancelled = false;
    let resumeTimer: ReturnType<typeof setTimeout>;
    // ZZZ already imports on a server timer and after writes. Visible desks
    // share its last confirmed check. Keep force/manual and offline recovery.
    const recentlySynced = (status: RitmStatus) => {
      if (!connected() || status.status !== "synced" || !status.checkedAt || status.workDelivery?.failed || status.workDelivery?.pending) return false;
      const age = Date.now() - Date.parse(status.checkedAt);
      return age >= 0 && age < 30000;
    };
    let checkingSync = false;
    const autoSync = async () => {
      if (checkingSync || syncingRitm.current || busyRef.current || cancelled || document.hidden) return;
      checkingSync = true;
      try {
        if (connected()) {
          const status = await request<RitmStatus>("/api/ritm/status", {cache:"no-store"});
          if (cancelled || document.hidden) return;
          setRitm(status);
          if (!status.configured || recentlySynced(status)) return;
        }
      } catch { /* use the existing sync path if the status read failed */ }
      finally { checkingSync = false; }
      if (!cancelled && !document.hidden) void syncFromRitm();
    };
    let lastSync = Date.now();
    let resumeAfter = 0;
    void request<RitmStatus>("/api/ritm/status")
      .then((value) => {
        if (cancelled) return;
        setRitm(value);
        if (value.configured && !document.hidden) {
          lastSync = Date.now();
          if (!recentlySynced(value)) void syncFromRitm();
        }
      })
      .catch(() => {});
    const timer = setInterval(() => {
      if (document.hidden || Date.now() < resumeAfter || (connected() && Date.now() - lastSync < 30000)) return;
      lastSync = Date.now();
      void autoSync();
    }, pollInterval);
    const visible = () => {
      clearTimeout(resumeTimer);
      if (document.hidden) return;
      resumeAfter = Date.now() + 1500;
      resumeTimer = setTimeout(() => {
        if (!document.hidden && Date.now() - lastSync >= (connected() ? 30000 : pollInterval)) {
          lastSync = Date.now(); void autoSync();
        }
      }, 1500);
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(resumeTimer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [operational, syncFromRitm, pollInterval]);
  const selectSupply = (id: string) => {
    if (busyRef.current || (id === supplyRef.current && (!selectionUnconfirmed.current || activeRead.current !== null))) return;
    generation.current++;
    activeRead.current?.controller.abort();
    prefetchRead.current?.abort();
    deskDetails.current = "positions";
    selectionUnconfirmed.current = true;
    setConfirmingSelection(true);
    const key = JSON.stringify([scope, id]);
    const preview = directionsRef.current ? shipmentPreviews.current.get(key) : undefined;
    const usePreview = Boolean(preview);
    selectedPreview.current = preview ? { key, data: preview.data } : null;
    if (preview) setState(preview.data);
    else if (directionsRef.current && stateRef.current) {
      const placeholder = deskPlaceholder(stateRef.current,id);
      if (placeholder) setState(placeholder);
    }
    setColdSelection(!usePreview);
    setLoading(!usePreview);
    setNotice("");
    setError("");
    const url = new URL(location.href);
    url.searchParams.set("supply", id);
    history.replaceState(null, "", url);
    supplyRef.current = id;
    lastSupplyRef.current = id;
    setSelection({ id });
  };
  const requestDeskDetails = useCallback((needed: boolean) => {
    if (!directionsRef.current) return;
    const details:DeskDetails = needed ? "cartons" : "positions";
    deskDetails.current = details;
    if (needed && stateRef.current?.deskDetails === "positions" && !busyRef.current && !selectionUnconfirmed.current) {
      selectionUnconfirmed.current=true;
      setConfirmingSelection(true);
      void refresh();
    }
  },[refresh]);
  return {
    ritm,
    ritmStatusLoading,
    ritmStatusError,
    refreshRitmStatus,
    syncFromRitm,
    state,
    error,
    notice,
    busy,
    loading,
    coldSelection,
    prefetchSupply,
    requestDeskDetails,
    selectionPending: confirmingSelection || state?.selectedSupplyId !== supplyRef.current,
    pendingSupplyId: confirmingSelection ? supplyRef.current : null,
    refresh,
    command,
    selectSupply,
    clearNotice: () => setNotice(""),
  };
}
export type Workspace = ReturnType<typeof useWorkspace>;
