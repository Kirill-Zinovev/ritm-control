import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

const hash = /^[a-f0-9]{64}$/;
const appsAllowed = new Set(["main", "printing", "assembly"]);
const pointerLimit = 12 * 1024 * 1024;

// The pointer has the signed {manifest, signature}; its
// directory is derived from the app and signed release hash, never a path
// supplied in the pointer. The coordinator performs validation and warmup.
export function watchBackendPublication({ app, releaseRoot, pointerFile, coordinator, onResult = () => {}, intervalMs = 1000 }) {
  if (!appsAllowed.has(app) || !path.isAbsolute(releaseRoot) || !path.isAbsolute(pointerFile) ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new Error("BACKEND_PUBLICATION_CONFIG");
  let closed = false, running, attempted;
  async function check() {
    let pointerHash;
    try {
      const pointer = await lstat(pointerFile);
      if (!pointer.isFile() || pointer.size > pointerLimit || path.relative(pointerFile, await realpath(pointerFile)))
        throw new Error("BACKEND_PUBLICATION_POINTER");
      const data = await readFile(pointerFile);
      if (data.length > pointerLimit) throw new Error("BACKEND_PUBLICATION_POINTER");
      pointerHash = createHash("sha256").update(data).digest("hex");
      if (pointerHash === attempted || closed) return;
      attempted = pointerHash;
      const { manifest, signature } = JSON.parse(data.toString("utf8"));
      if (manifest?.app !== app || !hash.test(manifest.version || "")) throw new Error("BACKEND_PUBLICATION_MANIFEST");
      if (manifest.version === coordinator.status().versions[app]) return;
      const root = path.join(releaseRoot, app, manifest.version);
      const outcome = await coordinator.swap(app, { root, manifest, signature });
      await onResult(outcome);
    } catch (error) {
      if (!closed && error.code !== "ENOENT") await onResult({ app, result: "rejected", reason: "publication-pointer" });
    }
  }
  function poll() {
    if (!closed && !running) {
      running = check().catch(() => undefined).finally(() => { running = undefined; });
    }
    return running ?? Promise.resolve();
  }
  const timer = setInterval(poll, intervalMs);
  timer.unref();
  void poll();
  return { poll, async close() { closed = true; clearInterval(timer); await running; } };
}
