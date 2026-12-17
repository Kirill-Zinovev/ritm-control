import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { catalogKey, photoAllowed } from "../shared/catalog";
import { emptyCatalogProduct, type ManagedProduct } from "../shared/catalog-editor";
import { catalogEditAudit, saveCard } from "../server/catalog-editor";

const actor = "wb-catalog-export";
const key = (store: string, sku: string) => JSON.stringify(["WB", store, catalogKey(sku)]);
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
type WbCard = {
  sku: string;
  store: "1" | "2";
  wbId: string;
  name: string;
  barcodes: string[];
  photoUrl: string | null;
};

function matchesPhoto(value: string, id: string) {
  if (!photoAllowed(value)) return false;
  const url = new URL(value);
  return url.pathname.match(/^\/vol\d+\/part\d+\/(\d+)\/images\/(?:\w+\/)?\d+\.(?:webp|jpg|jpeg|png)$/i)?.[1] === id &&
    !url.hash && (!url.search || /^\?\d+$/.test(url.search));
}

export function parseWbExport(bytes: Uint8Array): { exportDate: string; cards: WbCard[] } {
  if (bytes.length > 12_000_000) throw Error("Размер выгрузки превышает лимит.");
  const source = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (source?.format !== 1 || typeof source.exportDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(source.exportDate) ||
      !Array.isArray(source.cards) || !source.cards.length || source.cards.length > 60_000)
    throw Error("Неверный формат выгрузки WB.");
  const skus = new Set<string>();
  const wbIds = new Set<string>();
  const barcodes = new Set<string>();
  for (const card of source.cards as WbCard[]) {
    if (!card || !["1", "2"].includes(card.store) ||
        typeof card.sku !== "string" || card.sku !== catalogKey(card.sku) ||
        !/^[\p{L}\d._()/-]{1,150}$/u.test(card.sku) ||
        typeof card.wbId !== "string" || !/^[1-9]\d{2,19}$/.test(card.wbId) ||
        typeof card.name !== "string" || card.name.length > 4000 ||
        !Array.isArray(card.barcodes) || !card.barcodes.length || card.barcodes.length > 100 ||
        card.barcodes.some(b => typeof b !== "string" || !/^\d{6,30}$/.test(b)) ||
        (card.photoUrl !== null && (typeof card.photoUrl !== "string" || !matchesPhoto(card.photoUrl, card.wbId))))
      throw Error("Проверьте поля карточек WB.");
    const id = key(card.store, card.sku);
    if (skus.has(id) || wbIds.has(card.wbId) || new Set(card.barcodes).size !== card.barcodes.length ||
        card.barcodes.some(barcode => barcodes.has(barcode)))
      throw Error("В выгрузке пересекаются артикулы или баркоды.");
    skus.add(id);
    wbIds.add(card.wbId);
    for (const barcode of card.barcodes) barcodes.add(barcode);
  }
  return source;
}

export function planWbCatalog(db: DatabaseSync, source: WbCard[], now: string) {
  const active = db.prepare("SELECT active_catalog_id FROM av2_meta WHERE id=1").get()?.active_catalog_id;
  if (typeof active !== "string" || !active) throw Error("Рабочий справочник Сборки не активирован.");
  const rows = db.prepare("SELECT data FROM av2_resolved_catalog_entries WHERE import_id=? AND market='WB'").all(active);
  const known = new Map<string, ManagedProduct>();
  const aliases = new Set<string>();
  const allSkus = new Set<string>();
  const allBarcodes = new Set<string>();
  for (const row of rows) {
    const card = JSON.parse(String(row.data)) as ManagedProduct;
    known.set(key(card.store, card.sku), card);
    for (const article of [card.sku, ...(card.aliases ?? [])]) {
      aliases.add(key(card.store, article));
      allSkus.add(catalogKey(article));
    }
    for (const barcode of [card.barcode, ...(card.wbExport?.barcodes ?? [])]) {
      if (barcode) allBarcodes.add(barcode.trim());
    }
  }
  const products: ManagedProduct[] = [];
  const counter = () => ({ received: 0, existing: 0, existingMissingBarcodes: 0, conflict: 0,
    new: 0, withPhoto: 0, missingTitle: 0 });
  const stores = { "1": counter(), "2": counter() };
  const conflicts: { store: string; sku: string; reason: string }[] = [];
  for (const card of source) {
    const info = stores[card.store];
    info.received++;
    const id = key(card.store, card.sku);
    const current = known.get(id);
    if (current && !current.retiredIdentity) {
      info.existing++;
      if (card.barcodes.some(b => b !== current.barcode && !current.wbExport?.barcodes.includes(b))) info.existingMissingBarcodes++;
      continue;
    }
    const reason = current?.retiredIdentity || aliases.has(id) || allSkus.has(card.sku)
      ? "Существующий связанный артикул или другой магазин"
      : card.barcodes.some(b => allBarcodes.has(b)) ? "Баркод уже в другой карточке WB" : "";
    if (reason) {
      info.conflict++;
      conflicts.push({ store: card.store, sku: card.sku, reason });
      continue;
    }
    info.new++;
    if (card.photoUrl) info.withPhoto++;
    if (!card.name) info.missingTitle++;
    products.push({
      ...emptyCatalogProduct(),
      id, market: "WB", store: card.store, sku: card.sku, aliases: [card.sku],
      name: card.name, barcode: card.barcodes[0], photoUrl: card.photoUrl,
      wbExport: { id: card.wbId, barcodes: [...card.barcodes] },
      issues: ["Нужно заполнить производственные данные", ...(!card.name ? ["Не заполнено название"] : [])],
      editRevision: 1, updatedAt: now,
    });
  }
  return { products, stores, conflicts, wbInCatalog: rows.length, active };
}

