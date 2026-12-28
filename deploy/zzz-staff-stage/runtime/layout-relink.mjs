import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { workingLayout } from "./layout-library.mjs";

function check(ok, code) {
  if (!ok) throw new Error(code);
}

export async function verifyCdr(file, digest) {
  const stat = await lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, "not-regular-cdr");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  check(hash.digest("hex") === digest, "file-changed");
}

export async function verifiedTargets(plan, intake, library) {
  const result = [];
  for (const { article, extension, multiple, hash } of plan) {
    const source = await workingLayout(article, extension, library);
    check(source.found && source.name.toUpperCase() === article + "(" + extension + ").CDR", "missing-original");
    await verifyCdr(source.path, hash);
    const copy = path.join(intake, source.name);
    check(path.relative(copy, source.path), "same-path");
    try { await verifyCdr(copy, hash); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    result.push({ article, extension, multiple, copy, original: source.path });
  }
  check(result.length && new Set(result.map(t => t.original.toUpperCase())).size === result.length, "duplicate");
  return result;
}

export function inspectLinks(db, targets) {
  const query = db.prepare("SELECT * FROM ritm_layout_workflow WHERE article=? AND extension=?");
  const references = db.prepare("SELECT article,extension,file_path FROM ritm_layout_workflow WHERE file_path IS NOT NULL").all();
  return targets.map(({article, extension, multiple, copy, original}) => {
    const row = query.get(article, extension);
    check(row?.status === "approved" && row.roll_multiple === multiple, "approval-changed");
    check([copy, original].some(file => file.toUpperCase() === row.file_path?.toUpperCase()), "unexpected-path");
    check(references.every(ref => ref.file_path.toUpperCase() !== copy.toUpperCase() || (ref.article === article && ref.extension === extension)), "shared-intake-path");
    return row;
  });
}

// Keep the lock only for guarded path updates. Never replay a previous approval,
// change a revision, or rewrite immutable command receipts or review history.
export function relink(db, targets, snapshot) {
  db.exec("BEGIN IMMEDIATE");
  try {
    check(JSON.stringify(inspectLinks(db, targets)) === JSON.stringify(snapshot), "record-changed");
    const update = db.prepare("UPDATE ritm_layout_workflow SET file_path=? WHERE article=? AND extension=? AND status='approved' AND revision=? AND file_path=?");
    let changed = 0;
    for (const [i, row] of snapshot.entries()) {
      if (row.file_path.toUpperCase() === targets[i].original.toUpperCase()) continue;
      check(update.run(targets[i].original, row.article, row.extension, row.revision, row.file_path).changes === 1, "concurrent-change");
      changed++;
    }
    const after = inspectLinks(db, targets);
    for (const [i,row] of after.entries()) {
      check(row.file_path.toUpperCase() === targets[i].original.toUpperCase(), "link-mismatch");
      check(JSON.stringify({...row, file_path:snapshot[i].file_path}) === JSON.stringify(snapshot[i]), "unexpected-changes");
    }
    db.exec("COMMIT");
    return changed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
