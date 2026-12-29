import type { Carton, Command, PreparedDispatch, DeskDetails, DeskSnapshotReply } from "../shared/model";
import type { MergeDirection } from "../shared/carton-merge";
import type { PositionSearchPage } from "../shared/position-search";
import type { DispatchHistoryDetail, DispatchHistoryPage } from "../shared/dispatch-history";
import type { OzonBatch, OzonBatchSummary, OzonPreview } from "../shared/ozon-shipment";
import type { WarehouseNumberPreview, WarehouseNumberScope } from "../shared/warehouse";
import { collectorActions, managerActions } from "./access";
import type { FileStore } from "./catalog-api";
import type { externalMarketplaceShipments } from "./external-marketplace-shipments";
export interface Database {
  ozon?: {
    preview(input: string): Promise<OzonPreview>;
    list(): Promise<OzonBatchSummary[]>;
    batch(id: string): Promise<OzonBatch | null>;
  };
  wb?: Database["ozon"];
  wbExternal?: ReturnType<typeof externalMarketplaceShipments>;
  ozonExternal?: ReturnType<typeof externalMarketplaceShipments>;
  warehouse?(url: URL): Promise<unknown>;
  warehouseNumberPreview?(numbers: string, scope?: WarehouseNumberScope): Promise<WarehouseNumberPreview>;
  mergeCartons?(label: string, direction?: Pick<MergeDirection, "city" | "market" | "store">): Promise<{ cartons: Carton[] }>;
  mergeDirections?(): Promise<MergeDirection[]>;
  readyCartonExport?(ids: unknown): Promise<{ cartons: Carton[] }>;
  preparedDispatches?(): Promise<PreparedDispatch[]>;
  dispatchHistory?: {
    page(index: number, query?: string): Promise<DispatchHistoryPage>;
    detail(id: string): Promise<DispatchHistoryDetail | null>;
  };
  workHistory?(url: URL): Promise<unknown>;
  searchPositions?(url: URL): Promise<PositionSearchPage>;
  snapshot(
    supplyId: string | null,
    scopeOnly?: boolean,
    directions?: boolean,
    directory?: boolean,
  ): Promise<unknown>;
  deskSnapshot?(supplyId: string | null, details: DeskDetails, knownRevision?: number): Promise<DeskSnapshotReply>;
  revision(): Promise<number>;
  command(
    action: string,
    payload: Record<string, unknown>,
    key: string,
    actor: string,
  ): Promise<Record<string, unknown>>;
  export(id: string): Promise<unknown>;
}
export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
export async function api(
  request: Request,
  db: Database,
  actor: string,
  role: "owner" | "manager" | "collector" = "owner",
  files?: FileStore,
): Promise<Response> {
  if (!actor)
    return json(
      { error: "Войдите, чтобы работать в RITM Сборка.", code: "UNAUTHORIZED" },
      401,
    );
  const url = new URL(request.url);
  if (
    request.method === "POST" &&
    request.headers.get("origin") &&
    request.headers.get("origin") !== url.origin
  )
    return json({ error: "Недопустимый источник запроса." }, 403);
  try {
    const externalMarket = /^\/api\/(wb|ozon)\/external-shipments(?:\/|$)/u.exec(url.pathname)?.[1];
    if (externalMarket) {
      if (role !== "owner" && role !== "manager")
        return json({ error: "Отгрузки доступны руководителю." }, 403);
      const externalShipments = externalMarket === "wb" ? db.wbExternal : db.ozonExternal;
      if (externalShipments) return await externalShipments(request, actor, files);
    }
    if (request.method === "GET" && url.pathname === "/api/dispatches/prepared" && db.preparedDispatches) {
      if (role === "collector") return json({ error: "Подготовленные отгрузки доступны руководителю." }, 403);
      return json(await db.preparedDispatches());
    }
    if (request.method === "GET" && url.pathname === "/api/dispatch-history" && db.dispatchHistory) {
      if (role === "collector") return json({ error: "История отгрузок доступна руководителю." }, 403);
      const id = url.searchParams.get("id");
      if (id !== null) {
        if (!id.length || id.length > 160) return json({ error: "Проверьте номер отгрузки." }, 400);
        const detail = await db.dispatchHistory.detail(id);
        return detail ? json(detail) : json({ error: "Отгрузка не найдена в истории." }, 404);
      }
      const page = Number(url.searchParams.get("page") ?? 0);
      if (!Number.isSafeInteger(page) || page < 0 || page > 1_000_000)
        return json({ error: "Проверьте номер страницы." }, 400);
      const query = url.searchParams.get("q")?.trim();
      if (query && query.length > 160)
        return json({ error: "Проверьте номер короба, ШК Ozon или артикул." }, 400);
      return json(await db.dispatchHistory.page(page, query));
    }
    const marketplace = url.pathname.startsWith("/api/wb/") ? "wb"
      : url.pathname.startsWith("/api/ozon/") ? "ozon" : null;
    const shipments = marketplace ? db[marketplace] : undefined;
    if (shipments) {
      if (role === "collector")
        return json({ error: "Отгрузки доступны руководителю." }, 403);
      if (request.method === "GET" && url.pathname === `/api/${marketplace}/shipments`) {
        const id = url.searchParams.get("id");
        if (!id) return json({ batches: await shipments.list() });
        if (id.length > 160) return json({ error: "Проверьте номер подготовки." }, 400);
        const batch = await shipments.batch(id);
        return batch ? json(batch) : json({ error: "Подготовка не найдена." }, 404);
      }
      if (request.method === "POST" && url.pathname === `/api/${marketplace}/preview`) {
        if (!request.headers.get("content-type")?.startsWith("application/json"))
          return json({ error: "Ожидается JSON." }, 415);
        const body = await request.text();
        if (body.length > 45_000) return json({ error: "Вставьте более короткий список коробов." }, 413);
        const input = JSON.parse(body);
        if (typeof input?.numbers !== "string") return json({ error: "Проверьте список коробов." }, 400);
        return json(await shipments.preview(input.numbers));
      }
    }
    if (request.method === "GET" && url.pathname === "/api/cartons/merge-directions" && db.mergeDirections)
      return json({directions: await db.mergeDirections()});
    if (request.method === "GET" && url.pathname === "/api/cartons/merge-scope" && db.mergeCartons) {
      const city = url.searchParams.get("city"), market = url.searchParams.get("market"), store = url.searchParams.get("store");
      if (city !== null || market !== null || store !== null) {
        if (!city || city.length > 300 || (market !== "WB" && market !== "OZON") || !store || !/^[1-9]\d{0,8}$/.test(store))
          return json({error:"Выберите город, маркетплейс и магазин."},400);
        return json(await db.mergeCartons("", {city, market, store}));
      }
      const label = url.searchParams.get("label")?.trim() ?? "";
      if (!label || label.length > 100) return json({error:"Введите точный номер открытого короба."},400);
      return json(await db.mergeCartons(label));
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
      const desk = url.searchParams.get("desk");
      if (desk && db.deskSnapshot && url.searchParams.get("directions") === "1" && url.searchParams.get("cartons") === "supply") {
        if (desk !== "positions" && desk !== "cartons") return json({error:"Проверьте раздел рабочего места."},400);
        const known = url.searchParams.get("knownRevision");
        const revision = known === null ? undefined : Number(known);
        if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))
          return json({error:"Проверьте версию поставки."},400);
        return json(await db.deskSnapshot(url.searchParams.get("supply"),desk,revision));
      }
      const state = await db.snapshot(
        url.searchParams.get("supply"),
        role === "collector" || url.searchParams.get("cartons") === "supply",
        url.searchParams.get("directions") === "1",
        role !== "collector" && url.searchParams.get("cartons") === "directory",
      );
      return json(
        role === "collector"
          ? { ...(state as object), dispatches: [], exports: [] }
          : state,
      );
    }
    if (request.method === "GET" && url.pathname === "/api/positions/search" && db.searchPositions)
      return json(await db.searchPositions(url));
    const numberPreview = url.pathname === "/api/warehouse/number-preview" ? db.warehouseNumberPreview : undefined;
    const readyExport = url.pathname === "/api/warehouse/ready-export" ? db.readyCartonExport : undefined;
    if (request.method === "POST" && (numberPreview || readyExport)) {
      if (role === "collector") return json({ error: "Выгрузки доступны руководителю." }, 403);
      if (!request.headers.get("content-type")?.startsWith("application/json"))
        return json({ error: "Ожидается JSON." }, 415);
      const body = await request.text();
      if (body.length > 20_000) return json({ error: "Вставьте более короткий список коробов." }, 413);
      const input = JSON.parse(body);
      if (readyExport) return json(await readyExport(input?.ids));
      if (numberPreview) {
        const scope = input?.scope ?? "stock";
        if (typeof input?.numbers !== "string" || (scope !== "stock" && scope !== "ready"))
          return json({ error: "Проверьте список коробов." }, 400);
        return json(await numberPreview(input.numbers, scope));
      }
    }
    if (
      request.method === "GET" &&
      url.pathname === "/api/warehouse" &&
      db.warehouse
    ) {
      if (role === "collector") {
        if (url.searchParams.has("export")) return json({ error: "Выгрузки доступны руководителю." }, 403);
        url.searchParams.delete("summary");
      }
      return json(await db.warehouse(url));
    }
    if (
      request.method === "GET" &&
      url.pathname === "/api/work-history" &&
      db.workHistory
    ) {
      if (role !== "owner") url.searchParams.delete("includeDemo");
      return json(await db.workHistory(url));
    }
    if (request.method === "GET" && url.pathname === "/api/revision")
      return json({ revision: await db.revision() });
    if (request.method === "GET" && url.pathname.startsWith("/api/exports/")) {
      if (role !== "owner" && role !== "manager")
        return json({ error: "Выгрузки доступны руководителю." }, 403);
      const item = await db.export(url.pathname.split("/").at(-1) ?? "");
      return item ? json(item) : json({ error: "Выгрузка не найдена." }, 404);
    }
    if (request.method === "POST" && url.pathname === "/api/command") {
      if (!request.headers.get("content-type")?.startsWith("application/json"))
        return json({ error: "Ожидается JSON." }, 415);
      const body = await request.text();
      if (body.length > 2_000_000)
        return json({ error: "Файл больше 2 МБ." }, 413);
      const command = JSON.parse(body) as Command;
      if (
        typeof command.action !== "string" ||
        typeof command.key !== "string" ||
        !command.payload ||
        typeof command.payload !== "object" ||
        Array.isArray(command.payload)
      )
        return json({ error: "Неверный формат операции." }, 400);
      if (role === "collector" && !collectorActions.has(command.action))
        return json({ error: "Эта операция доступна руководителю." }, 403);
      if(role==='manager'&&!managerActions.has(command.action))return json({error:'Эта операция доступна только владельцу.'},403);
      if (role === "manager" && command.action === "quality.confirmPositionStore") {
        const { positionId, expectedStore } = command.payload;
        if (typeof positionId !== "string" || !positionId.trim() || typeof expectedStore !== "string" || !/^[1-9]\d*$/.test(expectedStore))
          return json({ error: "Откройте карточку позиции и подтвердите магазин, указанный в справочнике." }, 400);
      }
      const result = await db.command(
        command.action,
        command.payload,
        command.key,
        actor,
      );
      if (command.receiptOnly === true && ((command.action === "work.save" && !command.payload.cartonId) || command.action === "allocation.place"))
        return json({ result, state: null, refreshRequired: true, receiptOnly: true });
      if (["legacy.restore", "legacy.adoptCarton", "catalog.attachLabels", "catalog.importWbPhotos"].includes(command.action))
        return json({ result, state: null, refreshRequired: true });
      const selected =
        typeof result.supplyId === "string"
          ? result.supplyId
          : command.supplyId;
      // A committed operation must never be reported as a failed save merely
      // because the subsequent view refresh is temporarily unavailable.
      try {
        return json({
          result,
          state: await db
            .snapshot(
              selected ?? null,
              role === "collector" || command.cartonScope === "supply",
              command.directions === true,
              role !== "collector" && command.cartonScope === "directory",
            )
            .then((state) =>
              role === "collector"
                ? { ...(state as object), dispatches: [], exports: [] }
                : state,
            ),
        });
      } catch {
        return json({ result, state: null, refreshRequired: true });
      }
    }
    return json({ error: "Страница не найдена." }, 404);
  } catch (error) {
    const raw = error instanceof Error ? error.message : "";
    if (!/[А-Яа-яЁё]/.test(raw)) {
      const kind = /expression tree is too large/i.test(raw) ? "query-depth"
        : /SQLITE_BUSY|database is locked|ASSEMBLY_REVISION_CONFLICT/i.test(raw) ? "busy"
        : /constraint|ASSEMBLY_/i.test(raw) ? "constraint" : /timeout/i.test(raw) ? "timeout" : "unknown";
      const trace = crypto.randomUUID().slice(0, 8);
      console.warn("assembly-command", { trace, kind, path: new URL(request.url).pathname === "/api/command" ? "command" : "read" });
      const reason = kind === "busy" ? "База занята." : kind === "constraint" ? "Данные не прошли проверку." :
        kind === "timeout" ? "Сервер не ответил вовремя." : "Результат операции не подтверждён.";
      return json({ error: `${reason} Обновите данные и проверьте результат. Код ${trace}.`, code: kind, trace }, 409);
    }
    return json({ error: raw, code: "VALIDATION" }, 409);
  }
}