export function addWbCatalogCards(db: DatabaseSync, source: WbCard[], exportDate: string, now: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const plan = planWbCatalog(db, source, now);
    const existing = db.prepare("SELECT 1 FROM av2_catalog_products WHERE entry_id=?");
    for (const product of plan.products) {
      if (existing.get(product.id)) throw Error("Карточка уже существует. Повторите сверку.");
      for (const statement of [
        saveCard(product, actor, now),
        catalogEditAudit(null, product, actor, now, "Выгрузка с WB " + exportDate),
      ]) db.prepare(statement.sql).run(...statement.args);
    }
    const found = db.prepare("SELECT count(*) n FROM av2_resolved_catalog_entries WHERE import_id=? AND market='WB'").get(plan.active);
    if (Number(found?.n) !== plan.wbInCatalog + plan.products.length) throw Error("Число карточек после загрузки не совпало.");
    if (plan.products.length) db.exec("UPDATE av2_meta SET revision=revision+1 WHERE id=1");
    db.exec("COMMIT");
    return plan;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function currentDb() {
  if (process.platform !== "win32" || hostname().split(".")[0].toUpperCase() !== "ZZZ")
    throw Error("Запустите на сервере ZZZ.");
  const local = process.env.LOCALAPPDATA || "";
  if (!isAbsolute(local)) throw Error("Не найден рабочий профиль.");
  const stage = await realpath(join(local, "RITM-ZZZ", "staff-stage-20261130", "current"));
  const { d1Options } = await import(pathToFileURL("D:\\RITM\\pilot-20261124\\kit\\local-schema.mjs").href);
  const folder = await realpath(d1Options("assembly", stage).d1Persist);
  const inside = relative(stage, folder);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw Error("База за пределами рабочего профиля.");
  const files = (await readdir(folder, { withFileTypes: true, recursive: true }))
    .filter(file => file.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(file.name));
  if (files.length !== 1) throw Error("Не удалось однозначно определить базу Сборки.");
  return { path: join(files[0].parentPath, files[0].name), backupFolder: join(dirname(stage), "catalog-wb-backups") };
}

async function main() {
  const [mode, filename, digest] = process.argv.slice(2);
  if (!["check", "apply"].includes(mode) || !filename || !/^[a-f0-9]{64}$/.test(digest))
    throw Error("Укажите режим, файл и контрольную сумму.");
  const source = await readFile(filename);
  if (hash(source) !== digest) throw Error("Контрольная сумма выгрузки не совпала.");
  const { exportDate, cards } = parseWbExport(source);
  const target = await currentDb();
  const now = new Date().toISOString();
  const id = randomUUID();
  const db = new DatabaseSync(target.path, { readOnly: mode === "check", timeout: 5000 });
  try {
    const preliminary = planWbCatalog(db, cards, now);
    let result = preliminary;
    let backupName: string | undefined;
    if (mode === "apply" && preliminary.products.length) {
      await mkdir(target.backupFolder, { recursive: true });
      backupName = "assembly-before-wb-" + id + ".sqlite";
      const targetBackup = join(target.backupFolder, backupName);
      await backup(db, targetBackup);
      const saved = new DatabaseSync(targetBackup, { readOnly: true });
      try {
        if (saved.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("Резервная копия не прошла проверку.");
      } finally { saved.close(); }
      result = addWbCatalogCards(db, cards, exportDate, now);
    }
    const report = "wb-catalog-ZZZ-" + id + ".json";
    const { products, ...summary } = result;
    await writeFile(join(import.meta.dirname, report), JSON.stringify({
      exportDate, hash: digest, now, mode, backupName, ...summary,
    }, null, 2) + "\n", { flag: "wx" });
    for (const [shop, info] of Object.entries(summary.stores)) {
      console.log("Store " + shop + ": existing " + info.existing + "; " +
        (mode === "apply" ? "added " : "to add ") + info.new +
        "; photos " + info.withPhoto + "; conflicts " + info.conflict);
    }
    console.log("Report saved: " + report);
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url)
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "Ошибка загрузки справочника WB.");
    process.exitCode = 1;
  });
