const photoPrefix = "/api/returns/photo/";

function catalogArticle(value) {
  if (typeof value !== "string" || value.length > 120 || /[\u0000-\u001f\u007f]/u.test(value)) return "";
  return value.trim().normalize("NFC").toLocaleUpperCase("ru-RU");
}

// Resolving against the effective active cards preserves manual catalog edits.
// Use the card's exact SKU before matching its recorded aliases. Returns do
// not carry a marketplace or store, so different candidate names are omitted.
const findNames = `WITH requested(sku) AS (SELECT value FROM json_each(?)),
  cards AS (
    SELECT e.sku,e.data FROM av2_resolved_catalog_entries e
    JOIN av2_catalog_imports i ON i.id=e.import_id AND i.state='active'
    WHERE e.market IN ('WB','OZON') AND json_extract(e.data,'$.retiredIdentity') IS NULL
  ), matches AS (
    SELECT requested.sku AS article, json_extract(cards.data,'$.name') AS name, 1 AS exact
    FROM cards JOIN requested ON requested.sku=cards.sku
    UNION ALL
    SELECT requested.sku, json_extract(cards.data,'$.name'), 0
    FROM cards JOIN json_each(cards.data,'$.aliases') a
    JOIN requested ON requested.sku=a.value WHERE a.value<>cards.sku
  )
  SELECT article, CASE WHEN COUNT(DISTINCT TRIM(name))=1 THEN MAX(TRIM(name)) END AS name
  FROM matches WHERE exact=(SELECT MAX(other.exact) FROM matches other WHERE other.article=matches.article)
    AND TYPEOF(name)='text' AND TRIM(name)<>''
  GROUP BY article`;

export function createReturnsCatalog({ assemblyDb, media }) {
  async function lookupMany(articles) {
    const keys = [...new Set(articles.map(catalogArticle).filter(Boolean))];
    const products = new Map();
    if (!keys.length) return products;
    // Recorded returns stay readable if the optional catalog is unavailable.
    let names = new Map();
    try {
      const { results } = await assemblyDb.prepare(findNames).bind(JSON.stringify(keys)).all();
      names = new Map(results.filter(row => row.name).map(row => [row.article, row.name]));
    } catch { /* Optional display metadata. */ }
    for (const article of keys) {
      const name = names.get(article);
      let photoUrl;
      try {
        if (media.hasCatalogPhoto(article)) photoUrl = photoPrefix + encodeURIComponent(article);
      } catch { /* The saved article is usable without a cached image. */ }
      products.set(article, { ...(name && { name }), ...(photoUrl && { photoUrl }) });
    }
    return products;
  }

  async function lookup(article) {
    return (await lookupMany([article])).get(catalogArticle(article)) || {};
  }

  function photo(encodedArticle, req) {
    let article;
    try { article = catalogArticle(decodeURIComponent(encodedArticle)); }
    catch { article = ""; }
    if (!article) return new Response(null, { status: 404 });
    if (!["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 405 });
    return media.layoutPhoto(req, article);
  }
  return { lookup, lookupMany, photo };
}
