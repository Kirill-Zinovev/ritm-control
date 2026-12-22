import { labelBatchLimit, labelCopyLimit } from "../shared/labels";
import type { CatalogEntry } from "../shared/catalog";
import { missingLabelFields } from "../shared/product-label-fields";
import {
  moscowDay,
  outcomes,
  returnCard,
  isReturnEmployee,
  maxReturnBatchArticles,
  maxReturnBoxNameLength,
  maxReturnQty,
  returnBoxLabel,
  sheetCount,
  type ReturnBox,
  type ReturnBatchCommand,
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
const boxNamesTable = sql(`CREATE TABLE IF NOT EXISTS av2_return_box_names (
  number INTEGER PRIMARY KEY REFERENCES av2_return_boxes(number), name TEXT NOT NULL)`);
const cancellationsTable = sql(`CREATE TABLE IF NOT EXISTS av2_return_cancellations (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES av2_return_events(request_id),
  removal_id TEXT NOT NULL REFERENCES av2_return_events(request_id))`);

// The lifetime accepted count and recorded corrections advance the version independently of current stock.
const boxVersion = `(b.qty + (SELECT count(*) FROM av2_return_events revision
  WHERE revision.carton=b.number AND revision.action IN ('remove-box','remove-items')))`;
const openBoxTarget = `(SELECT b.number FROM av2_return_boxes b
  WHERE b.employee=? AND b.closed_at IS NULL AND ${boxVersion}=? AND (? IS NULL OR b.number=?))`;
const activeEvent = (alias: string) => `NOT EXISTS (
  SELECT 1 FROM av2_return_cancellations canceled WHERE canceled.event_id=${alias}.request_id)`;
const receiptUnits = "units(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM units WHERE n<?)";
const receiptUnitId = "? || CASE WHEN n=1 THEN '' ELSE ':'||n END";
const addToLifetimeQty = (qty: number, requestId: string) => sql(
  `UPDATE av2_return_boxes SET qty=qty+?
  WHERE number=(SELECT carton FROM av2_return_events WHERE request_id=?)`,
  qty, requestId,
);

class ReturnError extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ReturnError(message);
}
async function initialized(store: SqlStore) {
  return (await store.all("SELECT 1 FROM sqlite_master WHERE type='index' AND name='av2_return_open'")).length > 0;
}
function checkedBoxName(value: unknown): string {
  const message = `Введите название короба в одну строку, до ${maxReturnBoxNameLength} символов.`;
  check(typeof value === "string" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value), message);
  const name = value.trim().normalize("NFC");
  check(name.length <= maxReturnBoxNameLength, message);
  return name;
}
const validBoxVersion = (carton: number | null, version: number) => Number.isSafeInteger(version) &&
  version >= 0 && (carton === null ? version === 0 : Number.isSafeInteger(carton) && carton > 0 && version > 0);
const validRequestId = (requestId: unknown) => typeof requestId === "string" && /^[a-f0-9-]{36}$/i.test(requestId);

