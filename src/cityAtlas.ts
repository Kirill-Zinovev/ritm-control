import atlasData from "./cityAtlasData.json" with { type: "json" };

export type CityFact = { value: string; text: string };
export type CityAtlas = {
  dateLabel: string;
  facts: readonly CityFact[];
  sources: readonly string[];
};

// The first fact supplies the permanent tile date.
export const cityAtlas: Readonly<Record<string, CityAtlas>> = atlasData;
export type CityAtlasHistory = typeof cityAtlas;
export const cityAtlasDataId = "ritm-city-atlas-data";

const factKey = (text: string) => text.toLocaleLowerCase("ru").replace(/[^\p{L}\p{N}]+/gu, "");

// Accept only a verified extension of the history already available in this tab.
// A stale publication must never bring back an old fact or shift its date.
export function extendCityAtlas(previous: CityAtlasHistory, json: string): CityAtlasHistory {
  try {
    const next = JSON.parse(json) as CityAtlasHistory;
    let extended = false;
    for (const [city, old] of Object.entries(previous)) {
      const candidate = next[city];
      if (!candidate || candidate.dateLabel !== old.dateLabel ||
          !Array.isArray(candidate.facts) || candidate.facts.length < old.facts.length ||
          !Array.isArray(candidate.sources) || !candidate.sources.every(url => typeof url === "string" && url.startsWith("https://"))) return previous;
      if (!old.facts.every((fact, i) => candidate.facts[i]?.value === fact.value && candidate.facts[i]?.text === fact.text)) return previous;
      if (!candidate.facts.every(fact => typeof fact?.value === "string" && fact.value.trim() &&
          typeof fact?.text === "string" && factKey(fact.text))) return previous;
      if (new Set(candidate.facts.map(fact => factKey(fact.text))).size !== candidate.facts.length) return previous;
      extended ||= candidate.facts.length > old.facts.length;
    }
    return extended && Object.keys(next).length === Object.keys(previous).length ? next : previous;
  } catch {
    return previous;
  }
}

const moscowDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
});

export function moscowDayNumber(now: Date = new Date()): number {
  const parts = moscowDate.formatToParts(now);
  const number = (name: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === name)?.value);
  return Math.floor(Date.UTC(number("year"), number("month") - 1, number("day")) / 86_400_000);
}

// Each Moscow calendar day has a permanent position in this append-only history.
// Append new facts to the end of each city's list; never reorder or reuse old ones.
const firstAtlasDay = Math.floor(Date.UTC(2026, 11, 24) / 86_400_000);

export function cityAtlasFor(city: string, jobNames: readonly string[] = []): CityAtlas | undefined {
  if (!Object.hasOwn(cityAtlas, city)) return undefined;
  // The RITM direction "Ростов" normally means Rostov-on-Don. Do not
  // attach its history to an explicitly different Rostov destination.
  if (city === "Ростов" && jobNames.some(name => /ростов[\s-]+великий|ярославск/iu.test(name))) return undefined;
  return cityAtlas[city];
}

export function dailyCityFact(city: string, day: number, jobNames: readonly string[] = [], history = cityAtlas): CityFact | undefined {
  const facts = cityAtlasFor(city, jobNames) && history[city]?.facts;
  if (!facts?.length || !Number.isInteger(day)) return undefined;
  const index = day - firstAtlasDay;
  return index >= 0 && index < facts.length ? facts[index] : undefined;
}
