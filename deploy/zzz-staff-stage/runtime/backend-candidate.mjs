import { createHash, createPublicKey, verify } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const allowedApps = new Set(["main", "printing", "assembly"]);
const allowedPolicies = new Set(["compatible", "additive"]);
const maxFileSize = 256 * 1024 * 1024;
const maxTotalSize = 1024 * 1024 * 1024;
const ensure = (condition, code) => { if (!condition) throw new Error(code); };

function safeRelative(value) {
  return typeof value === "string" && value.length <= 240 &&
    value.split("/").every(segment => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment) &&
      !segment.endsWith(".") && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment));
}

const samePath = (a, b) => path.relative(a, b) === "";

export function backendVersion(files) { return sha256(JSON.stringify(files)); }

// The public key is pinned by the runtime, not supplied by an
// HTTP caller or by the update manifest. Copy only signed and hashed files to
// a fresh verified directory; the source can change without altering a worker.
export async function verifyBackendCandidate({ app, root, manifest, signature, publicKeyDer, currentVersion, cacheRoot }) {
  ensure(allowedApps.has(app) && manifest?.app === app && manifest.baseVersion === currentVersion && hash.test(currentVersion), "BACKEND_BASE_MISMATCH");
  ensure(hash.test(manifest.version) && manifest.version !== currentVersion && allowedPolicies.has(manifest.databasePolicy), "BACKEND_MANIFEST_INVALID");
  const files = manifest.files;
  ensure(Array.isArray(files) && files.length > 0 && files.length <= 10_000 && manifest.version === backendVersion(files), "BACKEND_FILES_INVALID");
  const names = new Set();
  let total = 0;
  for (const file of files) {
    ensure(file && safeRelative(file.path) && hash.test(file.sha256) &&
      Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= maxFileSize, "BACKEND_FILE_INVALID");
    const name = file.path.toLocaleLowerCase("en-US");
    ensure(!names.has(name), "BACKEND_DUPLICATE_FILE");
    names.add(name);
    total += file.bytes;
  }
  ensure(total <= maxTotalSize, "BACKEND_PACKAGE_TOO_LARGE");
  ensure(typeof signature === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(signature), "BACKEND_SIGNATURE_INVALID");
  const key = createPublicKey({ key: Buffer.from(publicKeyDer, "base64"), format: "der", type: "spki" });
  const payload = JSON.stringify(manifest);
  const signatureBytes = Buffer.from(signature, "base64");
  ensure(key.asymmetricKeyType === "ed25519" && signatureBytes.length === 64 && verify(null, Buffer.from(payload), key, signatureBytes), "BACKEND_SIGNATURE_INVALID");
  ensure(path.isAbsolute(root) && path.isAbsolute(cacheRoot), "BACKEND_ROOT_INVALID");
  const source = await realpath(root);
  ensure(samePath(root, source) && (await lstat(source)).isDirectory(), "BACKEND_ROOT_INVALID");
  await mkdir(cacheRoot, { recursive: true });
  const cache = await realpath(cacheRoot);
  ensure(samePath(cacheRoot, cache) && (await lstat(cache)).isDirectory(), "BACKEND_CACHE_INVALID");
  const folder = await mkdtemp(path.join(cache, `${app}-${manifest.version.slice(0, 12)}-`));
  for (const file of files) {
    const filename = path.resolve(source, ...file.path.split("/"));
    const resolved = await realpath(filename);
    ensure(samePath(resolved, filename) && (await lstat(filename)).isFile(), "BACKEND_FILE_REDIRECTED");
    const bytes = await readFile(filename);
    ensure(bytes.length === file.bytes && sha256(bytes) === file.sha256, "BACKEND_FILE_HASH_MISMATCH");
    const destination = path.join(folder, ...file.path.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes, { flag: "wx" });
  }
  // Repeat the disk proof over the copied files. Nothing else is admitted into
  // this folder, including unlisted files present in the source directory.
  for (const file of files) {
    const bytes = await readFile(path.join(folder, ...file.path.split("/")));
    ensure(bytes.length === file.bytes && sha256(bytes) === file.sha256, "BACKEND_CACHE_HASH_MISMATCH");
  }
  return Object.freeze({ app, version: manifest.version, baseVersion: currentVersion,
    databasePolicy: manifest.databasePolicy, root: folder, files: Object.freeze(files.map(file => Object.freeze({ ...file }))) });
}