async function readState(store: SqlStore, employee: ReturnEmployee | null, day: string, includeTargets = false): Promise<ReturnState> {
  const all = !employee && day === "all";
  const start = all ? 0 : Date.parse(day + "T00:00:00+03:00");
  check(all || (Number.isFinite(start) && moscowDay(start) === day), "Укажите дату.");
  const schema = await store.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE name IN ('av2_return_open','av2_return_box_names','av2_return_cancellations')",
  );
  if (!schema.some(({ name }) => name === "av2_return_open")) return { boxes: [], lines: [] };
  const hasNames = schema.some(({ name }) => name === "av2_return_box_names");
  const hasCancellations = schema.some(({ name }) => name === "av2_return_cancellations");
  const stillActive = (alias: string) => hasCancellations ? `AND ${activeEvent(alias)}` : "";
  const from = new Date(start).toISOString(),
    until = new Date(start + 86400000).toISOString();
  const scope = all ? "1=1" : employee
    ? "b.employee=? AND (b.closed_at IS NULL OR (b.closed_at>=? AND b.closed_at<?))"
    : "b.closed_at>=? AND b.closed_at<?";
  const args = all ? [] : employee ? [employee, from, until] : [from, until];
  const [rows, totals] = await store.readBatch([
    sql(
      `SELECT b.number,b.employee,b.created_at,b.closed_at,${boxVersion} version,e.card,count(*) pieces,min(e.created_at) added,
        (SELECT item.request_id FROM av2_return_events item
          WHERE item.carton=b.number AND item.action='accept' AND item.card=e.card ${stillActive("item")}
          ORDER BY item.rowid LIMIT 1) item_id,
        ${hasNames ? "n.name" : "NULL AS name"}
      FROM av2_return_boxes b JOIN av2_return_events e ON e.carton=b.number AND e.action='accept'
      ${hasNames ? "LEFT JOIN av2_return_box_names n ON n.number=b.number" : ""}
      WHERE ${scope} ${stillActive("e")} GROUP BY b.number,e.card ORDER BY b.number DESC,max(e.created_at) DESC`,
      ...args,
    ),
    sql(
      `SELECT employee,action,sku,carton,missing,count(*) qty,
        ${hasNames ? "n.name AS carton_name" : "NULL AS carton_name"}
      FROM av2_return_events e
      ${hasNames ? "LEFT JOIN av2_return_box_names n ON n.number=e.carton" : ""}
      WHERE ${all ? "" : "created_at>=? AND created_at<? AND"} action IN ('accept','incomplete','defect','review')
        ${employee ? "AND employee=?" : ""} ${stillActive("e")}
      GROUP BY employee,action,sku,carton,missing ORDER BY max(created_at) DESC`,
      ...(all ? [] : [from, until]),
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
      version: number;
      name: string | null;
      card: string;
      pieces: number;
      added: string;
      itemId: string;
    };
    const c: ReturnCard = JSON.parse(row.card);
    let box = boxes.get(row.number);
    if (!box) {
      box = {
        id: String(row.number),
        label: returnBoxLabel(row.number, row.name),
        ...(row.name ? { name: row.name } : {}),
        employee: row.employee,
        createdAt: row.createdAt,
        closedAt: row.closedAt,
        state: row.closedAt ? "closed" : "open",
        version: row.version,
        current: !row.closedAt,
        qty: 0,
        market: c.market,
        store: c.store,
        itemCount: 0,
        items: [],
      };
      boxes.set(row.number, box);
    }
    if (box.market !== c.market || box.store !== c.store) box.mixed = true;
    box.items.push({
      id: row.itemId,
      cartonId: box.id,
      sku: c.sku,
      barcode: c.barcode,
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
    box.qty += row.pieces;
    box.itemCount++;
  }
  const lines = (totals as unknown as (ReturnState["lines"][number] & { cartonName: string | null })[]).map(
    ({ cartonName, ...line }) =>
      cartonName && line.carton ? { ...line, cartonLabel: returnBoxLabel(line.carton, cartonName) } : line,
  );
  const state: ReturnState = { boxes: [...boxes.values()], lines };
  if (includeTargets && employee) {
    const targets = await store.all<{ number: number; name: string | null; version: number; closedAt: string }>(
      `SELECT b.number, b.closed_at, ${boxVersion} version, ${hasNames ? "n.name" : "NULL AS name"}
       FROM av2_return_boxes b
       ${hasNames ? "LEFT JOIN av2_return_box_names n ON n.number=b.number" : ""}
       WHERE b.employee=? AND b.closed_at IS NOT NULL AND EXISTS (
         SELECT 1 FROM av2_return_events e WHERE e.carton=b.number AND e.action='accept' ${stillActive("e")}
       ) ORDER BY b.closed_at DESC, b.number DESC`, [employee],
    );
    state.closedTargets = targets.map(({ number, name, version, closedAt }) => ({
      id: String(number), label: returnBoxLabel(number, name), version, closedAt,
    }));
  }
  return state;
}

function verifyReturnCard(input: ReturnCard, data: string | null | undefined): ReturnCard {
  check(data, "Карточка недоступна. Найдите артикул заново.");
  const card = returnCard({ ...(JSON.parse(data) as CatalogEntry), importId: input.importId });
  if (card.wbExport?.barcodes.includes(input.barcode)) card.barcode = input.barcode;
  check(JSON.stringify(card) === JSON.stringify(returnCard(input)), "Карточка изменилась. Найдите артикул заново.");
  return card;
}

async function verifiedCard(store: SqlStore, input: ReturnCard): Promise<ReturnCard> {
  check(typeof input.id === "string" && typeof input.importId === "string", "Выберите товар заново.");
  const [entry] = await store.all<{ data: string }>(
    `SELECT ${effectiveCatalogData()} data FROM ${selectableCatalog} e
    WHERE e.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1) AND e.import_id=? AND e.entry_id=?`,
    [input.importId, input.id],
  );
  return verifyReturnCard(input, entry?.data);
}

async function prepareReceipt(store: SqlStore, requestId: string, actor: string, intent: string) {
  const exists = await initialized(store);
  async function replay() {
    const [prior] = await store.all<{ intent: string; actor: string }>(
      "SELECT intent,actor FROM av2_return_events WHERE request_id=?",
      [requestId],
    );
    check(!prior || (prior.intent === intent && prior.actor === actor), "Номер операции уже использован.");
    return !!prior;
  }
  const recorded = exists && await replay();
  async function commit(batch: Statement[]) {
    try {
      await store.batch(batch);
    } catch (error) {
      if ((await initialized(store)) && (await replay())) return;
      if (/NOT NULL constraint failed: av2_return_events\.sku/i.test(String(error)))
        throw new ReturnError("Карточки изменились. Найдите артикулы заново.");
      if (/constraint/i.test(String(error)))
        throw new ReturnError("Короб уже изменён. Обновите список перед продолжением.");
      throw error;
    }
  }
  return { exists, recorded, commit };
}

async function initializeReceiptTables(store: SqlStore, exists: boolean, needsNames: boolean) {
  // Some D1 adapters prepare every statement before executing the first one.
  if (!exists) {
    await store.batch(tables);
    await store.batch(indexes);
  }
  if (needsNames) await store.batch([boxNamesTable]);
}

const setBoxName = (name: string, requestId: string) => sql(
  `INSERT INTO av2_return_box_names(number,name)
  SELECT carton,? FROM av2_return_events WHERE request_id=?
  ON CONFLICT(number) DO UPDATE SET name=excluded.name`,
  name, requestId,
);

// The proof covers the fields in returnCard; a catalog change between read and receipt invalidates the batch.
const returnCardProof = (data: string) => `json_extract(${data}, '$.id','$.market','$.store','$.sku','$.barcode',
  '$.name','$.size','$.packaging','$.sheetsPerUnit','$.photoId','$.photoUrl','$.wbExport')`;

async function writeBatch(store: SqlStore, actor: string, input: ReturnBatchCommand) {
  const { requestId, employee, carton, version, complete, labelled, items, boxName } = input;
  check(isReturnEmployee(employee) && validRequestId(requestId), "Проверьте сотрудника и действие.");
  check(validBoxVersion(carton, version), "Обновите данные короба.");
  const name = boxName === undefined ? "" : checkedBoxName(boxName);
  check(!name || !carton, "Выберите текущий короб или укажите название для нового.");
  check(complete === true && labelled === true, "Подтвердите проверку комплектов и наклейку штрихкодов.");
  const fromLabels = input.fromLabels === true;
  const closed = input.previousClosedAt;
  if (closed !== undefined) {
    check(fromLabels && carton !== null && typeof closed === "string" && Number.isFinite(Date.parse(closed)),
      "Проверьте выбранный закрытый короб.");
  }
  const limit = fromLabels ? labelBatchLimit : maxReturnBatchArticles;
  const unitLimit = fromLabels ? labelCopyLimit : maxReturnQty;
  check(Array.isArray(items) && items.length > 0 && items.length <= limit,
    `Выберите от 1 до ${limit} позиций.`);
  check(items.every(item => Number.isSafeInteger(item?.qty) && item.qty >= 1 && item.qty <= maxReturnQty &&
    typeof item.card?.id === "string" && typeof item.card.importId === "string"), "Проверьте карточки и количество.");
  const qty = items.reduce((sum, item) => sum + item.qty, 0);
  check(qty <= unitLimit, `За один раз можно добавить до ${unitLimit} шт.`);
  const intent = JSON.stringify([employee, input.action, carton, version, name,
    ...(fromLabels ? ["labels", closed ?? null] : []),
    items.map(item => [returnCard(item.card), item.qty])]);
  const { exists, recorded, commit } = await prepareReceipt(store, requestId, actor, intent);
  if (recorded) return;

  const catalogIds = items.map(({ card }) => [card.importId, card.id]);
  const snapshots = await store.all<{ data: string | null; proof: string | null }>(
    `WITH current AS (
      SELECT CAST(i.key AS INTEGER) item_order,${effectiveCatalogData()} data
      FROM json_each(?) i LEFT JOIN ${selectableCatalog} e ON e.import_id=json_extract(i.value,'$[0]')
        AND e.entry_id=json_extract(i.value,'$[1]') AND e.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1))
    SELECT data,${returnCardProof("data")} proof FROM current ORDER BY item_order`,
    [JSON.stringify(catalogIds)],
  );
  const accepted = items.map((item, index) => {
    const snapshot = snapshots[index];
    const card = verifyReturnCard(item.card, snapshot?.data);
    check(sheetCount(card), `Укажите число листов в справочнике для «${card.sku}».`);
    check(!missingLabelFields(card, true).length, `Проверьте данные для этикетки «${card.sku}».`);
    return { importId: card.importId, id: card.id, sku: card.sku, card: JSON.stringify(card),
      qty: item.qty, proof: snapshot.proof };
  });
  await initializeReceiptTables(store, exists, Boolean(name));
  const now = new Date().toISOString();
  const batch: Statement[] = [];
  if (closed !== undefined) await store.batch([cancellationsTable]);
  // Verify ownership, snapshot and remaining contents in the same statement as the insert.
  const destination = closed === undefined ? openBoxTarget : `(SELECT b.number FROM av2_return_boxes b
    WHERE b.employee=? AND ${boxVersion}=? AND b.number=? AND b.closed_at=?
      AND EXISTS (SELECT 1 FROM av2_return_events e WHERE e.carton=b.number AND e.action='accept' AND ${activeEvent("e")}))`;
  if (carton === null) batch.push(sql("INSERT INTO av2_return_boxes(employee,created_at) VALUES(?,?)", employee, now));
  batch.push(sql(
    `WITH RECURSIVE items(item_order,id,import_id,sku,card,qty,proof) AS (
      SELECT CAST(key AS INTEGER),json_extract(value,'$.id'),json_extract(value,'$.importId'),
        json_extract(value,'$.sku'),json_extract(value,'$.card'),json_extract(value,'$.qty'),json_extract(value,'$.proof')
      FROM json_each(?)
    ), units(item_order,copy) AS (
      SELECT item_order,1 FROM items
      UNION ALL SELECT units.item_order,copy+1 FROM units JOIN items USING(item_order) WHERE copy<items.qty
    ), numbered AS (
      SELECT row_number() OVER (ORDER BY item_order,copy) n,sku,card FROM units JOIN items USING(item_order)
    ), verified AS (
      SELECT count(*) n FROM items JOIN ${selectableCatalog} e
        ON e.import_id=items.import_id AND e.entry_id=items.id AND e.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1)
      WHERE ${returnCardProof(effectiveCatalogData())}=items.proof
    )
    INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
    SELECT ${receiptUnitId},?,'accept',?,
      CASE WHEN (SELECT n FROM verified)=? THEN sku END,card,'',CASE WHEN n=1 THEN ? ELSE '' END,?,
      ${destination}
    FROM numbered ORDER BY n`,
    JSON.stringify(accepted), requestId, employee, actor, accepted.length, intent, now,
    employee, version, carton, closed ?? carton,
  ));
  if (name) batch.push(setBoxName(name, requestId));
  batch.push(addToLifetimeQty(qty, requestId));
  await commit(batch);
}

function removalStatements(input: ReturnCommand, itemIds: string[], actor: string, intent: string, now: string): Statement[] {
  const { requestId, employee, action, carton, version, previousClosedAt, removeQty } = input;
  const ids = JSON.stringify(itemIds);
  const selectedAnchors = "item.request_id IN (SELECT value FROM json_each(?))";
  const acceptedInBox = (alias: string) => `${alias}.carton=b.number AND ${alias}.action='accept' AND ${activeEvent(alias)}`;
  const selectedCards = `e.card IN (SELECT item.card FROM av2_return_events item
    WHERE ${acceptedInBox("item")} AND ${selectedAnchors})`;
  return [
    // NOT NULL on employee makes stale, cross-employee and incomplete selections abort the entire batch.
    sql(
      `INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
      VALUES (?, (SELECT b.employee FROM av2_return_boxes b
        WHERE b.number=? AND b.employee=? AND ${boxVersion}=? AND b.closed_at IS ?
        AND EXISTS(SELECT 1 FROM av2_return_events e WHERE ${acceptedInBox("e")})
        AND NOT EXISTS(SELECT 1 FROM av2_return_events e WHERE ${acceptedInBox("e")} AND e.employee<>b.employee)
        ${itemIds.length ? `AND (SELECT count(*) FROM av2_return_events item
          WHERE ${acceptedInBox("item")} AND ${selectedAnchors})=?` : ""}
        ${removeQty === undefined ? "" : `AND (SELECT count(*) FROM av2_return_events e
          WHERE ${acceptedInBox("e")} AND ${selectedCards})>=?`}), ?, ?, '', NULL, '', ?, ?, ?)`,
      requestId, carton, employee, version, previousClosedAt ?? null,
      ...(itemIds.length ? [ids, itemIds.length] : []), ...(removeQty === undefined ? [] : [ids, removeQty]),
      action, actor, intent, now, carton,
    ),
    // Removing units from the newest receipts keeps the displayed group anchor until its last unit is removed.
    sql(
      `INSERT INTO av2_return_cancellations(event_id,removal_id)
      SELECT e.request_id,removal.request_id FROM av2_return_events removal
      JOIN av2_return_boxes b ON b.number=removal.carton
      JOIN av2_return_events e ON ${acceptedInBox("e")}
      WHERE removal.request_id=?
      ${itemIds.length ? `AND ${selectedCards}` : ""}
      ${removeQty === undefined ? "" : "ORDER BY e.rowid DESC LIMIT ?"}`,
      requestId, ...(itemIds.length ? [ids] : []), ...(removeQty === undefined ? [] : [removeQty]),
    ),
    sql(
      `UPDATE av2_return_boxes AS b SET closed_at=? WHERE b.number=? AND b.closed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM av2_return_events e WHERE ${acceptedInBox("e")})`,
      now, carton,
    ),
  ];
}

function additionStatements(
  input: ReturnCommand, itemId: string, qty: number, actor: string, intent: string, now: string,
): Statement[] {
  const { requestId, employee, carton, version, previousClosedAt } = input;
  return [
    // Keep the accepted snapshot, including its barcode. A missing source fails on NOT NULL.
    sql(
      `WITH RECURSIVE ${receiptUnits}, source AS (
        SELECT e.employee,e.carton,e.sku,e.card FROM av2_return_boxes b
        JOIN av2_return_events e ON e.carton=b.number AND e.employee=b.employee
        WHERE b.number=? AND b.employee=? AND ${boxVersion}=? AND b.closed_at=?
        AND e.request_id=? AND e.action='accept' AND e.card IS NOT NULL AND ${activeEvent("e")}
      )
      INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
      SELECT ${receiptUnitId},source.employee,'accept',?,source.sku,source.card,'',?,?,source.carton
      FROM units LEFT JOIN source ON true`,
      qty, carton, employee, version, previousClosedAt ?? null, itemId, requestId, actor, intent, now,
    ),
    addToLifetimeQty(qty, requestId),
  ];
}

// Reverse one whole receipt (including its numbered copies) only while it is
// the last action of this operator. Preserve the originals for history.
async function undoReceipt(store: SqlStore, actor: string, command: {employee: ReturnEmployee; requestId: string; receipt: string}) {
  const {employee,requestId,receipt}=command;
  check(isReturnEmployee(employee) && validRequestId(requestId) && validRequestId(receipt), "Проверьте операцию.");
  const intent=JSON.stringify([employee,"undo",receipt]);
  const {exists,recorded,commit}=await prepareReceipt(store,requestId,actor,intent);
  if(recorded) return;
  check(exists,"Нет операции для отмены.");
  await store.batch([cancellationsTable]);
  const group = "substr(e.request_id,1,36)=?";
  await commit([
    sql(`INSERT INTO av2_return_events(request_id,employee,action,actor,sku,missing,intent,created_at,carton)
      SELECT ?,src.employee,'remove-items',?,'','',?,?,src.carton FROM (SELECT 1) guard
      LEFT JOIN av2_return_events src ON src.request_id=? AND src.employee=? AND src.actor=?
        AND src.action IN ('accept','incomplete','defect','review')
        AND (src.carton IS NULL OR EXISTS (SELECT 1 FROM av2_return_boxes b WHERE b.number=src.carton AND b.employee=src.employee AND b.closed_at IS NULL))
        AND (SELECT substr(last.request_id,1,36) FROM av2_return_events last WHERE last.employee=src.employee ORDER BY last.rowid DESC LIMIT 1)=src.request_id
        AND NOT EXISTS(SELECT 1 FROM av2_return_events e WHERE ${group} AND NOT ${activeEvent("e")})`,
      requestId,actor,intent,new Date().toISOString(),receipt,employee,actor,receipt),
    sql(`INSERT INTO av2_return_cancellations(event_id,removal_id)
      SELECT e.request_id,? FROM av2_return_events e WHERE ${group} AND e.employee=? AND e.actor=?`,requestId,receipt,employee,actor),
    sql(`UPDATE av2_return_boxes AS b SET closed_at=? WHERE b.number=(SELECT carton FROM av2_return_events WHERE request_id=?)
      AND NOT EXISTS(SELECT 1 FROM av2_return_events e WHERE e.carton=b.number AND e.action='accept' AND ${activeEvent("e")})`,
      new Date().toISOString(),requestId)
  ]);
}

async function write(store: SqlStore, actor: string, input: ReturnCommand) {
  const { requestId, employee, action, carton, version, checked, labelled } = input;
  const rename = action === "rename";
  const removal = action === "remove-box" || action === "remove-items";
  const addition = action === "add-items";
  const correction = removal || addition;
  const qty = input.qty === undefined ? 1 : input.qty;
  check(
    Number.isSafeInteger(qty) && qty >= 1 && qty <= maxReturnQty &&
      ((action !== "close" && !rename && !removal) || qty === 1) &&
      (!addition || input.qty !== undefined),
    `Укажите целое количество от 1 до ${maxReturnQty}.`,
  );
  check(
    isReturnEmployee(employee) &&
      typeof action === "string" &&
      (action === "close" || rename || correction || Object.hasOwn(outcomes, action)) &&
      validRequestId(requestId),
    "Проверьте сотрудника и действие.",
  );
  check(
    Array.isArray(checked) &&
      checked.length <= 500 &&
      typeof input.code === "string" &&
      input.code.length <= 150 &&
      validBoxVersion(carton, version),
    "Обновите данные короба.",
  );
  const name = input.boxName === undefined && !rename ? "" : checkedBoxName(input.boxName);
  const previousName = rename ? checkedBoxName(input.previousBoxName) : "";
  check(
    rename ? carton && !input.card && !input.code && !checked.length : !name || (action === "accept" && !carton),
    "Выберите текущий короб или укажите название для нового.",
  );
  const { itemIds, removeQty } = input;
  if (correction) {
    const closedAt = input.previousClosedAt;
    const closedDate = typeof closedAt === "string" && closedAt.length <= 35 && Number.isFinite(Date.parse(closedAt));
    check(carton && !input.card && !input.code && !checked.length &&
      (closedDate || (removal && closedAt === null)) &&
      (action === "remove-box" ? itemIds === undefined : Array.isArray(itemIds) && itemIds.length > 0 &&
        (!addition || itemIds.length === 1) &&
        itemIds.every((id) => typeof id === "string" && /^[a-f0-9-]{36}(?::[1-9]\d{0,2})?$/i.test(id)) &&
        new Set(itemIds).size === itemIds.length), "Выберите короб и позиции заново.");
    check(labelled === addition, addition ? "Подтвердите проверку комплектов и наклейку штрихкодов." : "Выберите короб и позиции заново.");
  }
  check(removeQty === undefined || (action === "remove-items" && itemIds?.length === 1 &&
    Number.isSafeInteger(removeQty) && removeQty > 0), "Укажите целое количество для одного артикула.");
  const selected = correction && itemIds ? [...itemIds].sort() : [];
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
    ...(rename ? [{ name, previousName }] : name ? [{ name }] : []),
    ...(correction ? [{ closedAt: input.previousClosedAt, itemIds: selected,
      ...(removeQty === undefined ? {} : { removeQty }) }] : []),
  ]);
  const { exists, recorded, commit } = await prepareReceipt(store, requestId, actor, intent);
  if (recorded) return;
  if (correction) {
    check(exists, "Обновите данные короба.");
    await store.batch([cancellationsTable]);
    const now = new Date().toISOString();
    return commit(addition
      ? additionStatements(input, selected[0], qty, actor, intent, now)
      : removalStatements(input, selected, actor, intent, now));
  }
  if (rename) check(exists, "Обновите данные короба.");
  const card = input.card ? await verifiedCard(store, input.card) : null;
  const sku = card?.sku || input.code.trim();
  check(
    action === "close" || rename ? carton && !card : sku && (card || action === "review"),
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
  await initializeReceiptTables(store, exists, Boolean(name || rename));
  const batch: Statement[] = [];
  if (action === "accept" && !carton)
    batch.push(sql("INSERT INTO av2_return_boxes(employee,created_at) VALUES(?,?)", employee, now));
  // A stale box or revision yields NULL and invalidates the entire batch, including a new carton.
  const affectsBox = action === "accept" || action === "close";
  const target = affectsBox ? openBoxTarget : "NULL";
  if (rename) {
    // NOT NULL on employee makes a stale name or a closed carton fail the whole batch.
    batch.push(
      sql(
        `INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
        VALUES (?, (SELECT b.employee FROM av2_return_boxes b
          LEFT JOIN av2_return_box_names n ON n.number=b.number
          WHERE b.employee=? AND b.number=? AND b.closed_at IS NULL AND ${boxVersion}=? AND coalesce(n.name,'')=?),
          'rename', ?, '', NULL, '', ?, ?, ?)`,
        requestId, employee, carton, version, previousName, actor, intent, now, carton,
      ),
    );
  } else batch.push(
    sql(
      `WITH RECURSIVE ${receiptUnits}
      INSERT INTO av2_return_events(request_id,employee,action,actor,sku,card,missing,intent,created_at,carton)
      SELECT ${receiptUnitId},?,?,?,?,?,?,?,?,${target} FROM units`,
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
  if (name || rename) batch.push(setBoxName(name, requestId));
  if (action === "accept") batch.push(addToLifetimeQty(qty, requestId));
  if (action === "close") batch.push(sql("UPDATE av2_return_boxes SET closed_at=? WHERE number=?", now, carton));
  await commit(batch);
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
      const targets = url.searchParams.get("targets") === "1" && Boolean(assigned || role !== "collector");
      return json(await readState(store, employee, url.searchParams.get("day") ?? moscowDay(), targets));
    }
    if (req.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
    check(req.headers.get("content-type")?.startsWith("application/json"), "Проверьте формат запроса.");
    const body = await req.text();
    check(body.length <= 160_000, "Слишком длинная запись.");
    const command = JSON.parse(body);
    check(command && typeof command === "object", "Проверьте запись.");
    check(command.action === "accept-batch" || body.length <= 16_000, "Слишком длинная запись.");
    if (assigned && command.employee !== assigned) return json({ error: "Доступны только свои возвраты." }, 403);
    if (!assigned && role === "collector" &&
      ((command.action === "accept-batch" && command.previousClosedAt !== undefined) ||
       command.action === "undo" || command.action === "remove-box" || command.action === "remove-items" || command.action === "add-items"))
      return json({ error: "Для исправления короба откройте свою личную ссылку возвратов." }, 403);
    if (command.action === "undo") await undoReceipt(store, actor, command);
    else if (command.action === "accept-batch") await writeBatch(store, actor, command);
    else await write(store, actor, command);
    return json({ ok: true });
  } catch (error) {
    if (error instanceof ReturnError) return json({ error: error.message }, 409);
    if (error instanceof SyntaxError) return json({ error: "Проверьте данные." }, 400);
    return json({ error: "Не удалось сверить возвраты. Повторите запрос." }, 503);
  }
}
