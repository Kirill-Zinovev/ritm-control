import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogSearchInput, createCatalogPageCache, requestCatalogFamily, invalidateFamilies } from '../src/catalog-page-cache';

const first = '/api/catalog?grouped=1&q=first';
const second = '/api/catalog?grouped=1&q=second';
const third = '/api/catalog?grouped=1&q=third';

test('complete article searches are immediate and case-normalized while free text is debounced', () => {
  assert.deepEqual(catalogSearchInput(' fd0007.a0235 '), { query: 'FD0007.A0235', delayMs: 0 });
  assert.deepEqual(catalogSearchInput('fd0007.a0235(oz)'), { query: 'FD0007.A0235(OZ)', delayMs: 0 });
  assert.deepEqual(catalogSearchInput('fd0007.a023'), { query: 'fd0007.a023', delayMs: 180 });
  assert.deepEqual(catalogSearchInput('Любовь'), { query: 'Любовь', delayMs: 180 });
});

test('catalog page cache canonicalizes URLs, isolates scopes, expires and bounds pages', async () => {
  let timestamp = 100;
  let reads = 0;
  const cache = createCatalogPageCache(async url => ({ url, read: ++reads }), { ttlMs: 20, maxPages: 2, now: () => timestamp });
  const value = await cache.request(first, { scope: 'owner' });
  assert.equal(cache.read('/api/catalog?q=first&grouped=1', 'owner'), value);
  assert.equal(cache.read(first, 'manager'), undefined);
  assert.equal(await cache.request(first, { scope: 'owner' }), value);
  assert.equal(reads, 1);
  await cache.request(second, { scope: 'owner' });
  // Reading first again makes it more recent than second for eviction.
  assert.equal(cache.read(first, 'owner'), value);
  await cache.request(third, { scope: 'owner' });
  assert.equal(cache.read(second, 'owner'), undefined);
  assert.ok(cache.read(first, 'owner'));
  timestamp += 21;
  assert.equal(cache.read(first, 'owner'), undefined);
  assert.equal(cache.read(third, 'owner'), undefined);
  await cache.request(first, { scope: 'owner' });
  assert.equal(reads, 4);
});

test('a reduced request stores only the transformed complete page under its canonical URL', async () => {
  const cache = createCatalogPageCache(async url => ({ url, machines: [] as string[], filtersIncluded: false }));
  const reduced = first + '&catalogOptions=0';
  const merged = await cache.request(reduced, {
    cacheKey: first, scope: 'owner', transform: value => ({ ...value, machines: ['2-GO'], filtersIncluded: true }),
  });
  assert.deepEqual(merged.machines, ['2-GO']);
  assert.equal(merged.filtersIncluded, true);
  assert.equal(cache.read(first, 'owner'), merged);
  assert.equal(cache.read(reduced, 'owner'), undefined);
});

test('parallel readers share network work and cancellation is per consumer', async () => {
  let complete!: (value: string) => void;
  let networkSignal!: AbortSignal;
  let calls = 0;
  const cache = createCatalogPageCache<string>((_url, signal) => {
    calls++;
    networkSignal = signal;
    return new Promise(resolve => { complete = resolve; });
  });
  const firstReader = new AbortController();
  const request = cache.request(first, { signal: firstReader.signal });
  const secondRequest = cache.request(first);
  await Promise.resolve();
  assert.equal(calls, 1);
  firstReader.abort();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(networkSignal.aborted, false);
  complete('confirmed');
  assert.equal(await secondRequest, 'confirmed');
  assert.equal(cache.read(first), 'confirmed');
});

test('a short return to the same section reattaches to the still-running request', async () => {
  let complete!: (value: string) => void;
  let calls = 0;
  const cache = createCatalogPageCache<string>(() => {
    calls++;
    return new Promise(resolve => { complete = resolve; });
  }, { graceMs: 100 });
  const away = new AbortController();
  const before = cache.request(first, { signal: away.signal });
  await Promise.resolve();
  away.abort();
  await assert.rejects(before, { name: 'AbortError' });
  const after = cache.request(first);
  assert.equal(calls, 1);
  complete('ready');
  assert.equal(await after, 'ready');
});

test('switching searches cancels unobserved obsolete requests without cancelling other readers', async () => {
  let networkSignal!: AbortSignal;
  const cache = createCatalogPageCache<string>((_url, signal) => {
    networkSignal = signal;
    return new Promise(() => {});
  });
  const old = new AbortController();
  const other = new AbortController();
  const before = cache.request(first, { signal: old.signal });
  const remaining = cache.request(first, { signal: other.signal });
  await Promise.resolve();
  old.abort();
  await assert.rejects(before, { name: 'AbortError' });
  cache.cancelUnused(first);
  assert.equal(networkSignal.aborted, false);
  other.abort();
  await assert.rejects(remaining, { name: 'AbortError' });
  cache.cancelUnused(first);
  assert.equal(networkSignal.aborted, true);
});

test('revision invalidation aborts old subscribers and never caches a late old generation', async () => {
  const completions: ((value: string) => void)[] = [];
  const cache = createCatalogPageCache<string>(() => new Promise(resolve => completions.push(resolve)));
  const old = cache.request(first);
  await Promise.resolve();
  cache.invalidate();
  await assert.rejects(old, { name: 'AbortError' });
  const current = cache.request(first);
  await Promise.resolve();
  completions[0]('obsolete');
  await Promise.resolve();
  assert.equal(cache.read(first), undefined);
  completions[1]('current');
  assert.equal(await current, 'current');
  assert.equal(cache.read(first), 'current');
});

test('paired members share a layout lookup but validate membership and invalidate on changes', async t => {
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => {
    reads++;
    return Response.json({importId:"batch",baseSku:"TEST",members:[{id:"wb"},{id:"oz"}]});
  });
  const read = (id:string, scope="owner") => requestCatalogFamily("batch",id,{baseSku:"TEST",scope});
  try {
    await Promise.all([read("wb"),read("oz")]);
    await assert.rejects(read("unrelated"),/Карточка изменилась/);
    assert.equal(reads,1);
    await read("oz","manager");
    assert.equal(reads,2);
    invalidateFamilies();
    await read("oz");
    assert.equal(reads,3);
  } finally { invalidateFamilies(); }
});
