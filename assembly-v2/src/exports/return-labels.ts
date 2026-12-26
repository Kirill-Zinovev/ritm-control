import { PDFDocument } from "pdf-lib";
import { renderReturnLabel, validateReturnLabelRows, type ReturnLabelRow } from "../returns/return-label-output";
export type { ReturnLabelRow } from "../returns/return-label-output";

const width = 58 * 72 / 25.4;
const height = 40 * 72 / 25.4;

export async function buildReturnLabelsPdf(rows: readonly ReturnLabelRow[]): Promise<Uint8Array> {
  validateReturnLabelRows(rows, "PDF");

  const pdf = await PDFDocument.create();
  pdf.setTitle("Этикетки возвратов — РИТМ");
  for (const { product, copies } of rows) {
    const png = await renderReturnLabel(product);
    const label = await pdf.embedPng(await png.arrayBuffer());
    for (let copy = 0; copy < copies; copy++) {
      pdf.addPage([width, height]).drawImage(label, { x: 0, y: 0, width, height });
    }
  }
  return pdf.save();
}
