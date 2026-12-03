const articleKey = value => typeof value === 'string'
  ? value.normalize('NFC').trim().toLocaleUpperCase('ru-RU') : '';

function validArticle(key) {
  return key.length > 0 && key.length <= 240 && !key.startsWith('#');
}

function readRegistry(value) {
  if (typeof value !== 'string' || value.length > 2_000_000) return null;
  try {
    const data = JSON.parse(value);
    if (data?.version !== 1 || typeof data.capturedAt !== 'string' ||
        new Date(data.capturedAt).toISOString() !== data.capturedAt ||
        !Array.isArray(data.articles) || !data.articles.length || data.articles.length > 100_000) return null;
    const keys = data.articles.map(articleKey);
    return keys.every(validArticle) ? new Set(keys) : null;
  } catch {
    return null;
  }
}

let lastValue, lastRegistry = null;
export function printingLayoutRegistry(value) {
  if (value !== lastValue) {
    lastValue = value;
    lastRegistry = readRegistry(value);
  }
  return lastRegistry;
}

function possibleOzonAlias(key, registry) {
  // The product catalog may link variants for photos. That does not prove a separate layout.
  return key.endsWith('(OZ)') ? registry.has(key.slice(0,-4).trimEnd())
    : registry.has(key+'(OZ)') || registry.has(key+' (OZ)');
}

export function withRegisteredLayout(row, market, registry) {
  const key = articleKey(row.article);
  const linked = typeof row.layoutUrl === 'string' && /^https:\/\/[^\s]+$/i.test(row.layoutUrl);
  if (linked || registry.has(key)) return row.layout === 'available' ? row : {...row,layout:'available'};
  if (row.layout === 'available' || row.layout === 'missing' || !validArticle(key) ||
      ((!market || market === 'OZON') && possibleOzonAlias(key,registry))) return row;
  return {...row,layout:'missing'};
}
