import { readFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cityIds = {
  Москва: "Q649", "Санкт-Петербург": "Q656", Красноярск: "Q919",
  Казань: "Q900", Новосибирск: "Q883", Ростов: "Q908", Екатеринбург: "Q887",
  Уфа: "Q911", Коледино: "Q4227673", Краснодар: "Q3646", Тула: "Q2770",
  Самара: "Q894", Рязань: "Q2746", Воронеж: "Q3426", Пермь: "Q915",
  Волгоград: "Q914", Омск: "Q898", Челябинск: "Q906", Кострома: "Q2592",
  Ярославль: "Q2423", Тюмень: "Q5815", Саратов: "Q5332",
  "Нижний Новгород": "Q891", Калининград: "Q1829", Владивосток: "Q959",
};
const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" });
const firstDay = Date.UTC(2026, 11, 24) / 86400000;
export const reserveTarget = 21;
export const reserveThreshold = 10;
export const dayInMoscow = (now = new Date()) => Date.parse(calendar.format(now) + "T00:00:00Z") / 86400000;
export const remainingDays = (history, now = new Date()) => history.facts.length - (dayInMoscow(now) - firstDay) - 1;
const key = (text) => text.toLocaleLowerCase("ru").replace(/ё/gu, "е").replace(/[^\p{L}\p{N}]+/gu, "");
const entity = (value) => /\/Q[1-9]\d*$/u.exec(value || "")?.[0].slice(1);
const allowedKinds = ["Q33506", "Q3918", "Q16970", "Q12280", "Q24354", "Q55488", "Q7075", "Q41176"];
const sourceUrl = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
    if (url.protocol === "http:" && url.hostname === "www.wikidata.org" && entity(value))
      return "https://www.wikidata.org/wiki/" + entity(value);
  } catch { /* Missing or unusable reference. */ }
};

function queryFor(cityId, kind) {
  if (!/^Q[1-9]\d*$/u.test(cityId)) throw new Error("invalid-city");
  const pattern = kind === "place" ? `
      ?item wdt:P131|wdt:P276 wd:${cityId}; wdt:P31 ?type; p:P571 ?statement .
      VALUES ?type { ${allowedKinds.map(id => "wd:" + id).join(" ")} }
      ?statement ps:P571 ?date; psv:P571 ?time .` : `
      ?item wdt:P19 wd:${cityId}; wdt:P31 wd:Q5; p:P569 ?statement .
      ?statement ps:P569 ?date; psv:P569 ?time .`;
  return `SELECT DISTINCT ?item ?name ?year ?reference ?kind ?description WHERE {
    ${pattern}
    BIND("${kind}" AS ?kind)
    ?item rdfs:label ?name . FILTER(LANG(?name)="ru")
    OPTIONAL { ?item schema:description ?description . FILTER(LANG(?description)="ru") }
    ?statement wikibase:rank ?rank; prov:wasDerivedFrom ?ref .
    FILTER(?rank!=wikibase:DeprecatedRank)
    ?time wikibase:timePrecision ?precision . FILTER(?precision>=9)
    { ?ref pr:P854 ?reference } UNION { ?ref pr:P248 ?reference . FILTER(?reference NOT IN (wd:Q328,wd:Q206855,wd:Q692)) }
    ?article schema:about ?item; schema:isPartOf <https://ru.wikipedia.org/> .
    BIND(YEAR(?date) AS ?year)
    FILTER(?year >= 1000 && ?year < 2026)
    ${kind === "birth" ? "FILTER(?year < 1990)" : ""}
  } LIMIT 500`;
}

