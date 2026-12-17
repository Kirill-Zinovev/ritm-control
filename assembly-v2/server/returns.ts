import type { CatalogEntry } from "../shared/catalog";
import { missingLabelFields } from "../shared/product-label-fields";
import {
  moscowDay,
  outcomes,
  returnCard,
  isReturnEmployee,
  maxReturnQty,
  sheetCount,
  type ReturnBox,
  type ReturnCard,
  type ReturnCommand,
  type ReturnEmployee,
  type ReturnState,
} from "../shared/returns";
import { json } from "./api";
import { effectiveCatalogData, selectableCatalog } from "./catalog-store";
import type { SqlStore, Statement } from "./database";

const sql = (sql: string, ...args: Statement["args"]): Statement => ({ sql, args });
// ZZZ uses an existing Assembly SQLite file. Only a first explicit receipt initializes this isolated ledger.
const tables = [
  sql(`CREATE TABLE IF NOT EXISTS av2_return_boxes (
    number INTEGER PRIMARY KEY, employee TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT,
    qty INTEGER NOT NULL DEFAULT 0)`),
  sql(`CREATE TABLE IF NOT EXISTS av2_return_events (
    request_id TEXT PRIMARY KEY NOT NULL, employee TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
    carton INTEGER REFERENCES av2_return_boxes(number), sku TEXT NOT NULL, card TEXT, missing TEXT NOT NULL,
    intent TEXT NOT NULL, created_at TEXT NOT NULL,
    CHECK (action NOT IN ('accept','close') OR carton IS NOT NULL))`),
];
const indexes = [
  sql("CREATE UNIQUE INDEX IF NOT EXISTS av2_return_open ON av2_return_boxes(employee) WHERE closed_at IS NULL"),
  sql("CREATE INDEX IF NOT EXISTS av2_return_closed ON av2_return_boxes(closed_at)"),
  sql("CREATE INDEX IF NOT EXISTS av2_return_day ON av2_return_events(created_at)"),
  sql("CREATE INDEX IF NOT EXISTS av2_return_carton ON av2_return_events(carton)"),
];

class ReturnError extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ReturnError(message);
}
async function initialized(store: SqlStore) {
  return (await store.all("SELECT 1 FROM sqlite_master WHERE type='index' AND name='av2_return_open'")).length > 0;
}
async function readState(store: SqlStore, employee: ReturnEmployee | null, day: string): Promise<ReturnState> {
  const start = Date.parse(day + "T00:00:00+03:00");
  check(Number.isFinite(start) && moscowDay(start) === day, "Укажите дату.");
  if (!(await initialized(store))) return { boxes: [], lines: [] };
  const from = new Date(start).toISOString(),
    until = new Date(start + 86400000).toISOString();
  const scope = employee
    ? "b.employee=? AND (b.closed_at IS NULL OR (b.closed_at>=? AND b.closed_at<?))"
    : "b.closed_at>=? AND b.closed_at<?";
  const args = employee ? [employee, from, until] : [from, until];
  const [rows, totals] = await store.readBatch([
    sql(
      `SELECT b.number,b.employee,b.created_at,b.closed_at,b.qty,e.card,count(*) pieces,min(e.created_at) added
      FROM av2_return_boxes b JOIN av2_return_events e ON e.carton=b.number AND e.action='accept'
      WHERE ${scope} GROUP BY b.number,e.card ORDER BY b.number DESC,max(e.created_at) DESC`,
      ...args,
    ),
    sql(
      `SELECT employee,action,sku,carton,missing,count(*) qty FROM av2_return_events
      WHERE created_at>=? AND created_at<? AND action!='close' ${employee ? "AND employee=?" : ""}
      GROUP BY employee,action,sku,carton,missing ORDER BY max(created_at) DESC`,
      from,
      until,
      ...(employee ? [employee] : []),
    ),
  ]);
  const boxes = new Map<number, ReturnBox>();
  for (const raw of rows) {
    const row = raw as {
      number: number;
      employee: ReturnEmployee;
      createdAt: string;
      closedAt: string | null;
      qty: number;
      card: string;
      pieces: number;
      added: string;
    };
    const c: ReturnCard = JSON.parse(row.card);
    let box = boxes.get(row.number);
    if (!box) {
      box = {
        id: String(row.number),
        label: "ВОЗ" + row.number,
        employee: row.employee,
        createdAt: row.createdAt,
        closedAt: row.closedAt,
        state: row.closedAt ? "closed" : "open",
        version: row.qty,
        current: !row.closedAt,
        qty: row.qty,
        market: c.market,
        store: c.store,
        itemCount: 0,
        items: [],
      };
      boxes.set(row.number, box);
    }
    if (box.market !== c.market || box.store !== c.store) box.mixed = true;
    box.items.push({
      id: box.id + "-" + box.itemCount,
      cartonId: box.id,
      sku: c.sku,
      name: c.name,
      employee: row.employee,
      market: c.market,
      store: c.store,
      photoId: c.photoId,
      photoUrl: c.photoUrl,
      catalogImportId: c.importId,
      qty: row.pieces,
      createdAt: row.added,
      supply: "Возвраты",
      comment: "",
    });
    box.itemCount++;
  }
  return { boxes: [...boxes.values()], lines: totals as unknown as ReturnState["lines"] };
}

