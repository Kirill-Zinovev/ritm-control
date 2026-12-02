import { createHash } from "node:crypto";
import { supplyCatalogShop } from "../../agent/productionCatalogSheet.js";
import { CloudError, json, readJson } from "./access.js";
import { readAssemblyProductionCatalog } from "./assemblyProductionCatalog.js";
import { parsePrintingCatalogSize } from "./localPrintingArea.js";
import { readLocalStockLists } from "./localStocks.js";
import { validSupplyId } from "./printing-workspace/workspace-write.mjs";

export const printingAreaRepairPath = "/api/printing-area-repair";

const bridge = "https://printing.internal";
const unavailableMessage = "Не удалось подтвердить данные местной Печати.";
const changedMessage = "Задание или карточка изменились. Проверьте площадь ещё раз.";
const invalidInput = () => new CloudError("printing_area_repair_invalid", "Укажите точную строку задания для проверки площади.", 400);
const positive = value => Number.isFinite(value) && value > 0;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const validStore = value => value === "1" || value === "2";
const safeText = (value, limit) => typeof value === "string" && value.length <= limit &&
  value.trim() === value && !/[\x00-\x1f\x7f]/u.test(value);
const articleKey = value => typeof value === "string" ? value.trim().normalize("NFC").toLocaleUpperCase("ru-RU") : "";
const confirmedText = value => articleKey(value).replace(/\s+/gu, " ");
const sameNumber = (a, b) => Math.abs(a - b) < 1e-9;
const agrees = (known, proposed) => known == null || sameNumber(known, proposed);

function requestTarget(supplyId, rowId) {
  if (!validSupplyId(supplyId) || !safeText(rowId, 240) || !rowId) throw invalidInput();
  return { supplyId, rowId };
}

function validateTarget(target, requested) {
  if (!target || target.supplyId !== requested.supplyId || target.rowId !== requested.rowId ||
      target.department !== "roll" || !["supply", "stock"].includes(target.kind) ||
      !["OZON", "WB"].includes(target.market) || (target.store !== "" && !validStore(target.store)) ||
      !Number.isSafeInteger(target.revision) || target.revision < 0 || !positiveInteger(target.plan) ||
      !safeText(target.article, 120) || !target.article || target.article.startsWith("#") ||
      !safeText(target.rawUid, 240) || !safeText(target.supplyName, 500) || !safeText(target.machine, 100) ||
      !safeText(target.extension, 100) || !safeText(target.size, 160) ||
      [target.widthM, target.heightM, target.areaPerPiece].some(value => value !== null && (!Number.isFinite(value) || value < 0)) ||
      (target.sheetsInProduct !== null && !positiveInteger(target.sheetsInProduct))) return null;
  return target;
}

