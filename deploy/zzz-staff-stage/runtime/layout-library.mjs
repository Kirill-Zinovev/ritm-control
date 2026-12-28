import path from "node:path";
import { lstat, realpath } from "node:fs/promises";

export const workingLibrary = String.raw`\\ZZZ\проекты\база1`;

// The archive can contain an older version. Use only a specific code and
// the exact shared file in the working library, never prefix/size matches.
export async function workingLayout(article, extension, root = workingLibrary) {
  if (typeof article !== "string" || typeof extension !== "string") return { found: false };
  const sku = article.normalize("NFC").toUpperCase().replace(/\s*\(OZ\)$/u, "");
  const code = extension.toUpperCase();
  if (!/^[\p{L}]{1,6}\d{4}\.A\d{4}$/u.test(sku) || !/^[A-Z][A-Z0-9]{0,11}$/u.test(code))
    return { found: false };
  const name = sku + "(" + code + ").cdr";
  let file = root;
  try {
    for (const part of [...sku.split("."), name]) {
      file = path.join(file, part);
      const info = await lstat(file);
      if (info.isSymbolicLink() || (part === name ? !info.isFile() || !info.size : !info.isDirectory()))
        return { found: false };
    }
    const actual = await realpath(file);
    if (path.relative(file, actual)) return { found: false };
    return { found: true, name: path.basename(actual), path: actual, extension: code };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { found: false };
    throw error;
  }
}

export async function fillLibraryMatches(requests, root = workingLibrary) {
  for (const request of requests) {
    if (request.result.found || request.result.ambiguous || !request.lookup) continue;
    const { article, extension } = request.lookup;
    request.result = await workingLayout(article, extension, root);
  }
}
