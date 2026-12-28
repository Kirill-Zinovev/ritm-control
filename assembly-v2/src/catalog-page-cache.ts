import type { CatalogGroupedPage, CatalogGroupedListItem, CatalogFamilyDetail } from '../shared/catalog-family';
import { catalogRequest, type WithCatalogThumbnail } from './catalog-client';

type DisplayCatalogPage = Omit<CatalogGroupedPage, 'items'> & { items: WithCatalogThumbnail<CatalogGroupedListItem>[] };
export type CatalogRequestOptions<T = DisplayCatalogPage> = { signal?: AbortSignal; scope?: string; force?: boolean; cacheKey?: string; transform?(value: T): T };
type CacheEntry<T> = { value: T; expiresAt: number };
type Pending<T> = { controller: AbortController; promise: Promise<T>; consumers: number; grace?: ReturnType<typeof setTimeout> };
const abortError = () => new DOMException('Запрос отменён.', 'AbortError');

export function catalogSearchInput(value: string) {
  const normalized = value.trim().toUpperCase();
  const completeArticle = /^[A-Z]{2}\d{4}\.[A-Z]\d{4}(?:\(OZ\))?$/.test(normalized);
  return { query: completeArticle ? normalized : value, delayMs: completeArticle ? 0 : 180 };
}

// Small, session-local cache. Individual product details, revisions and writes
// never use this cache. Cancelling one consumer must not cancel another view's
// request. Retain a short navigation grace period after the last consumer leaves.
export function createCatalogPageCache<T>(load: (url: string, signal: AbortSignal) => Promise<T>, {
  ttlMs = 20_000, maxPages = 16, graceMs = 500, now = Date.now,
}: { ttlMs?: number; maxPages?: number; graceMs?: number; now?: () => number } = {}) {
  const pages = new Map<string, CacheEntry<T>>();
  const requests = new Map<string, Pending<T>>();
  let generation = 0;
  function keyOf(url: string, scope: string) {
    const parsed = new URL(url, 'http://catalog.local.invalid');
    if (parsed.origin !== 'http://catalog.local.invalid') throw Error('Некорректный адрес справочника.');
    parsed.searchParams.sort();
    return JSON.stringify([scope, parsed.pathname, parsed.search]);
  }
  function cached(key: string) {
    const entry = pages.get(key);
    if (!entry) return undefined;
    pages.delete(key);
    if (entry.expiresAt <= now()) return undefined;
    pages.set(key, entry);
    return entry.value;
  }
  function retain(key: string, value: T) {
    const at = now();
    for (const [k, entry] of pages) if (entry.expiresAt <= at) pages.delete(k);
    pages.delete(key);
    pages.set(key, { value, expiresAt: at + ttlMs });
    while (pages.size > maxPages) pages.delete(pages.keys().next().value!);
  }
  function cancel(key: string, request: Pending<T>) {
    if (request.grace !== undefined) clearTimeout(request.grace);
    if (requests.get(key) === request) requests.delete(key);
    request.controller.abort();
  }
  function subscribe(key: string, request: Pending<T>, signal?: AbortSignal): Promise<T> {
    if (request.grace !== undefined) clearTimeout(request.grace);
    request.grace = undefined;
    request.consumers++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      function finish() {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        request.controller.signal.removeEventListener('abort', onAbort);
        request.consumers--;
        if (!request.consumers && requests.get(key) === request) {
          request.grace = setTimeout(() => {
            if (!request.consumers && requests.get(key) === request) cancel(key, request);
          }, graceMs);
        }
        return true;
      }
      function onAbort() { if (finish()) reject(abortError()); }
      signal?.addEventListener('abort', onAbort, { once: true });
      request.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted || request.controller.signal.aborted) onAbort();
      void request.promise.then(value => { if (finish()) resolve(value); }, failure => { if (finish()) reject(failure); });
    });
  }
  function read(url: string, scope = '') { return cached(keyOf(url, scope)); }
  function cancelUnused(url: string, scope = '') {
    const key = keyOf(url, scope);
    const pending = requests.get(key);
    if (pending && !pending.consumers) cancel(key, pending);
  }
  function request(url: string, { signal, scope = '', force = false, cacheKey = url, transform }: CatalogRequestOptions<T> = {}): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    const key = keyOf(cacheKey, scope);
    const value = !force ? cached(key) : undefined;
    if (value !== undefined) return Promise.resolve(value);
    const pending = requests.get(key);
    if (pending) return subscribe(key, pending, signal);
    for (const [oldKey, oldRequest] of requests) {
      if (requests.size < maxPages) break;
      if (!oldRequest.consumers) cancel(oldKey, oldRequest);
    }
    const started = generation;
    const controller = new AbortController();
    const fresh: Pending<T> = {
      controller, consumers: 0,
      promise: Promise.resolve().then(() => load(url, controller.signal)).then(result => {
        if (controller.signal.aborted || started !== generation || requests.get(key) !== fresh) throw abortError();
        const complete = transform ? transform(result) : result;
        retain(key, complete);
        return complete;
      }).finally(() => {
        if (fresh.grace !== undefined) clearTimeout(fresh.grace);
        if (requests.get(key) === fresh) requests.delete(key);
      }),
    };
    requests.set(key, fresh);
    return subscribe(key, fresh, signal);
  }
  function invalidate() {
    generation++;
    pages.clear();
    for (const [key, request] of requests) cancel(key, request);
  }
  return { read, request, invalidate, cancelUnused };
}