async function callPrinting(service, path, input) {
  try {
    const response = await service.fetch(new Request(bridge + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }));
    if (!response.ok && response.status !== 409 && response.status !== 503) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function storeForJob(job, bindings, store) {
  if (job.kind !== "stock") {
    const named = supplyCatalogShop(job.supplyName);
    return job.store && named && job.store !== named ? null : job.store || named;
  }
  if (job.store) return job.store;
  const { lists } = await readLocalStockLists(store, job.department, bindings.RITM_LOCAL_STOCK_SEED);
  const list = lists.find(entry => entry.id === job.supplyId && entry.market === job.market);
  const matches = list?.orders.filter(order => order.rawUid === (job.rawUid || job.rowId)) ?? [];
  if (matches.length !== 1 || matches[0].shopCatalogStatus === "ambiguous" ||
      articleKey(matches[0].article) !== articleKey(job.article) || matches[0].quantity !== job.plan) return null;
  return matches[0].shop;
}

function verifiedDimensions(job, card) {
  const dimensions = parsePrintingCatalogSize(card.size);
  const rawSheets = card.sheetsPerUnit;
  const sheetsInProduct = typeof rawSheets === "string" && /^\d+$/.test(rawSheets.trim()) ? Number(rawSheets) : rawSheets;
  if (!dimensions || !positiveInteger(sheetsInProduct)) return null;
  const { widthM, heightM } = dimensions;
  const storedSize = job.size ? parsePrintingCatalogSize(job.size) : null;
  if ((job.size && (!storedSize || !sameNumber(storedSize.widthM, widthM) || !sameNumber(storedSize.heightM, heightM))) ||
      !agrees(job.widthM, widthM) || !agrees(job.heightM, heightM) || !agrees(job.sheetsInProduct, sheetsInProduct) ||
      (job.machine && confirmedText(job.machine) !== confirmedText(card.machine)) ||
      (job.extension && confirmedText(job.extension) !== confirmedText(card.printExtension))) return null;
  const areaPerPiece = widthM * heightM * sheetsInProduct;
  const plannedArea = areaPerPiece * job.plan;
  return positive(areaPerPiece) && positive(plannedArea) ? { ...dimensions, sheetsInProduct, areaPerPiece, plannedArea } : null;
}

async function findCards(bindings, job, shop, fetcher) {
  const exact = async article => {
    const entries = await readAssemblyProductionCatalog(bindings, job.market, [article], fetcher, { includeProductDetails: true });
    return entries.filter(card => card?.store === shop && articleKey(card.article) === articleKey(article));
  };
  const cards = await exact(job.article);
  if (cards.length || job.market !== "OZON") return cards;
  // Assembly stores the Ozon suffix as an exact alias. Only try it when
  // there is no exact match, and keep the same confirmed store.
  const key = articleKey(job.article);
  const alternate = key.endsWith("(OZ)") ? key.slice(0, -4).trimEnd() : key + "(OZ)";
  return alternate && alternate.length <= 120 ? exact(alternate) : [];
}

async function previewRepair(requested, bindings, store, fetcher) {
  const probe = await callPrinting(bindings.RITM_LOCAL_PRINTING_STATE, "/area-repair-probe", { target: requested });
  const job = probe?.status === "ready" ? validateTarget(probe.target, requested) : null;
  if (!job) return { status: "unavailable", message: unavailableMessage };
  if (positive(job.areaPerPiece)) return { status: "unchanged", target: job, message: "Площадь этого задания уже указана." };
  const shop = await storeForJob(job, bindings, store);
  if (!validStore(shop)) return { status: "conflict", target: job, message: "Магазин задания не подтверждён. Сверьте его перед исправлением площади." };
  let cards;
  try {
    cards = await findCards(bindings, job, shop, fetcher);
  } catch {
    return { status: "unavailable", target: job, message: "Не удалось прочитать локальный справочник «RITM Сборка»." };
  }
  if (cards.length !== 1) return { status: "conflict", target: { ...job, store: shop }, message: "Не удалось подтвердить одну карточку этого артикула и магазина." };
  const [card] = cards;
  const catalog = verifiedDimensions(job, card);
  if (!catalog) return { status: "conflict", target: { ...job, store: shop }, message: "Сверьте размер, количество листов, станок и расширение в справочнике. Площадь пока не подтверждена." };
  const confirmation = createHash("sha256").update(JSON.stringify([
    job.supplyId, job.rowId, job.rawUid, job.revision, job.supplyName, job.department, job.kind, job.market, job.store, job.article, job.machine, job.extension,
    job.plan, job.size, job.widthM, job.heightM, job.sheetsInProduct, job.areaPerPiece, shop, card.article,
    confirmedText(card.machine), confirmedText(card.printExtension), catalog,
  ])).digest("hex");
  return { status: "ready", job, target: { ...job, store: shop }, catalog, confirmation };
}

export async function printingAreaRepair(request, url, bindings, store, { fetcher = fetch } = {}) {
  if (request.method === "GET") {
    const query = url.searchParams;
    if (query.size !== 2 || query.getAll("supply").length !== 1 || query.getAll("row").length !== 1) throw invalidInput();
    const { job: _, ...result } = await previewRepair(requestTarget(query.get("supply"), query.get("row")), bindings, store, fetcher);
    return json(result);
  }
  const input = await readJson(request, 2048);
  if (!input || Object.keys(input).length !== 4 || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
      typeof input.confirmation !== "string" || !/^[a-f0-9]{64}$/.test(input.confirmation)) throw invalidInput();
  const requestId = requestTarget(input.supplyId, input.rowId);
  const preview = await previewRepair(requestId, bindings, store, fetcher);
  if (preview.status === "unavailable") return json(preview, 503);
  if (preview.status !== "ready" || preview.job.revision !== input.revision || preview.confirmation !== input.confirmation)
    return json({ status: "conflict", message: changedMessage }, 409);

  const { widthM, heightM, sheetsInProduct } = preview.catalog;
  const applied = await callPrinting(bindings.RITM_LOCAL_PRINTING_STATE, "/area-repair-apply", {
    target: preview.job,
    dimensions: { widthM, heightM, sheetsInProduct },
  });
  if (applied?.status === "applied" || applied?.status === "unchanged") return json(applied);
  if (applied?.status === "stale" || applied?.status === "conflict") return json({ status: "conflict", message: changedMessage }, 409);
  return json({ status: "unavailable", message: unavailableMessage }, 503);
}
