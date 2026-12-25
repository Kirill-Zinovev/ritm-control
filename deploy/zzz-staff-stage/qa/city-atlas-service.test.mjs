import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newFacts, readHistory, replenish, remainingDays } from "../gateway/city-atlas-update.mjs";
import { startCityAtlas, isCityAtlasRequest } from "../gateway/city-atlas-service.mjs";

const row = (id, name, year, kind = "place") => ({
  item: { value: "http://www.wikidata.org/entity/" + id }, name: { value: name },
  year: { value: String(year) }, kind: { value: kind }, reference: { value: "https://example.org/source" },
});
const source = { Москва: { dateLabel: "Первое упоминание", facts: [
  { value: "1147", text: "Первое летописное упоминание Москвы." },
  { value: "1935", text: "В Москве открылась первая линия метро." },
], sources: ["https://example.org/history"] } };

test("the server appends only new referenced events and keeps the dates permanent", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ritm-city-atlas-test-"));
  const seedFile = path.join(directory, "seed.json");
  await writeFile(seedFile, JSON.stringify(source));
  const rows = [
    row("Q101", "Музей архитектуры", 1934), row("Q101", "Музей архитектуры", 1934),
    row("Q102", "Старый театр", 1935),
    row("Q103", "Городской клуб", 1918), row("Q103", "Городской клуб", 1919),
    row("Q104", "Иван Иванов", 1892, "birth"),
    { ...row("Q105", "Музей", 1956), reference: undefined },
  ];
  assert.equal(newFacts(source.Москва, rows, "Москва", 21).length, 2);
  const now = new Date("2026-12-25T10:00:00Z");
  const first = await replenish({ seedFile, directory, now, loadCandidates: async () => rows });
  assert.equal(first.added, 2);
  const saved = await readHistory(seedFile, path.join(directory, "current.json"));
  assert.deepEqual(saved.Москва.facts.slice(0, 2), source.Москва.facts);
  assert.equal(remainingDays(saved.Москва, now), 2);
  const second = await replenish({ seedFile, directory, now, loadCandidates: async () => rows });
  assert.equal(second.added, 0);
  assert.deepEqual(await readHistory(seedFile, path.join(directory, "current.json")), saved);
  const offline = await replenish({ seedFile, directory, now, loadCandidates: async () => { throw Error("offline"); } });
  assert.equal(offline.cities.Москва.status, "source-unavailable");
  assert.deepEqual(await readHistory(seedFile, path.join(directory, "current.json")), saved);
  assert.equal(JSON.parse(await readFile(path.join(directory, "status.json"), "utf8")).added, 0);
  const controller = await startCityAtlas({ directory, seedFile, runUpdate: false });
  const server = createServer(controller.handle);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const headers = { host: "zzz:8671", origin: "https://zzz:8671" };
    const fetch = (route, options = {}) => new Promise((resolve, reject) => {
      const req = request(route, { method: options.method || "GET", headers: options.headers }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, json: () => JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on("error", reject);
      req.end();
    });
    const response = await fetch(url + "/api/city-atlas", { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), saved);
    const status = await fetch(url + "/api/city-atlas/status", { headers });
    assert.equal((await status.json()).facts, 4);
    assert.equal((await fetch(url + "/api/city-atlas", { method: "POST", headers })).status, 405);
    assert.equal((await fetch(url + "/api/city-atlas", { headers: { ...headers, origin: "https://other.invalid" } })).status, 403);
    assert.ok(isCityAtlasRequest({ url: "/api/city-atlas" }));
    assert.equal(isCityAtlasRequest({ url: "/api/production" }), false);
  } finally {
    controller.close();
    await new Promise(resolve => server.close(resolve));
  }
});
