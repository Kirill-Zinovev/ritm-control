import ExcelJS from "exceljs";
import JSZip from "jszip";

const spreadsheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const xmlMarkup = /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?[^]*?\?>|<\/?([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gu;

function withoutSpreadsheetPrefix(xml: string, root: string) {
  let first: RegExpMatchArray | undefined;
  for (const match of xml.matchAll(xmlMarkup)) {
    if (match[1]) {
      first = match;
      break;
    }
  }
  if (!first || first[2] !== root) return null;
  const prefix = first[1];
  const declaration = [...first[0].matchAll(/\sxmlns:([\w.-]+)=(?:"([^"]+)"|'([^']+)')/gu)]
    .find(([, name, double, single]) => name === prefix && (double ?? single) === spreadsheetNamespace);
  if (!declaration) return null;

  // ExcelJS recognizes the SpreadsheetML elements by unprefixed tag name.
  // Keep relationship prefixes, attributes and cell text as exported.
  return xml.replace(xmlMarkup, (tag, namespace: string | undefined) =>
    namespace === prefix ? tag.replace(/^<(\/?)[^:]+:/u, "<$1") : tag);
}

async function normalizeOzonSpreadsheet(buffer: ArrayBuffer) {
  const archive = await JSZip.loadAsync(buffer);
  const workbook = archive.file("xl/workbook.xml");
  if (!workbook) return null;
  const normalized = withoutSpreadsheetPrefix(await workbook.async("string"), "workbook");
  if (!normalized) return null;
  archive.file(workbook.name, normalized);
  for (const entry of Object.values(archive.files)) {
    const root = entry.name === "xl/sharedStrings.xml" ? "sst"
      : entry.name === "xl/styles.xml" ? "styleSheet"
      : /^xl\/worksheets\/sheet\d+\.xml$/u.test(entry.name) ? "worksheet" : null;
    if (!root) continue;
    const xml = withoutSpreadsheetPrefix(await entry.async("string"), root);
    if (xml) archive.file(entry.name, xml);
  }
  return archive.generateAsync({ type: "arraybuffer" });
}

export async function openOzonWorkbook(buffer: ArrayBuffer) {
  if (buffer.byteLength > 10_000_000) throw Error("Размер файла Excel Ozon должен быть до 10 МБ.");
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(buffer);
    return book;
  } catch {
    const normalized = await normalizeOzonSpreadsheet(buffer).catch(() => null);
    if (normalized) {
      const compatible = new ExcelJS.Workbook();
      try {
        await compatible.xlsx.load(normalized);
        return compatible;
      } catch {
        // The archive could still contain other invalid workbook data.
      }
    }
    throw Error("Не удалось открыть Excel Ozon. Скачайте шаблон .xlsx заново или вставьте ШК вручную.");
  }
}