async function verifiedCard(store: SqlStore, input: ReturnCard): Promise<ReturnCard> {
  check(typeof input.id === "string" && typeof input.importId === "string", "Выберите товар заново.");
  const [entry] = await store.all<{ data: string }>(
    `SELECT ${effectiveCatalogData()} data FROM ${selectableCatalog} e
    WHERE e.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1) AND e.import_id=? AND e.entry_id=?`,
    [input.importId, input.id],
  );
  check(entry, "Карточка недоступна. Найдите артикул заново.");
  const card = returnCard({ ...(JSON.parse(entry.data) as CatalogEntry), importId: input.importId });
  if (card.wbExport?.barcodes.includes(input.barcode)) card.barcode = input.barcode;
  check(JSON.stringify(card) === JSON.stringify(returnCard(input)), "Карточка изменилась. Найдите артикул заново.");
  return card;
}

async function write(store: SqlStore, actor: string, input: ReturnCommand) {
  const { requestId, employee, action, carton, version, checked, labelled } = input;
  const qty = input.qty === undefined ? 1 : input.qty;
  check(
    Number.isSafeInteger(qty) && qty >= 1 && qty <= maxReturnQty && (action !== "close" || qty === 1),
    `Укажите целое количество от 1 до ${maxReturnQty}.`,
  );
  check(
    isReturnEmployee(employee) &&
      typeof action === "string" &&
      (action === "close" || Object.hasOwn(outcomes, action)) &&
      typeof requestId === "string" &&
      /^[a-f0-9-]{36}$/i.test(requestId),
    "Проверьте сотрудника и действие.",
  );
  check(
    Array.isArray(checked) &&
      checked.length <= 500 &&
      typeof input.code === "string" &&
      input.code.length <= 150 &&
      Number.isSafeInteger(version) &&
      version >= 0 &&
      (carton === null ? version === 0 : Number.isSafeInteger(carton) && carton > 0 && version > 0),
    "Обновите данные короба.",
  );
  const intent = JSON.stringify([
    employee,
    action,
    carton,
    version,
    input.card?.id,
    input.card?.importId,
    input.code,
    checked,
    labelled,
    ...(qty === 1 ? [] : [qty]),
  ]);
  const exists = await initialized(store);
  async function replay() {
    const [prior] = await store.all<{ intent: string; actor: string }>(
      "SELECT intent,actor FROM av2_return_events WHERE request_id=?",
      [requestId],
    );
    check(!prior || (prior.intent === intent && prior.actor === actor), "Номер операции уже использован.");
    return !!prior;
  }
  if (exists && (await replay())) return;
  const card = input.card ? await verifiedCard(store, input.card) : null;
  const sku = card?.sku || input.code.trim();
  check(
    action === "close" ? carton && !card : sku && (card || action === "review"),
    "Выберите карточку или укажите артикул для проверки.",
  );
  const count = sheetCount(card);
  check(
    checked.every((n) => Number.isInteger(n) && n >= 1 && n <= count) && new Set(checked).size === checked.length,
    "Проверьте номера листов.",
  );
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !checked.includes(n));
  if (action === "accept") {
    check(card && count && !missing.length, "Подтвердите все листы по справочнику.");
    check(labelled === true && !missingLabelFields(card, true).length, "Проверьте штрихкод и подтвердите наклейку.");
  }
  if (action === "incomplete") check(!count || missing.length, "Укажите, какие листы отсутствуют.");
  const now = new Date().toISOString();
  // Some D1 adapters prepare every statement before executing the first one.
  if (!exists) {
    await store.batch(tables);
    await store.batch(indexes);
  }
  const batch: Statement[] = [];
  if (action === "accept" && !carton)
    batch.push(sql("INSERT INTO av2_return_boxes(employee,created_at) VALUES(?,?)", employee, now));
  // A stale number or quantity yields NULL and invalidates the entire batch, including a new carton.
  const affectsBox = action === "accept" || action === "close";
  const target = affectsBox
    ? `(SELECT number FROM av2_return_boxes
    WHERE employee=? AND closed_at IS NULL AND qty=? AND (? IS NULL OR number=?))`
    : "NULL";
  // Keep the original one-event-per-unit ledger. A single atomic statement
  // gives all items the same validated carton. Only the first ID is a UUID
  // accepted by the API, so retrying the batch replays exactly one intent.
  batch.push(
    sql(
      `WITH RECURSIVE units(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM units WHERE n<?)
      INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
      SELECT ? || CASE WHEN n=1 THEN '' ELSE ':'||n END,?,?,?,?,?,?,?,?,${target} FROM units`,
      qty,
      requestId,
      employee,
      action,
      actor,
      sku,
      card ? JSON.stringify(card) : null,
      action === "incomplete" ? missing.join(", ") : "",
      intent,
      now,
      ...(affectsBox ? [employee, version, carton, carton] : []),
    ),
  );
  if (action === "accept")
    batch.push(
      sql(
        `UPDATE av2_return_boxes SET qty=qty+?
    WHERE number=(SELECT carton FROM av2_return_events WHERE request_id=?)`,
        qty,
        requestId,
      ),
    );
  if (action === "close") batch.push(sql("UPDATE av2_return_boxes SET closed_at=? WHERE number=?", now, carton));
  try {
    await store.batch(batch);
  } catch (error) {
    if ((await initialized(store)) && (await replay())) return;
    if (/constraint/i.test(String(error)))
      throw new ReturnError("Короб уже изменён. Обновите список перед продолжением.");
    throw error;
  }
}

