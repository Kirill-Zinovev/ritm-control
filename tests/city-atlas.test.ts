import test from "node:test";
import assert from "node:assert/strict";
import { cityAtlas, cityAtlasFor, dailyCityFact, moscowDayNumber } from "../src/cityAtlas";
import { extraSkylines } from "../src/supplyDirectionData";

test("the city fact changes exactly with the Moscow calendar and stays consistent during the day", () => {
  const before = moscowDayNumber(new Date("2026-12-24T20:59:59Z"));
  const midnight = moscowDayNumber(new Date("2026-12-24T21:00:00Z"));
  const afternoon = moscowDayNumber(new Date("2026-12-25T13:00:00Z"));
  assert.equal(midnight, before + 1);
  assert.equal(afternoon, midnight);
  assert.equal(dailyCityFact("Москва", midnight)?.value, "1147");
  assert.deepEqual(dailyCityFact("Москва", midnight), dailyCityFact("Москва", afternoon));
  assert.notDeepEqual(dailyCityFact("Москва", before), dailyCityFact("Москва", midnight));
  for (const [city, atlas] of Object.entries(cityAtlas)) {
    assert.ok(atlas.facts.length >= 3, city);
    assert.ok(atlas.sources.length);
    assert.equal(new Set(atlas.facts.map(fact => fact.value)).size, atlas.facts.length, city);
    for (let i=0;i<atlas.facts.length;i++) {
      assert.notDeepEqual(dailyCityFact(city, midnight+i), dailyCityFact(city, midnight+i+1), city);
    }
    assert.deepEqual(dailyCityFact(city, midnight+atlas.facts.length), dailyCityFact(city, midnight), city);
  }
  for(const city of extraSkylines) assert.ok(cityAtlasFor(city));
  assert.equal(dailyCityFact("Неизвестный город", midnight), undefined);
  assert.equal(dailyCityFact("constructor", midnight), undefined);
  assert.equal(dailyCityFact("Ростов", midnight, ["Ozon Ростов Великий"]), undefined);
});
