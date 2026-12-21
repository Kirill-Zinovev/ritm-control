import { catalogKey, digest, type CatalogDetail, type CatalogEntry } from "../shared/catalog";
import { json } from "./api";
import type { SqlStore } from "./database";
import { catalogDetail, requireCatalog as check, selectableCatalog } from "./catalog-store";
import { withLayoutMultiplicities, type LayoutCatalogFetcher } from "./layout-catalog";

export const catalogRoutePreviewPath = "/api/catalog/route-preview";
export const catalogRouteReapplyPath = "/api/catalog/route-reapply";
export const catalogRouteReapplyKind = "catalog.route-reapply";
const previewEndpoint = "https://ritm-catalog-route.internal/preview";
const auditKind = "catalog.route-review.v1";
const auditPrefix = `${auditKind}:`;
const tokenFormat = /^[a-f0-9]{64}$/;
const previewLimit = 500;
const unavailable = "Не удалось проверить задания Печати. Повторите попытку.";
const stalePlan = "Список заданий изменился. Проверьте новые количества перед сохранением.";
export const staleCatalogRouteCard = "Карточка уже изменена. Откройте её заново перед сохранением.";

export interface CatalogRouteReviewServices {
  fetcher: { fetch(request: Request): Promise<Response> };
  layouts?: LayoutCatalogFetcher;
}