const groupedPages = createCatalogPageCache<DisplayCatalogPage>((url, signal) => catalogRequest(url, undefined, signal));
const optionsPages = createCatalogPageCache<unknown>((url, signal) => catalogRequest(url, undefined, signal), { ttlMs: 20_000, maxPages: 4 });
const familyPages = createCatalogPageCache<CatalogFamilyDetail>((url, signal) => catalogRequest(url, undefined, signal), { ttlMs: 15_000, maxPages: 12, graceMs: 800 });
let lastRevision: string | undefined;

function familyUrl(importId: string, id: string, baseSku?: string, stored = false) {
  return '/api/catalog/family?' + new URLSearchParams({ import: importId, ...(baseSku ? { base: baseSku } : { id }), ...(stored && { stored: '1' }) });
}

export function invalidateFamilies() { familyPages.invalidate(); }

export function readCatalogFamily(importId: string, id: string, scope: string, baseSku?: string) {
  const value = familyPages.read(familyUrl(importId, id, baseSku), scope);
  return value?.members.some(member => member.id === id) ? value : undefined;
}

export function requestCatalogFamily(importId: string, id: string, options: CatalogRequestOptions<CatalogFamilyDetail> & { baseSku?: string; stored?: boolean }) {
  return familyPages.request(familyUrl(importId, id, options.baseSku, options.stored), {
    ...options,
    cacheKey: familyUrl(importId, id, options.baseSku, options.stored),
    transform: value => {
      if (value.importId !== importId || (options.baseSku && value.baseSku !== options.baseSku))
        throw new Error('Карточка изменилась. Обновите справочник.');
      return value;
    },
  }).then(value => {
    // Both marketplace members share one lookup; validate every subscriber.
    if (!value.members.some(member => member.id === id))
      throw new Error('Карточка изменилась. Обновите справочник.');
    return value;
  });
}

function groupedUrl(url: string) {
  const parsed = new URL(url, 'http://catalog.local.invalid');
  if (parsed.origin !== 'http://catalog.local.invalid' || parsed.pathname !== '/api/catalog' || parsed.searchParams.get('grouped') !== '1') throw Error('Ожидался сгруппированный список справочника.');
  return url;
}
export function readCatalogPage<T extends DisplayCatalogPage = DisplayCatalogPage>(url: string, scope?: string) {
  return groupedPages.read(groupedUrl(url), scope) as T | undefined;
}
export function cancelUnusedCatalogPage(url: string, scope?: string) {
  groupedPages.cancelUnused(groupedUrl(url), scope);
}
export function requestCatalogPage<T extends DisplayCatalogPage = DisplayCatalogPage>(url: string, options?: CatalogRequestOptions<T>) {
  if (options?.cacheKey) groupedUrl(options.cacheKey);
  return groupedPages.request(groupedUrl(url), options as CatalogRequestOptions<DisplayCatalogPage> | undefined) as Promise<T>;
}
export function requestCatalogOptions<T>(options?: Omit<CatalogRequestOptions<unknown>, 'cacheKey' | 'transform'>) {
  return optionsPages.request('/api/catalog/options', options) as Promise<T>;
}
export function invalidateCatalogPages() { groupedPages.invalidate(); optionsPages.invalidate(); familyPages.invalidate(); }
// Keep the last observed revision when a section unmounts.
export function observeCatalogRevision(revision: string) {
  const changed = lastRevision !== undefined && lastRevision !== revision;
  lastRevision = revision;
  if (changed) invalidateCatalogPages();
  return changed;
}
