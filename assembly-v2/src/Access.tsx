import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { Button, Status } from "./ui";
import { ManagerLogin } from "./ManagerAccess";
import { isReturnEmployee, type ReturnEmployee } from "../shared/returns";
const ReturnDesk = lazy(() => import("./returns/Returns"));
export type AccessRole = "owner" | "manager" | "collector";
type Workplace = AccessRole | { employee: ReturnEmployee } | null;
const RoleContext = createContext<AccessRole>("owner");
export const useAccess = () => useContext(RoleContext);
let initialAccess: Promise<Workplace> | undefined;
async function currentAccess(): Promise<{ role: Workplace; managerLinkEnabled: boolean }> {
  const response = await fetch("/api/access", { cache: "no-store" });
  if (!response.ok) throw new Error("Не удалось проверить рабочую ссылку. Повторите загрузку.");
  const data = await response.json();
  if (data.scope === "returns") {
    if (!isReturnEmployee(data.employee)) throw Error("Проверьте ссылку на возвраты.");
    return { role: { employee: data.employee }, managerLinkEnabled: false };
  }
  return {
    role: ["owner", "manager", "collector"].includes(data.role) ? data.role : null,
    managerLinkEnabled: data.managerLinkEnabled === true,
  };
}

export async function openWorkplace(): Promise<Workplace> {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const managerToken = fragment.get("manager-access");
  const collectorToken = fragment.get("access");
  if (fragment.has("returns-access")) {
    const token = fragment.get("returns-access");
    const clean = new URL(location.href);
    clean.hash = "";
    clean.search = "?view=returns";
    history.replaceState(history.state, "", clean);
    if (!token || collectorToken !== null || managerToken !== null)
      throw Error("Откройте отдельную ссылку возвратов.");
    const response = await fetch("/api/access/returns/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Не удалось войти в возвраты.");
    const { role } = await currentAccess();
    if (!role || typeof role !== "object" || role.employee !== data.employee)
      throw Error("Не удалось сохранить вход в возвраты. Проверьте cookies и откройте ссылку заново.");
    try {
      localStorage.setItem("av2-return-session", crypto.randomUUID());
    } catch {
      /* Storage is optional. */
    }
    return role;
  }
  const manager = managerToken !== null;
  const token = manager ? managerToken : collectorToken;
  // Keep an existing workplace session and its device identity when reopening
  // a collector link unless the local link switches a manager to collector.
  if (!manager) {
    const existing = await currentAccess();
    if (existing.role && typeof existing.role === "object") {
      // An old collector bookmark must not switch a returns-only browser back
      // to Assembly when a second tab wakes up or the user navigates back.
      if (collectorToken !== null || location.search !== "?view=returns") {
        history.replaceState(history.state, "", "?view=returns");
      }
      return existing.role;
    }
    if (
      !token ||
      (typeof existing.role === "string" && !(existing.role === "manager" && existing.managerLinkEnabled))
    )
      return existing.role;
  } else {
    const clean = new URL(location.href);
    fragment.delete("manager-access");
    fragment.delete("access");
    clean.hash = fragment.toString();
    history.replaceState(history.state, "", clean);
    if (!token || collectorToken !== null) throw new Error("Откройте отдельную ссылку менеджера.");
  }

  const response = await fetch(manager ? "/api/access/manager/link" : "/api/access/collector", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) {
    const body = await response.json();
    throw new Error(body.error || "Не удалось открыть рабочую ссылку.");
  }

  const { role } = await currentAccess();
  if (role !== (manager ? "manager" : "collector"))
    throw new Error(
      "Браузер не сохранил рабочий доступ. Разрешите файлы cookie для этого сайта и повторите попытку.",
    );
  return role;
}
export function Access({ children }: { children: ReactNode }) {
  const [role, setRole] = useState<Workplace | undefined>(),
    [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    let generation = 0;
    function checkAccess(refresh = false, sessionOnly = false) {
      const current = ++generation;
      if (refresh) initialAccess = undefined;
      initialAccess ??= sessionOnly ? currentAccess().then(({ role }) => role) : openWorkplace();
      void initialAccess
        .then((value) => {
          if (alive && current === generation) {
            setError("");
            setRole(value);
          }
        })
        .catch((reason) => {
          if (alive && current === generation) {
            setRole(null);
            setError(reason instanceof Error ? reason.message : "Не удалось открыть RITM Сборка.");
            initialAccess = undefined;
          }
        });
    }
    // Opening a bookmark on an already open Assembly changes only the fragment.
    function openLink() {
      const fragment = new URLSearchParams(location.hash.slice(1));
      if (fragment.has("access") || fragment.has("manager-access") || fragment.has("returns-access")) {
        setRole(undefined);
        checkAccess(true);
      }
    }
    window.addEventListener("hashchange", openLink);
    function recheck() {
      setRole(undefined);
      if (new URLSearchParams(location.hash.slice(1)).has("access"))
        history.replaceState(history.state, "", "?view=returns");
      checkAccess(true, true);
    }
    function otherTab(event: StorageEvent) {
      if (event.key === "av2-return-session") recheck();
    }
    function restored(event: PageTransitionEvent) {
      if (event.persisted) recheck();
    }
    window.addEventListener("storage", otherTab);
    window.addEventListener("pageshow", restored);
    checkAccess();
    return () => {
      alive = false;
      window.removeEventListener("storage", otherTab);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("hashchange", openLink);
    };
  }, []);
  if (role && typeof role === "object")
    return (
      <Suspense fallback={<main className="content">Загружаем возвраты…</main>}>
        <ReturnDesk key={role.employee} assigned={role.employee} />
      </Suspense>
    );
  if (
    role !== undefined &&
    role !== "owner" &&
    role !== "manager" &&
    new URLSearchParams(location.search).get("view") === "manager-login"
  )
    return <ManagerLogin />;
  if (role) return <RoleContext value={role}>{children}</RoleContext>;
  if (new URLSearchParams(location.search).get("view") === "returns")
    return (
      <main className="content">
        <p className="muted">RITM Возвраты</p>
        <h1>{role === undefined ? "Загружаем возвраты…" : "Откройте личную ссылку"}</h1>
        {role === null && (
          <p role={error ? "alert" : undefined}>
            {error || "Для входа в возвраты используйте ссылку с вашим именем от руководителя."}
          </p>
        )}
      </main>
    );
  return (
    <main className="content">
      <div className="page-title">
        <div>
          <p className="muted">RITM Сборка</p>
          <h1>{role === undefined ? "Загружаем рабочее место…" : "Откройте рабочую ссылку"}</h1>
        </div>
      </div>
      {role !== undefined && (
        <>
          <p>
            Используйте ссылку, полученную от руководителя. Регистрация и PIN не нужны. Своё имя вы выбираете при
            записи работы.
          </p>
          <Status error={error} notice="" retry={() => location.reload()} />
          <a className="button" href="/signin-with-chatgpt?return_to=%2F%3Fview%3Dsetup" target="_top">
            Вход владельца
          </a>
          <a className="button" href="?view=manager-login">
            Вход менеджера
          </a>
        </>
      )}
    </main>
  );
}
export function WorkplaceLink() {
  const [url, setUrl] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  async function show() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/access/link", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setUrl(data.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось получить ссылку.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <h2>Ссылка для сборщиков</h2>
      <p className="muted">
        Одна рабочая ссылка: открыть, выбрать своё имя и записать работу. Управление справочником и отгрузками
        остаётся у владельца. Передавайте ссылку только сотрудникам.
      </p>
      <Status error={error} notice={notice} retry={() => void show()} />
      {!url ? (
        <Button disabled={busy} onClick={() => void show()}>
          Показать рабочую ссылку
        </Button>
      ) : (
        <>
          <label className="field">
            <span>Рабочая ссылка</span>
            <input readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          </label>
          <Button
            onClick={() =>
              void navigator.clipboard
                .writeText(url)
                .then(() => setNotice("Ссылка скопирована."))
                .catch(() => setError("Выделите и скопируйте ссылку из поля."))
            }
          >
            Скопировать ссылку
          </Button>
        </>
      )}
    </section>
  );
}
