import { PDFDocument } from "pdf-lib";
import { labelBatchLimit, labelCopyLimit } from "../../shared/labels";
import type { LabelProduct } from "../../shared/product-label-fields";
import { maxReturnQty } from "../../shared/returns";
import { generateProductLabel } from "../generate-product-label";

export interface ReturnLabelRow { product: LabelProduct; copies: number }

const width = 58 * 72 / 25.4;
const height = 40 * 72 / 25.4;

export async function buildReturnLabelsPdf(rows: readonly ReturnLabelRow[]): Promise<Uint8Array> {
  if (!rows.length) throw Error("Выберите товары для скачивания этикеток.");
  if (rows.length > labelBatchLimit) throw Error(`Для одного PDF выберите до ${labelBatchLimit} позиций.`);
  let total = 0;
  for (const { product, copies } of rows) {
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > maxReturnQty)
      throw Error(`Проверьте количество этикеток для ${product.sku}.`);
    total += copies;
  }
  if (total > labelCopyLimit) throw Error(`Для одного PDF выберите до ${labelCopyLimit} этикеток.`);

  const pdf = await PDFDocument.create();
  pdf.setTitle("Этикетки возвратов — РИТМ");
  for (const { product, copies } of rows) {
    const png = await generateProductLabel(product, true).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : "Не удалось подготовить этикетку.";
      throw Error(`Артикул ${product.sku}. ${reason}`);
    });
    const label = await pdf.embedPng(await png.arrayBuffer());
    for (let copy = 0; copy < copies; copy++) {
      pdf.addPage([width, height]).drawImage(label, { x: 0, y: 0, width, height });
    }
  }
  return pdf.save();
}
