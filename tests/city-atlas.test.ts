import test from "node:test";
import assert from "node:assert/strict";
import { cityAtlas, cityAtlasFor, dailyCityFact, extendCityAtlas, moscowDayNumber } from "../src/cityAtlas";
import { extraSkylines } from "../src/supplyDirectionData";

test("the city fact changes exactly with the Moscow calendar and stays consistent during the day", () => {
  const before = moscowDayNumber(new Date("2026-12-24T20:59:59Z"));
  const midnight = moscowDayNumber(new Date("2026-12-24T21:00:00Z"));
  const afternoon = moscowDayNumber(new Date("2026-12-25T13:00:00Z"));
  assert.equal(midnight, before + 1);
  assert.equal(afternoon, midnight);
  assert.equal(dailyCityFact("Москва", midnight)?.value, "1156");
  assert.equal(dailyCityFact("Москва", midnight + 1)?.value, "1367");
  assert.equal(dailyCityFact("Санкт-Петербург", midnight)?.value, "1914");
  assert.deepEqual(dailyCityFact("Москва", midnight), dailyCityFact("Москва", afternoon));
  assert.notDeepEqual(dailyCityFact("Москва", before), dailyCityFact("Москва", midnight));
  for (const [city, atlas] of Object.entries(cityAtlas)) {
    assert.ok(atlas.facts.length >= 8, city);
    assert.ok(atlas.sources.length);
    assert.deepEqual(dailyCityFact(city, midnight), atlas.facts[1], city);
    assert.equal(new Set(atlas.facts.map(fact => fact.value)).size, atlas.facts.length, city);
    const history = atlas.facts.map((_fact, index) => dailyCityFact(city, before + index));
    assert.deepEqual(history, atlas.facts, city);
    const normalizeText = (text: string) => text.toLocaleLowerCase("ru").replace(/[^\p{L}\p{N}]+/gu, "");
    assert.equal(new Set(atlas.facts.map(fact => normalizeText(fact.text))).size, atlas.facts.length, city);
    assert.equal(dailyCityFact(city, before - 1), undefined, city);
    assert.equal(dailyCityFact(city, before + atlas.facts.length), undefined, city);
    assert.equal(dailyCityFact(city, before + atlas.facts.length * 2), undefined, city);
  }
  for(const city of extraSkylines) assert.ok(cityAtlasFor(city));
  assert.equal(dailyCityFact("Неизвестный город", midnight), undefined);
  assert.equal(dailyCityFact("constructor", midnight), undefined);
  assert.equal(dailyCityFact("Ростов", midnight, ["Ozon Ростов Великий"]), undefined);
});

test("open tabs accept appended city facts and reject repeated or rewritten history", () => {
  const next = structuredClone(cityAtlas);
  const lastDay = moscowDayNumber(new Date("2026-12-24T12:00:00Z")) + cityAtlas.Москва.facts.length;
  const extra = { value: "1812", text: "Новый проверяемый факт для теста." };
  next.Москва = { ...next.Москва, facts: [...next.Москва.facts, extra] };
  const extended = extendCityAtlas(cityAtlas, JSON.stringify(next));
  assert.deepEqual(dailyCityFact("Москва", lastDay, [], extended), extra);
  assert.equal(extendCityAtlas(extended, JSON.stringify(cityAtlas)), extended);
  next.Москва = { ...next.Москва, facts: [...next.Москва.facts, cityAtlas.Москва.facts[0]] };
  assert.equal(extendCityAtlas(cityAtlas, JSON.stringify(next)), cityAtlas);
  next.Москва = { ...next.Москва, facts: [extra, ...cityAtlas.Москва.facts] };
  assert.equal(extendCityAtlas(cityAtlas, JSON.stringify(next)), cityAtlas);
  assert.equal(extendCityAtlas(cityAtlas, "invalid"), cityAtlas);
});