async function fetchKind(cityId, kind, fetcher) {
  const url = new URL("https://query.wikidata.org/sparql");
  url.searchParams.set("query", queryFor(cityId, kind));
  url.searchParams.set("format", "json");
  const response = await fetcher(url, {
    headers: { accept: "application/sparql-results+json", "user-agent": "RITM-CityAtlas/1.0 (daily Russian city facts; read-only)" },
    redirect: "error", signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error("source-http-" + response.status);
  const raw = await response.text();
  if (raw.length > 2000000) throw new Error("source-response-too-large");
  const rows = JSON.parse(raw)?.results?.bindings;
  if (!Array.isArray(rows)) throw new Error("source-format");
  return rows;
}

export async function fetchCandidates(cityId, fetcher = fetch) {
  const results = await Promise.allSettled([fetchKind(cityId, "place", fetcher), fetchKind(cityId, "birth", fetcher)]);
  if (results.every(result => result.status === "rejected")) throw new Error("source-unavailable");
  return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
}

export function newFacts(history, rows, location, count) {
  const existingYears = new Set(history.facts.map(fact => fact.value));
  const oldText = history.facts.map(fact => key(fact.text));
  const used = new Set(history.facts.map(fact => fact.eventId).filter(Boolean));
  const grouped = new Map();
  for (const row of rows) {
    const id = entity(row.item?.value);
    const name = row.name?.value?.trim().replace(/\s+/gu, " ");
    const year = row.year?.value;
    const kind = row.kind?.value;
    const reference = sourceUrl(row.reference?.value);
    if (!id || !name || name.length > 75 || !/[а-яё]/iu.test(name) ||
      !/^(?:1\d{3}|20[012]\d)$/u.test(year || "") || Number(year) >= 2026 ||
      !["place", "birth"].includes(kind) || !reference) continue;
    const eventId = id + ":" + kind;
    const candidate = grouped.get(eventId);
    if (candidate) {
      if (candidate.year !== year || candidate.name !== name) candidate.conflict = true;
      continue;
    }
    const description = row.description?.value?.trim().replace(/\s+/gu, " ");
    grouped.set(eventId, { id, eventId, name, year, kind, reference,
      description: description && description.length <= 60 && /[а-яё]/iu.test(description) ? description : undefined });
  }
  const candidates = [...grouped.values()].filter(row => !row.conflict)
    .sort((a, b) => a.kind.localeCompare(b.kind) || Number(a.year) - Number(b.year) || a.id.localeCompare(b.id));
  const result = [];
  // Alternate architecture and notable people where both are available.
  const places = candidates.filter(row => row.kind === "place");
  const births = candidates.filter(row => row.kind === "birth");
  for (let i = 0; i < Math.max(places.length, births.length) && result.length < count; i++) {
    for (const candidate of [places[i], births[i]]) {
      if (!candidate || result.length >= count || used.has(candidate.eventId) || existingYears.has(candidate.year)) continue;
      const { id, eventId, name, year, kind, reference, description } = candidate;
      // Avoid repeating a named site or person from the curated starter archive.
      const label = key(name);
      if (oldText.some(text => text.includes(label))) continue;
      const text = kind === "birth"
        ? `Год рождения: ${name}${description ? " (" + description + ")" : ""}. Место рождения — ${location}.`
        : `Год основания или постройки: ${name}. ${location}.`;
      if (oldText.includes(key(text))) continue;
      result.push({ value: year, text, eventId, source: "https://www.wikidata.org/wiki/" + id, reference });
      used.add(eventId);
      existingYears.add(year);
      oldText.push(key(text));
    }
  }
  return result;
}

export function validateHistory(seed, history) {
  if (!history || Object.keys(seed).length !== Object.keys(history).length) return false;
  for (const [city, original] of Object.entries(seed)) {
    const current = history[city];
    if (!current || current.dateLabel !== original.dateLabel || !Array.isArray(current.facts) ||
      current.facts.length < original.facts.length || !Array.isArray(current.sources) ||
      !current.sources.every(url => typeof url === "string" && url.startsWith("https://"))) return false;
    if (!original.facts.every((fact, i) => fact.value === current.facts[i]?.value && fact.text === current.facts[i]?.text)) return false;
    if (!current.facts.every(fact => typeof fact?.value === "string" && fact.value.trim() && typeof fact?.text === "string" && key(fact.text))) return false;
    if (new Set(current.facts.map(fact => key(fact.text))).size !== current.facts.length) return false;
  }
  return true;
}

export async function readHistory(seedFile, currentFile) {
  const seed = JSON.parse(await readFile(seedFile, "utf8"));
  try {
    const current = JSON.parse(await readFile(currentFile, "utf8"));
    if (!validateHistory(seed, current)) throw new Error("history-invalid");
    return current;
  } catch (error) {
    if (error.code === "ENOENT") return seed;
    throw error;
  }
}

async function writeAtomic(file, value) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: "wx" });
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}

export async function replenish({ seedFile, directory, now = new Date(), loadCandidates = fetchCandidates }) {
  await mkdir(directory, { recursive: true });
  const currentFile = path.join(directory, "current.json");
  const history = await readHistory(seedFile, currentFile);
  const report = { date: calendar.format(now), checkedAt: now.toISOString(), cities: {}, added: 0 };
  for (const [city, initial] of Object.entries(history)) {
    const before = remainingDays(initial, now);
    let status = "reserve-ok";
    if (before < reserveThreshold) {
      const locations = [{ id: cityIds[city], name: city === "Ростов" ? "Ростов-на-Дону" : city }];
      if (city === "Коледино") locations.push({ id: "Q19520", name: "Подольск, рядом с Коледино" }, { id: "Q21634683", name: "городской округ Подольск" });
      status = "source-exhausted";
      for (const location of locations) {
        const remaining = reserveTarget - remainingDays(history[city], now);
        if (remaining <= 0) break;
        try {
          const rows = await loadCandidates(location.id);
          const facts = newFacts(history[city], rows, location.name, remaining);
          if (facts.length) {
            history[city].facts.push(...facts);
            history[city].sources = [...new Set([...history[city].sources, ...facts.map(fact => fact.source)])];
            report.added += facts.length;
            status = "updated";
          }
        } catch { status = "source-unavailable"; }
      }
    }
    report.cities[city] = { before, remaining: remainingDays(history[city], now), status };
  }
  if (report.added) await writeAtomic(currentFile, history);
  await writeAtomic(path.join(directory, "status.json"), report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await replenish({ seedFile: process.argv[2], directory: process.argv[3] });
    console.log(JSON.stringify({ date: result.date, added: result.added, minReserve: Math.min(...Object.values(result.cities).map(city => city.remaining)) }));
  } catch (error) {
    console.error("city-atlas:", error.code || "update-failed");
    process.exitCode = 1;
  }
}
