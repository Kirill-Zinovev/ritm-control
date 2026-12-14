import { PDFDocument } from "pdf-lib";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { ozonBoxLimit, type OzonGroup } from "../../shared/ozon-shipment";
import { isWbCartonCode, wbCodeKey } from "../../shared/wb-shipment";
import { orderedWbPairs } from "../wb-pair-order";
import { downloadWbPdf } from "./wb-labels";

GlobalWorkerOptions.workerSrc = workerUrl;

function textLines({ items }: TextContent) {
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    if (!("str" in item)) continue;
    line += item.str;
    if (item.hasEOL) {
      lines.push(line.trim());
      line = "";
    }
  }
  if (line) lines.push(line.trim());
  return lines;
}

export async function orderWbOriginalPdf(source: ArrayBuffer, group: OzonGroup) {
  const { boxes, labels } = group;
  if (group.compositionChanged || group.dispatch.state === "canceled")
    throw Error("Сначала проверьте состав коробов и подготовку.");
  if (!boxes.length || labels?.codes.length !== boxes.length || !labels.codes.every(isWbCartonCode))
    throw Error("Сначала сохраните пары коробов и ШК WB.");
  const pairs = orderedWbPairs(group).map(({ box, code }) => ({ box, code: wbCodeKey(code ?? "") }));
  const boxesByCode = new Map(pairs.map(({ box, code }) => [code, box]));
  if (boxesByCode.size !== boxes.length) throw Error("В сохранённых парах есть повторяющиеся ШК.");
  if (source.byteLength > 25_000_000) throw Error("Выберите PDF размером до 25 МБ.");

  const input = await PDFDocument.load(source, { updateMetadata: false }).catch(() => {
    throw Error("Не удалось открыть PDF. Выберите готовый файл с этикетками из WB.");
  });
  const pageCount = input.getPageCount();
  if (pageCount > ozonBoxLimit) throw Error(`Выберите PDF с количеством страниц до ${ozonBoxLimit}.`);

  const pageByCode = new Map<string, number>();
  // PDF.js transfers the buffer to its worker. Keep the original pages for copying.
  const loading = getDocument({ data: new Uint8Array(source.slice(0)), useWasm: false, stopAtErrors: true });
  let supplyNumber: string | undefined;
  try {
    const pdf = await loading.promise;
    if (pdf.numPages !== pageCount) throw Error("Проверьте PDF и скачайте этикетки из WB повторно.");
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const lines = textLines(await page.getTextContent());
      page.cleanup();
      const codes = lines.map((line) => wbCodeKey(line.replace(/\s/gu, ""))).filter((code) => boxesByCode.has(code));
      if (!codes.length) continue;
      const supplies = lines.flatMap((line) => line.match(/^№\s*поставки\s*:\s*(\d+)$/iu)?.[1] ?? []);
      if (supplies.length > 1 || codes.length > 1)
        throw Error(`На странице ${pageNumber} несколько этикеток. В WB сохраните по одной этикетке на страницу.`);
      const [code] = codes;
      if (!supplies.length) continue;
      if (supplyNumber && supplyNumber !== supplies[0])
        throw Error("Этикетки относятся к разным поставкам WB. Выберите файл одной поставки.");
      supplyNumber = supplies[0];
      const box = boxesByCode.get(code)!;
      if (pageByCode.has(code)) throw Error(`В PDF есть повторная этикетка для ${box.label} (${code}).`);
      const quantity = lines.find((line) => /^\d[\d\s]*\s*шт\.?$/iu.test(line));
      if (quantity && Number(quantity.replace(/\D/gu, "")) !== box.qty)
        throw Error(`Количество на этикетке ${box.label} отличается от состава короба.`);
      pageByCode.set(code, pageNumber);
    }
  } finally {
    await loading.destroy();
  }

  const missing = pairs.filter(({ code }) => !pageByCode.has(code));
  if (missing.length) {
    const names = missing.slice(0, 5).map(({ box }) => box.label).join(", ");
    const more = missing.length > 5 ? ` и ещё ${missing.length - 5}` : "";
    throw Error(`В PDF не найдены этикетки для коробов ${names}${more}. Проверьте поставку и файл из WB.`);
  }

  const output = await PDFDocument.create();
  output.setTitle(`Этикетки WB в порядке пар · ${group.dispatch.label}`);
  const pages = await output.copyPages(input, pairs.map(({ code }) => pageByCode.get(code)! - 1));
  for (const page of pages) output.addPage(page);
  return { bytes: await output.save(), count: pages.length, skipped: pageCount - pages.length, pageByCode };
}

export function downloadWbOriginalPdf(bytes: Uint8Array, dispatchLabel: string) {
  downloadWbPdf(bytes, `WB — Этикетки по порядку пар — ${dispatchLabel}.pdf`);
}
