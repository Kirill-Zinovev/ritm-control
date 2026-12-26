import { labelBatchLimit, labelCopyLimit } from "../../shared/labels";
import type { LabelProduct } from "../../shared/product-label-fields";
import { maxReturnQty } from "../../shared/returns";
import { generateProductLabel } from "../generate-product-label";

export interface ReturnLabelRow { product: LabelProduct; copies: number }

export function validateReturnLabelRows(rows: readonly ReturnLabelRow[], output: "PDF" | "печати") {
  if (!rows.length) throw Error(output === "PDF" ? "Выберите товары для скачивания этикеток." : "Выберите товары для печати этикеток.");
  const task = output === "PDF" ? "одного PDF" : "одной печати";
  if (rows.length > labelBatchLimit) throw Error(`Для ${task} выберите до ${labelBatchLimit} позиций.`);
  let total = 0;
  for (const { product, copies } of rows) {
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > maxReturnQty)
      throw Error(`Проверьте количество этикеток для ${product.sku}.`);
    total += copies;
  }
  if (total > labelCopyLimit) throw Error(`Для ${task} выберите до ${labelCopyLimit} этикеток.`);
}

export async function renderReturnLabel(product: LabelProduct): Promise<Blob> {
  try {
    return await generateProductLabel(product, true);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Не удалось подготовить этикетку.";
    throw Error(`Артикул ${product.sku}. ${reason}`);
  }
}

export async function printReturnLabels(rows: readonly ReturnLabelRow[]): Promise<void> {
  validateReturnLabelRows(rows, "печати");
  const popup = window.open("", "_blank");
  if (!popup) throw Error("Разрешите всплывающие окна для печати.");
  const urls: string[] = [];
  const release = () => urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  try {
    popup.opener = null;
    const doc = popup.document;
    doc.title = rows.length === 1 ? "ШК · " + rows[0].product.sku : "ШК · Возвраты РИТМ";
    const style = doc.createElement("style");
    style.textContent = "@page{size:58mm 40mm;margin:0}html,body{margin:0;padding:0}img{display:block;width:58mm;height:40mm;break-inside:avoid;page-break-inside:avoid}img+img{break-before:page;page-break-before:always}";
    doc.head.append(style);
    popup.addEventListener("pagehide", release, { once: true });
    for (const { product, copies } of rows) {
      if (popup.closed) throw Error("Окно печати закрыто. Повторите попытку.");
      const url = URL.createObjectURL(await renderReturnLabel(product));
      urls.push(url);
      const fragment = doc.createDocumentFragment();
      for (let copy = 0; copy < copies; copy++) {
        const image = doc.createElement("img");
        image.alt = product.sku;
        image.src = url;
        fragment.append(image);
      }
      doc.body.append(fragment);
    }
    await Promise.all([...doc.images].map(image => image.decode()));
    if (popup.closed) throw Error("Окно печати закрыто. Повторите попытку.");
    popup.focus();
    popup.print();
  } catch (error) {
    release();
    popup.close();
    throw error;
  }
}
