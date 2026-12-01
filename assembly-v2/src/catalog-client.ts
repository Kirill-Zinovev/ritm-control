import { photoAllowed, type CatalogBundle } from "../shared/catalog";
import { isCatalogMedia } from "../shared/catalog-editor";
import { labelMime } from "../shared/labels";

export type WithCatalogThumbnail<T> = T & { thumbnailUrl?: string };

export async function catalogRequest<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok)
    throw new Error(value.error ?? "Не удалось загрузить справочник.");
  return value;
}
export async function uploadCatalog(
  bundle: CatalogBundle,
  files: File[],
  progress: (text: string) => void,
): Promise<void> {
  // Each retry carries the exact same import/chunk identity. Already accepted chunks are skipped.
  const started = await catalogRequest<{ received: string[] }>(
    "/api/catalog/import/start",
    { id: bundle.id, manifest: bundle.manifest },
  );
  const received = new Set(started.received);
  for (const source of bundle.manifest.sources) {
    const file = files.find(
      (f) => f.name === source.name && f.size === source.bytes,
    );
    if (!file) throw new Error(`Выберите исходный файл «${source.name}».`);
    progress(`Сохраняем исходный файл: ${source.name}`);
    const response = await fetch(
      `/api/catalog/source?import=${bundle.id}&role=${source.role}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      },
    );
    if (!response.ok)
      throw new Error(
        (await response.json()).error ?? "Исходный Excel не сохранён.",
      );
  }
  let done = 0;
  for (const chunk of bundle.chunks) {
    done++;
    progress(`Переносим справочник: пакет ${done} из ${bundle.chunks.length}`);
    if (received.has(`${chunk.meta.kind}:${chunk.meta.part}`)) continue;
    for (let attempt = 0; ; attempt++) {
      try {
        await catalogRequest("/api/catalog/import/chunk", {
          id: bundle.id,
          kind: chunk.meta.kind,
          part: chunk.meta.part,
          data: chunk.data,
        });
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }
  progress("Проверяем полноту и включаем новую версию справочника…");
  await catalogRequest("/api/catalog/import/activate", { id: bundle.id });
}
export const catalogPhotoUrl = (
  importId: string,
  id: string,
  index = 0,
): string =>
  `/api/catalog/photo?import=${encodeURIComponent(importId)}&id=${encodeURIComponent(id)}&index=${index}`;
export const sourcePhotoUrl = (source: string): string =>
  `/api/catalog/photo?source=${encodeURIComponent(source)}`;

export async function fetchOfficeCatalogPhoto(source: string, fetcher: typeof fetch = fetch): Promise<Blob | null> {
  if (!photoAllowed(source)) return null;

  const checkError = "Не удалось проверить сохранение фото. Повторите попытку.";
  const access = await fetcher("/api/access", { cache: "no-store", signal: AbortSignal.timeout(7000) })
    .catch(() => { throw new Error(checkError); });
  if (!access.ok) throw new Error(checkError);
  const capabilities: { officePhotoLinks?: boolean } = await access.json().catch(() => { throw new Error(checkError); });
  if (capabilities?.officePhotoLinks !== true) return null;

  const unavailable = "Не удалось загрузить фото по ссылке WB. Проверьте ссылку или загрузите фото файлом.";
  const photo = await fetcher(sourcePhotoUrl(source), {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000),
  }).catch(() => { throw new Error(unavailable); });
  const maximumBytes = 8 * 1024 * 1024;
  if (!photo.ok || Number(photo.headers.get("content-length")) > maximumBytes) throw new Error(unavailable);
  const file = await photo.blob().catch(() => { throw new Error(unavailable); });
  if (file.size <= 12 || file.size > maximumBytes) throw new Error(unavailable);
  const mime = labelMime(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (!mime || mime !== file.type) throw new Error("Загрузите фото в формате PNG, JPG или WebP.");
  return file;
}

export function productPhotoCandidates({ importId, id, sourceUrl, thumbnailUrl, exactSource }: {
  importId: string;
  id: string | null;
  sourceUrl?: string | null;
  thumbnailUrl?: string;
  exactSource?: boolean;
}): string[] {
  const verified = sourceUrl && (photoAllowed(sourceUrl) || isCatalogMedia(sourceUrl)) ? sourceUrl : null;
  if (exactSource) {
    if (!verified) return [];
    return isCatalogMedia(verified) ? [verified] : [sourcePhotoUrl(verified), verified];
  }
  if (thumbnailUrl !== undefined) {
    return typeof thumbnailUrl === "string" && isCatalogMedia(thumbnailUrl) ? [thumbnailUrl] : [];
  }
  return [
    verified,
    id && importId ? catalogPhotoUrl(importId, id) : null,
    verified && !isCatalogMedia(verified) ? sourcePhotoUrl(verified) : null,
    id && importId ? catalogPhotoUrl(importId, id, 1) : null,
  ].filter((candidate): candidate is string => !!candidate);
}
