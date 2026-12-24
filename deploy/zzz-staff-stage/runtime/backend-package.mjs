import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { backendVersion } from "./backend-candidate.mjs";

// Package just the self-contained worker. Assets remain on the frontend channel.
// The caller supplies the pinned public key and the private PEM via a pipe.
export async function publishWorker({ app, baseVersion, bundle, directory, privateKey }) {
  if (!["assembly", "main", "printing"].includes(app) || !/^[a-f0-9]{64}$/.test(baseVersion))
    throw new Error("BACKEND_RELEASE_CONFIG");
  const pinned = (await readFile(path.join(directory, "public-key.txt"), "utf8")).trim();
  const actual = createPublicKey(privateKey).export({format:"der",type:"spki"}).toString("base64");
  if (actual !== pinned || privateKey.asymmetricKeyType !== "ed25519") throw new Error("BACKEND_SIGNER_MISMATCH");
  const code = await readFile(bundle);
  if (!code.length || code.length > 256 * 1024 * 1024) throw new Error("BACKEND_BUNDLE_SIZE");
  const name = app === "main" ? "index.js" : "index.mjs";
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const files = [{path:"server/" + name, sha256:digest(code), bytes:code.length}];
  const version = backendVersion(files);
  const manifest = { app, baseVersion, version, files, databasePolicy:"compatible" };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64");
  const folder = path.join(directory, "releases", app, version, "server");
  await mkdir(folder, {recursive:true});
  const file = path.join(folder, name);
  try { await writeFile(file, code, {flag:"wx"}); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (digest(await readFile(file)) !== files[0].sha256) throw new Error("BACKEND_PACKAGE_MISMATCH");
  const pointer = path.join(directory, "publication", app);
  await mkdir(pointer, {recursive:true});
  const pending = path.join(pointer, randomUUID() + ".tmp");
  await writeFile(pending, JSON.stringify({manifest, signature}), {flag:"wx"});
  await rename(pending, path.join(pointer, "current.json"));
  return {app, version, result:"published"};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [app, baseVersion, bundle, directory] = process.argv.slice(2);
  if (!directory || process.stdin.isTTY) throw new Error("Expected app, installed SHA, worker file, backend directory and a piped PEM");
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      if ((size += chunk.length) > 4096) throw new Error("BACKEND_KEY_SIZE");
    }
    const pem = Buffer.concat(chunks);
    let privateKey;
    try { privateKey = createPrivateKey(pem); } finally { pem.fill(0); }
    console.log(JSON.stringify(await publishWorker({app,baseVersion,bundle,directory,privateKey})));
  } finally { for (const chunk of chunks) chunk.fill(0); }
}
