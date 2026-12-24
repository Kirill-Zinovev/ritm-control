import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPrintingFrontend } from "../gateway/proxy.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const formatClient = (name, code) => [
  { path: "index.html", body: Buffer.from('<script type="module" src="/assets/' + name + '"></script>') },
  { path: "assets/" + name, body: Buffer.from(code) },
].map(file => ({ ...file, sha256: digest(file.body) }));

test("Printing polls signed compatible releases, retains earlier assets, and restores them after restart", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, "ritm-printing-frontend-"));
  const baseline = formatClient("index-aaaa0000.js", "old code");
  const candidate = formatClient("index-bbbb0000.js", "new code");
  const baseVersion = "a".repeat(64);
  const publicationFile = path.join(root, "current.json");
  const warnings = [];
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const options = {
    release: { sha256: baseVersion, files: baseline.map(file => ({ path: "printing-app/client/" + file.path, sha256: file.sha256 })) },
    clientRoot: path.join(root, "baseline"),
    cacheRoot: path.join(root, "cache"),
    publicKeyDer: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    publicationFile,
    refreshMs: 0,
    onInvalid: () => warnings.push(true),
  };
  const publish = async (files, sequence, { backend = baseVersion, corrupt = false } = {}) => {
    const payload = JSON.stringify({ format: 1, basePrintingVersion: backend, sequence,
      files: files.map(({ path, sha256, body }) => ({ path, sha256, content: body.toString("base64") })) });
    const envelope = JSON.stringify({ signature: sign(null, Buffer.from(payload), privateKey).toString("base64"),
      payload: corrupt ? payload + " " : payload });
    await writeFile(publicationFile, envelope);
    return digest(envelope);
  };
  let frontend;
  const get = (url, method = "GET") => frontend.lookup(new URL(url, "https://zzz:8673"), method);
  try {
    await mkdir(path.join(options.clientRoot, "assets"), { recursive: true });
    for (const { path: file, body } of baseline) await writeFile(path.join(options.clientRoot, file), body);
    frontend = await createPrintingFrontend(options);
    assert.equal(get("/layouts").version, baseVersion);
    assert.equal(get("/api/printing-layouts"), null);
    assert.equal(get("/layouts", "POST"), null);

    await publish(candidate, 1, { corrupt: true });
    await frontend.refresh();
    assert.equal(get("/layouts").version, baseVersion);
    assert.equal(warnings.length, 1);

    const published = await publish(candidate, 2);
    await frontend.refresh();
    assert.equal(get("/layouts").version, published);
    assert.match(await get("/layouts").response.text(), /index-bbbb0000/);
    assert.equal(await get("/assets/index-aaaa0000.js").response.text(), "old code");

    await publish(formatClient("index-aaaa0000.js", "changed bytes at an old URL"), 3);
    await frontend.refresh();
    assert.equal(get("/layouts").version, published);
    await publish(candidate, 4, { backend: "b".repeat(64) });
    await frontend.refresh();
    assert.equal(get("/layouts").version, published);

    await frontend.close();
    frontend = await createPrintingFrontend(options);
    assert.equal(get("/layouts").version, published);
    assert.equal(await get("/assets/index-aaaa0000.js").response.text(), "old code");
    assert.equal(await get("/assets/index-bbbb0000.js").response.text(), "new code");

    const rolledBack = await publish(baseline, 5);
    await frontend.refresh();
    assert.equal(get("/layouts").version, rolledBack);
    await publish(candidate, 2);
    await frontend.refresh();
    assert.equal(get("/layouts").version, rolledBack);
    assert.equal(await get("/assets/index-bbbb0000.js").response.text(), "new code");
  } finally {
    await frontend?.close();
    const cleanup = await realpath(root);
    assert.equal(path.dirname(cleanup), temp);
    assert.ok(path.basename(cleanup).startsWith("ritm-printing-frontend-"));
    await rm(cleanup, { recursive: true, force: true });
  }
});