export async function returnsApi(
  req: Request,
  store: SqlStore,
  role: "owner" | "manager" | "collector",
  actor: string,
  assigned?: ReturnEmployee,
) {
  try {
    const url = new URL(req.url);
    if (req.method === "GET") {
      const employee = url.searchParams.get("employee");
      if (assigned && employee !== assigned) return json({ error: "Доступны только свои возвраты." }, 403);
      if (!employee && role === "collector") return json({ error: "Выберите сотрудника." }, 403);
      check(employee === null || isReturnEmployee(employee), "Проверьте сотрудника.");
      return json(await readState(store, employee, url.searchParams.get("day") ?? moscowDay()));
    }
    if (req.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
    check(req.headers.get("content-type")?.startsWith("application/json"), "Проверьте формат запроса.");
    const body = await req.text();
    check(body.length <= 16000, "Слишком длинная запись.");
    const command = JSON.parse(body);
    check(command && typeof command === "object", "Проверьте запись.");
    if (assigned && command.employee !== assigned) return json({ error: "Доступны только свои возвраты." }, 403);
    await write(store, actor, command);
    return json({ ok: true });
  } catch (error) {
    if (error instanceof ReturnError) return json({ error: error.message }, 409);
    if (error instanceof SyntaxError) return json({ error: "Проверьте данные." }, 400);
    return json({ error: "Не удалось сверить возвраты. Повторите запрос." }, 503);
  }
}