type Route = { machine: string; printExtension: string };
type RouteDraft = Route & Pick<CatalogEntry, "rollMultiplicity" | "xeroxMultiplicity" | "sheetsPerUnit">;
type Product = Pick<CatalogEntry, "id" | "sku" | "market" | "store" | "machine" | "printExtension"> & { editRevision?: number };
type Department = "roll" | "box";
type RowIdentity = {
  id: string;
  kind: "stock" | "supply";
  sourceSupplyId: string;
  targetSupplyId?: string;
  sourceRowId: string;
  sourceRawUid?: string;
  from: Department;
  to: Department;
  fromCode: string;
  toCode: string;
};
type ReviewRow = RowIdentity & {
  name: string;
  quantity: number;
  fromMachine?: string;
  sourceRevision?: number;
  blocked?: string;
  step?: number;
  lower?: number;
  upper?: number;
  multiplicity?: number;
  sheetsPerUnit?: number;
};
type SavedChoice = RowIdentity & { sourceRevision: number; originalQuantity: number; quantity: number };
type Receipt = { token: string; choices: SavedChoice[] };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function int(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function safeText(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

function quantityLimit(kind: RowIdentity["kind"]) {
  return kind === "supply" ? 1_000_000 : Number.MAX_SAFE_INTEGER;
}

function readIdentity(value: Record<string, unknown>): RowIdentity | null {
  const { id, kind, sourceSupplyId, sourceRowId, targetSupplyId, sourceRawUid, from, to, fromCode, toCode } = value;
  if ((kind !== "supply" && kind !== "stock") ||
      !safeText(sourceSupplyId, 1, 1500) || !safeText(sourceRowId, 1, 1500) ||
      id !== JSON.stringify([kind, sourceSupplyId, sourceRowId]) ||
      (targetSupplyId !== undefined && !safeText(targetSupplyId, 1, 1500)) ||
      (sourceRawUid !== undefined && !safeText(sourceRawUid, 1, 1500)) ||
      (from !== "roll" && from !== "box") || (to !== "roll" && to !== "box") ||
      !safeText(fromCode, 0, 32) || !safeText(toCode, 0, 32)) return null;
  return { id, kind, sourceSupplyId, sourceRowId, from, to, fromCode, toCode,
    ...(sourceRawUid !== undefined && { sourceRawUid }),
    ...(targetSupplyId !== undefined && { targetSupplyId }) };
}

function readRow(value: unknown, reapply: boolean): ReviewRow | null {
  if (!record(value)) return null;
  const identity = readIdentity(value);
  if (!identity) return null;
  const limit = quantityLimit(identity.kind);
  const { name, quantity, blocked, sourceRevision, step, lower, upper, multiplicity, sheetsPerUnit, fromMachine } = value;
  if (sourceRevision !== undefined && !int(sourceRevision, 0)) return null;
  if (!safeText(name, 1, 4000) || !int(quantity, blocked === undefined ? 1 : 0) ||
      (blocked !== undefined && !safeText(blocked, 1, 128)) ||
      (blocked === undefined && (sourceRevision === undefined || !identity.targetSupplyId ||
        (reapply && !safeText(fromMachine, 1, 4000)))) ||
      (fromMachine !== undefined && !safeText(fromMachine, 0, 4000)) ||
      (step !== undefined && !int(step)) ||
      (lower !== undefined && (!int(lower, 1, limit) || step === undefined || lower >= quantity || lower % step !== 0)) ||
      (upper !== undefined && (!int(upper, 1, limit) || step === undefined || upper <= quantity || upper % step !== 0)) ||
      (multiplicity !== undefined && !(typeof multiplicity === "number" && Number.isFinite(multiplicity) && multiplicity > 0)) ||
      (sheetsPerUnit !== undefined && !(typeof sheetsPerUnit === "number" && Number.isFinite(sheetsPerUnit) && sheetsPerUnit > 0))) return null;
  return { ...identity, name, quantity,
    ...(fromMachine !== undefined && { fromMachine }),
    ...(blocked !== undefined && { blocked }), ...(sourceRevision !== undefined && { sourceRevision }),
    ...(step !== undefined && { step }), ...(lower !== undefined && { lower }), ...(upper !== undefined && { upper }),
    ...(multiplicity !== undefined && { multiplicity }), ...(sheetsPerUnit !== undefined && { sheetsPerUnit }) };
}

function route(product: Pick<CatalogEntry, "machine" | "printExtension">): Route {
  return { machine: product.machine.trim(), printExtension: (product.printExtension ?? "").trim().toUpperCase() };
}

function routeChanged(before: Route, after: Route): boolean {
  return catalogKey(before.machine) !== catalogKey(after.machine) || catalogKey(before.printExtension) !== catalogKey(after.printExtension);
}

function isIdentifiedProduct(product: Product) {
  return safeText(product.store, 1, 100) && safeText(product.sku, 1, 300);
}

function readDraft(value: unknown): RouteDraft {
  check(record(value), "Укажите станок, расширение и кратность.");
  const { machine, printExtension, rollMultiplicity, xeroxMultiplicity, sheetsPerUnit } = value;
  check(safeText(machine, 0, 4000) && safeText(printExtension, 0, 32) && /^[\p{L}\p{N}._-]*$/u.test(printExtension.trim()),
    "Проверьте станок и расширение печати.");
  const quantity = (text: unknown) => {
    check(safeText(text, 0, 4000), "Проверьте листы и кратность печати.");
    const trimmed = text.trim();
    const number = Number(trimmed.replace(",", "."));
    check(!trimmed || number > 0 && number <= 10_000_000, "Листы и кратность должны быть положительными числами.");
    return trimmed;
  };
  return { ...route({ machine, printExtension }), rollMultiplicity: quantity(rollMultiplicity),
    xeroxMultiplicity: quantity(xeroxMultiplicity), sheetsPerUnit: quantity(sheetsPerUnit) };
}

async function preview(
  services: CatalogRouteReviewServices, product: Product, draft: RouteDraft, importId: string, actor: string,
  reapply = false,
) {
  const before = route(product);
  let after = draft;
  let rows: ReviewRow[] = [];
  if (reapply || routeChanged(before, draft)) {
    const [effective] = await withLayoutMultiplicities([{ ...draft, sku: product.sku }], services.layouts);
    const { sku, rollMultiplicity, xeroxMultiplicity, sheetsPerUnit } = effective;
    after = { ...route(effective), rollMultiplicity, xeroxMultiplicity, sheetsPerUnit };
    let response: Response;
    try {
      response = await services.fetcher.fetch(new Request(previewEndpoint, {
        method: "POST",
        body: JSON.stringify({ sku, market: product.market, store: product.store, before, after, ...(reapply && { reapply: true }) }),
        headers: { "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      }));
    } catch {
      throw new Error(unavailable);
    }
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      check(false, response.status < 500 && record(data) && safeText(data.error, 1, 500) ? data.error : unavailable);
    }
    check(record(data) && data.status === "ready" && Array.isArray(data.rows) && data.rows.length <= previewLimit, unavailable);
    const received = data.rows.map((value: unknown) => readRow(value, reapply));
    check(received.every(row => row !== null) && new Set(received.map(row => row.id)).size === received.length, unavailable);
    rows = received;
  }
  const token = await digest(JSON.stringify([
    reapply ? catalogRouteReapplyKind : auditKind, actor, importId, product.id, product.editRevision ?? 0, before, draft,
    rows, ...(reapply ? [after] : []),
  ]));
  return { status: "ready" as const, token, rows };
}

export async function currentProduct(store: SqlStore, id: string, revision: number) {
  const [{ activeCatalogId } = { activeCatalogId: null }] = await store.all<{ activeCatalogId: string | null }>(
    "select active_catalog_id from av2_meta where id=1");
  const product: (CatalogDetail & { editRevision?: number }) | null =
    activeCatalogId ? await catalogDetail(store, activeCatalogId, id) : null;
  check(activeCatalogId && product && (product.editRevision ?? 0) === revision, staleCatalogRouteCard);
  check(isIdentifiedProduct(product), "Укажите магазин в карточке товара перед изменением маршрута.");
  return product;
}

function savedRouteDraft(product: CatalogDetail): RouteDraft {
  return readDraft({ ...product, printExtension: product.printExtension ?? "",
    rollMultiplicity: product.rollMultiplicity ?? "", xeroxMultiplicity: product.xeroxMultiplicity ?? "",
    sheetsPerUnit: product.sheetsPerUnit ?? "" });
}

export async function catalogRoutePreview(store: SqlStore, input: unknown, actor: string, services: CatalogRouteReviewServices) {
  check(record(input) && safeText(input.id, 1, 1500) && int(input.expectedRevision, 0), "Обновите карточку товара.");
  check(input.reapply === undefined || input.reapply === true && input.draft === undefined, "Проверьте сохранённый маршрут.");
  const product = await currentProduct(store, input.id, input.expectedRevision);
  const draft = input.reapply ? savedRouteDraft(product) : readDraft(input.draft);
  return json(await preview(services, product, draft, product.importId, actor, input.reapply === true));
}

async function reapplyAuditId(requestKey: string, rowId: string) {
  const hash = await digest(JSON.stringify([requestKey, rowId]));
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function catalogRouteReapply(store: SqlStore, input: unknown, actor: string, services: CatalogRouteReviewServices) {
  check(record(input) && safeText(input.id, 1, 1500) && int(input.expectedRevision, 0), "Обновите карточку товара.");
  const { id, expectedRevision, token } = input;
  check(typeof token === "string" && tokenFormat.test(token) && Array.isArray(input.choices) &&
    input.choices.length > 0 && input.choices.length <= previewLimit, "Выберите задания для изменения.");
  const choices = input.choices.map((choice: unknown) => {
    check(record(choice) && safeText(choice.id, 1, 12_500) && int(choice.quantity), "Проверьте задание и количество.");
    return { id: choice.id, quantity: choice.quantity };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  check(new Set(choices.map(choice => choice.id)).size === choices.length, "Задание указано дважды.");
  const requestKey = await digest(JSON.stringify([catalogRouteReapplyKind, actor, id, expectedRevision, token, choices]));
  const ids = await Promise.all(choices.map(choice => reapplyAuditId(requestKey, choice.id)));
  const readSavedCount = async () => {
    const [saved] = await store.all<{ count: number }>(`
      select count(*) count from av2_quality_repairs
      where kind=? and id in (select value from json_each(?))`, [catalogRouteReapplyKind, JSON.stringify(ids)]);
    return saved.count;
  };
  if (await readSavedCount() === choices.length) return json({ status: "submitted", count: choices.length });

  const product = await currentProduct(store, id, expectedRevision);
  const draft = savedRouteDraft(product);
  const current = await preview(services, product, draft, product.importId, actor, true);
  check(token === current.token, stalePlan);
  const rows = new Map(current.rows.filter(row => row.blocked === undefined).map(row => [row.id, row]));
  const target = { id, market: product.market, store: product.store, sku: product.sku,
    ...route(product), editRevision: expectedRevision, importId: product.importId };
  const events = choices.map(({ id: rowId, quantity }, index) => {
    const row = rows.get(rowId);
    const fromMachine = row?.fromMachine?.trim();
    check(row && row.sourceRevision !== undefined && fromMachine, "Задание недоступно.");
    const { sourceRevision, quantity: originalQuantity, step } = row;
    check(quantity <= quantityLimit(row.kind) && (step === undefined || quantity % step === 0),
      `Проверьте количество для задания «${row.name}» и его кратность.`);
    const source = { ...target, machine: fromMachine, printExtension: row.fromCode };
    check(originalQuantity !== quantity || row.from !== row.to || routeChanged(source, target),
      `Укажите новое количество для задания «${row.name}».`);
    const savedChoice = { ...readIdentity(row)!, sourceRevision, originalQuantity, quantity };
    return { id: ids[index], before: source, evidence: auditPrefix + JSON.stringify({ token, choices: [savedChoice] }) };
  });
  await store.batch([{
    sql: `insert into av2_quality_repairs(id,kind,entity_id,"before","after",evidence,actor,created_at)
      select json_extract(event.value,'$.id'),?,?||':'||json_extract(event.value,'$.id'),
        event.value->'$.before',?,json_extract(event.value,'$.evidence'),?,?
      from json_each(?) event where exists(
        select 1 from ${selectableCatalog} e
        where e.import_id=? and e.import_id=(select active_catalog_id from av2_meta where id=1)
          and e.entry_id=? and coalesce(json_extract(e.data,'$.editRevision'),0)=?
      ) on conflict(id) do nothing`,
    args: [catalogRouteReapplyKind, id + ":" + expectedRevision, JSON.stringify(target), actor, new Date().toISOString(),
      JSON.stringify(events), product.importId, id, expectedRevision],
  }]);
  check(await readSavedCount() === choices.length, staleCatalogRouteCard);
  return json({ status: "submitted", count: choices.length });
}

export async function validateCatalogRouteSave(
  services: CatalogRouteReviewServices | undefined, before: Product | null,
  after: Product & Pick<RouteDraft, "rollMultiplicity" | "xeroxMultiplicity" | "sheetsPerUnit">,
  input: unknown, importId: string, actor: string,
): Promise<string | undefined> {
  if (!services || !before || before.id !== after.id || !isIdentifiedProduct(before) || !routeChanged(route(before), route(after))) {
    check(input === undefined, stalePlan);
    return;
  }
  check(record(input) && typeof input.token === "string" && tokenFormat.test(input.token) && Array.isArray(input.choices),
    "Проверьте поставки и запасы перед сохранением.");
  const current = await preview(services, before, readDraft({ ...after, printExtension: after.printExtension ?? "" }), importId, actor);
  check(input.token === current.token, stalePlan);
  const available = new Map(current.rows.filter(row => row.blocked === undefined).map(row => [row.id, row]));
  check(input.choices.length === available.size, "Подтвердите количество по каждому доступному заданию.");
  const choices: SavedChoice[] = [];
  for (const choice of input.choices) {
    check(record(choice) && typeof choice.id === "string", "Проверьте выбранное задание.");
    const row = available.get(choice.id);
    check(row && row.sourceRevision !== undefined, "Задание недоступно или уже выбрано.");
    const { quantity } = choice;
    const { sourceRevision, quantity: originalQuantity, step } = row;
    check(int(quantity, 1, quantityLimit(row.kind)) && (step === undefined ? quantity === originalQuantity : quantity % step === 0),
      `Проверьте количество для задания «${row.name}» и его кратность.`);
    choices.push({ ...readIdentity(row)!, sourceRevision, originalQuantity, quantity });
    available.delete(row.id);
  }
  return auditPrefix + JSON.stringify({ token: current.token, choices });
}

export function readCatalogRouteReceipt(evidence: string | null): Receipt | null {
  if (!evidence?.startsWith(auditPrefix)) return null;
  const result: unknown = JSON.parse(evidence.slice(auditPrefix.length));
  check(record(result) && typeof result.token === "string" && tokenFormat.test(result.token) && Array.isArray(result.choices) &&
    result.choices.length <= previewLimit, "Не удалось прочитать подтверждение изменения маршрута.");
  const choices = result.choices.map((value: unknown) => {
    check(record(value), "Не удалось прочитать подтверждённое задание.");
    const identity = readIdentity(value);
    check(identity && int(value.sourceRevision, 0) && int(value.originalQuantity) &&
      int(value.quantity, 1, quantityLimit(identity.kind)), "Не удалось прочитать количество подтверждённого задания.");
    return { ...identity, sourceRevision: value.sourceRevision, originalQuantity: value.originalQuantity, quantity: value.quantity };
  });
  check(new Set(choices.map(choice => choice.id)).size === choices.length, "Подтверждённое задание указано дважды.");
  return { token: result.token, choices };
}
