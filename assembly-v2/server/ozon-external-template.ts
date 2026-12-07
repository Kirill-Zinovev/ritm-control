import { digest } from "../shared/catalog";
import { ozonExternalTemplateLimit, ozonExternalTemplateType, ozonTemplateCartonScope } from "../shared/ozon-external-template";
import type { WbExternalShipment } from "../shared/wb-external-shipment";
import { json } from "./api";
import { boundedBody, type FileStore } from "./catalog-api";

const headers = {
  "cache-control": "private, no-store",
  "content-type": ozonExternalTemplateType,
  "x-content-type-options": "nosniff",
};

function isWorkbook(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65_557); end--) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break;
  }
  if (end < Math.max(0, bytes.length - 65_557) || u16(end + 4) || u16(end + 6)) return false;
  const count = u16(end + 10);
  const start = u32(end + 16);
  if (!count || count > 1000 || count !== u16(end + 8) || start + u32(end + 12) !== end) return false;

  const names = new Set<string>();
  const decoder = new TextDecoder();
  let expanded = 0;
  let offset = start;
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50 || (u16(offset + 8) & 1)) return false;
    const nameSize = u16(offset + 28);
    const nameStart = offset + 46;
    const next = nameStart + nameSize + u16(offset + 30) + u16(offset + 32);
    const local = u32(offset + 42);
    expanded += u32(offset + 24);
    if (next > end || local + 30 > start || u32(local) !== 0x04034b50 || expanded > 128_000_000) return false;
    const dataStart = local + 30 + u16(local + 26) + u16(local + 28);
    if (dataStart + u32(offset + 20) > start) return false;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameSize)).toLowerCase();
    if (names.has(name) || /(?:^|\/)\.\.(?:\/|$)|\\|^\/|^xl\/(?:externallinks\/|activex\/|embeddings\/|vbaproject\.bin$)/u.test(name))
      return false;
    names.add(name);
    offset = next;
  }
  return offset === end && names.has("[content_types].xml") && names.has("xl/workbook.xml");
}

export async function ozonExternalTemplate(
  request: Request,
  shipment: WbExternalShipment,
  files?: FileStore,
): Promise<Response> {
  if (!files) return json({ error: "Хранилище шаблонов Ozon недоступно." }, 503);
  if (!shipment.cartons.length) return json({ error: "Сначала сохраните список грузомест." }, 404);
  const identity = await digest(JSON.stringify([shipment.store, shipment.destination, ozonTemplateCartonScope(shipment.cartons)]));
  const key = `ozon-external-templates/${shipment.id}/${identity}.xlsx`;
  if (request.method === "GET" || request.method === "HEAD") {
    const file = await files.get(key);
    if (!file) return json({ error: "Исходный шаблон Ozon для этих грузомест не сохранён." }, 404);
    if (request.method === "HEAD") {
      if (file.body instanceof ReadableStream) await file.body.cancel();
      return new Response(null, { headers });
    }
    return new Response(file.body, { headers });
  }
  if (request.method !== "PUT") return json({ error: "Метод запроса не поддерживается." }, 405);
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site")
    return json({ error: "Недопустимый источник запроса." }, 403);
  if (url.searchParams.get("revision") !== String(shipment.revision))
    return json({ error: "Подготовка уже изменилась. Откройте её заново." }, 409);
  if (request.headers.get("content-type") !== ozonExternalTemplateType)
    return json({ error: "Выберите исходный файл Ozon формата XLSX." }, 415);

  let bytes: Uint8Array;
  try {
    bytes = await boundedBody(request, ozonExternalTemplateLimit);
  } catch {
    return json({ error: "Не удалось принять файл XLSX. Проверьте, что его размер до 10 МБ." }, 413);
  }
  if (!isWorkbook(bytes)) return json({ error: "Файл не похож на исходный XLSX Ozon или содержит неподдерживаемые вложения." }, 400);
  await files.put(key, bytes, ozonExternalTemplateType);
  return new Response(null, { status: 204 });
}
