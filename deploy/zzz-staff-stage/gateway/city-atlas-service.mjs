import { spawn } from "node:child_process";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readHistory, dayInMoscow, remainingDays } from "./city-atlas-update.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const origin = "https://zzz:8671";
const routes = new Set(["/api/city-atlas", "/api/city-atlas/status"]);
export const isCityAtlasRequest = req => routes.has(req.url);

export function atlasHandler(getHistory, getStatus) {
  return (req, res) => {
    if (req.headers.host?.toLowerCase() !== "zzz:8671" ||
      (req.headers.origin && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403, { "cache-control": "no-store" });
      return res.end();
    }
    if (!["GET", "HEAD"].includes(req.method)) {
      res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" });
      return res.end();
    }
    const data = req.url === "/api/city-atlas" ? getHistory() : req.url === "/api/city-atlas/status" ? getStatus() : undefined;
    if (!data) {
      res.writeHead(404, { "cache-control": "no-store" });
      return res.end();
    }
    const body = JSON.stringify(data);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
      "content-length": Buffer.byteLength(body),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

export async function startCityAtlas({ directory, seedFile = path.join(here, "city-atlas-seed.json"), refreshMs = 1800000, runUpdate = true }) {
  await mkdir(directory, { recursive: true });
  let history = await readHistory(seedFile, path.join(directory, "current.json"));
  let status = await readFile(path.join(directory, "status.json"), "utf8").then(JSON.parse).catch(() => undefined);
  let child;
  let lastAttempt = status?.date ? dayInMoscow(new Date(status.date + "T12:00:00Z")) : undefined;
  function getStatus() {
    return {
      ok: true, source: "ZZZ", cities: Object.keys(history).length,
      facts: Object.values(history).reduce((sum, city) => sum + city.facts.length, 0),
      minReserve: Math.min(...Object.values(history).map(city => remainingDays(city))),
      lastChecked: status?.checkedAt ?? null, lastAdded: status?.added ?? null, updating: !!child,
    };
  }
  function check() {
    const today = dayInMoscow();
    if (child || lastAttempt === today || !runUpdate) return;
    lastAttempt = today;
    // External reads happen in a bounded child process. The gateway always
    // serves the last complete local history while the source is being checked.
    const processRef = spawn(process.execPath, [path.join(here, "city-atlas-update.mjs"), seedFile, directory],
      { windowsHide: true, stdio: "ignore", env: { SystemRoot: process.env.SystemRoot, Path: process.env.Path, TEMP: process.env.TEMP, TMP: process.env.TMP } });
    child = processRef;
    const deadline = setTimeout(() => processRef.kill(), 20 * 60 * 1000);
    processRef.once("error", () => { clearTimeout(deadline); if (child === processRef) child = undefined; });
    processRef.once("exit", async code => {
      clearTimeout(deadline);
      if (child === processRef) child = undefined;
      if (code !== 0) return;
      try {
        history = await readHistory(seedFile, path.join(directory, "current.json"));
        status = JSON.parse(await readFile(path.join(directory, "status.json"), "utf8"));
      } catch { /* Continue serving the previous complete data. */ }
    });
  }
  const timer = setInterval(check, refreshMs);
  timer.unref();
  check();
  return { handle: atlasHandler(() => history, getStatus), getStatus,
    close() { clearInterval(timer); child?.kill(); } };
}
