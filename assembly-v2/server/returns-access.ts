import { isReturnEmployee, type ReturnEmployee } from "../shared/returns";
import { authenticate, cookieName, equal, hmac, sameOrigin, type AccessEnv, type Principal } from "./access";
import { clearManagerSessions } from "./manager-access";
import { json } from "./api";
import type { SqlStore } from "./database";

const duration = 180 * 86400;
const pattern = /^[a-f0-9-]{36}$/;
const signature = /^[a-f0-9]{64}$/;
const invalid = () =>
  json({ error: "Ссылка недействительна. Попросите руководителя выдать новую ссылку на возвраты." }, 403);

// Only the revision is stored. Changing it invalidates a link and all its sessions.
async function findLink(store: SqlStore, id: string) {
  const [link] = await store.all<{ employee: string; revision: string }>(
    "SELECT employee,revision FROM av2_return_links WHERE revision=?",
    [id],
  );
  return link && isReturnEmployee(link.employee) ? link.employee : null;
}
async function hasLinks(store: SqlStore) {
  return (await store.all("SELECT 1 FROM sqlite_master WHERE type='table' AND name='av2_return_links'")).length > 0;
}

export async function returnSession(
  cookie: string,
  secret: string,
  store: SqlStore,
  now: number,
): Promise<Principal | null> {
  const [version, revision, expires, device, mac, ...rest] = cookie.split(".");
  if (
    rest.length ||
    version !== "rv1" ||
    !pattern.test(revision) ||
    !pattern.test(device) ||
    !signature.test(mac) ||
    !/^\d{10}$/.test(expires) ||
    Number(expires) <= Math.floor(now / 1000)
  )
    return null;
  const expected = await hmac(secret, "returns-session:" + [version, revision, expires, device].join("."));
  if (!equal(mac, expected) || !(await hasLinks(store))) return null;
  const employee = await findLink(store, revision);
  return employee ? { role: "returns", employee, actor: "returns:" + device } : null;
}

export async function returnAccessApi(request: Request, env: AccessEnv, store: SqlStore) {
  if (request.method !== "POST") return json({ error: "Недопустимый метод." }, 405);
  if (!sameOrigin(request)) return json({ error: "Недопустимый источник запроса." }, 403);
  const secret = env.AV2_SESSION_SECRET;
  if (!secret || !env.AV2_COLLECTOR_ACCESS_HASH) return json({ error: "Рабочие ссылки не настроены." }, 503);
  const path = new URL(request.url).pathname;
  if (path === "/api/access/returns/logout") {
    const principal = await authenticate(request, env, Date.now(), store);
    if (principal?.role !== "returns") return invalid();
    const response = json({ ok: true });
    response.headers.set("set-cookie", cookieName + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
    return response;
  }
  const raw = await request.text();
  let body: { token?: unknown; employee?: unknown } = {};
  if (raw.length <= 400)
    try {
      body = JSON.parse(raw) ?? {};
    } catch {
      return invalid();
    }
  if (path === "/api/access/returns/login") {
    const [revision, mac, ...rest] = typeof body.token === "string" ? body.token.split(".") : [];
    if (
      rest.length ||
      !pattern.test(revision) ||
      !signature.test(mac) ||
      !equal(mac, await hmac(secret, "returns-link:" + revision)) ||
      !(await hasLinks(store))
    )
      return invalid();
    const employee = await findLink(store, revision);
    if (!employee) return invalid();
    const prefix = ["rv1", revision, Math.floor(Date.now() / 1000) + duration, crypto.randomUUID()].join(".");
    const session = await hmac(secret, "returns-session:" + prefix);
    const response = json({ employee });
    response.headers.set(
      "set-cookie",
      `${cookieName}=${prefix}.${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${duration}`,
    );
    clearManagerSessions(response, env);
    return response;
  }
  const principal = await authenticate(request, env, Date.now(), store);
  if (principal?.role !== "manager" && principal?.role !== "owner")
    return json({ error: "Только для руководителя." }, 403);
  if (!isReturnEmployee(body.employee)) return json({ error: "Проверьте сотрудника." }, 400);
  const employee: ReturnEmployee = body.employee;
  if (path === "/api/access/returns/revoke") {
    if (await hasLinks(store))
      await store.batch([{ sql: "UPDATE av2_return_links SET revision=NULL WHERE employee=?", args: [employee] }]);
    return json({ ok: true });
  }
  if (path !== "/api/access/returns/link") return json({ error: "Страница не найдена." }, 404);
  if (!(await hasLinks(store)))
    await store.batch([
      {
        sql: "CREATE TABLE IF NOT EXISTS av2_return_links (employee TEXT PRIMARY KEY, revision TEXT UNIQUE)",
        args: [],
      },
    ]);
  const rows = await store.readBatch([
    {
      sql: `INSERT INTO av2_return_links(employee,revision) VALUES(?,?)
      ON CONFLICT(employee) DO UPDATE SET revision=excluded.revision WHERE av2_return_links.revision IS NULL`,
      args: [employee, crypto.randomUUID()],
    },
    { sql: "SELECT revision FROM av2_return_links WHERE employee=?", args: [employee] },
  ]);
  const revision = String(rows[1][0].revision);
  return json({ token: revision + "." + (await hmac(secret, "returns-link:" + revision)) });
}
