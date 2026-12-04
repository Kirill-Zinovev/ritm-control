import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { officeLayoutFile } from "../runtime/staff-runtime.mjs";

test("the office file check finds the exact .cdr inside the common folder", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ritm-layout-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "first", "MT0012.A0318(D)");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "MT0012.A0318(D)trimm9_A4.pdf"), "printed pdf");
  await writeFile(path.join(folder, "mT0012.A0318(x).CDR"), "another extension");
  assert.deepEqual(await officeLayoutFile("MT0012.A0318", "D", root), { found: false });
  const name = "mT0012.A0318(d).CDR";
  await writeFile(path.join(folder, name), "cdr");
  const found = await officeLayoutFile("MT0012.A0318", "D", root);
  assert.equal(found.name, name);
  assert.equal(found.found, true);
  assert.equal(path.basename(found.path), name);
  assert.deepEqual(await officeLayoutFile("../MT0012.A0318", "D", root), { found: false });
  await writeFile(path.join(root, "MT0012.A0318(D).cdr"), "duplicate cdr");
  assert.deepEqual(await officeLayoutFile("MT0012.A0318", "D", root), { found: false, ambiguous: true });
});
