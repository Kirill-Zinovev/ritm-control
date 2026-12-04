import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
  assert.equal(found.extension, "D");
  assert.equal(path.basename(found.path), name);
  assert.deepEqual(await officeLayoutFile("../MT0012.A0318", "D", root), { found: false });
  await writeFile(path.join(root, "MT0012.A0318(D).cdr"), "duplicate cdr");
  assert.deepEqual(await officeLayoutFile("MT0012.A0318", "D", root), { found: false, ambiguous: true });
});

test("discovery finds only one exact CDR for the whole article, including an optional suffix", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ritm-layout-discovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "дизайн");
  await mkdir(folder);
  await writeFile(path.join(folder, "GI0001.A00180(D).cdr"), "another article");
  await writeFile(path.join(folder, "GI0001.A0018(OZ)(D).cdr"), "another catalog variant");
  await writeFile(path.join(folder, "GI0001.A0018(D).pdf"), "pdf");
  await writeFile(path.join(folder, "GI0001.A0018(X).cdr"), "");
  assert.deepEqual(await officeLayoutFile("GI0001.A0018", "", root), { found: false });
  const variant = await officeLayoutFile("GI0001.A0018(OZ)", "", root);
  assert.equal(variant.name, "GI0001.A0018(OZ)(D).cdr");
  assert.equal(variant.extension, "D");
  const suffix = "gi0001.a0018(cbi).CDR";
  await writeFile(path.join(folder, suffix), "artwork");
  const found = await officeLayoutFile("gi0001.a0018", "", root);
  assert.equal(found.name, suffix);
  assert.equal(found.extension, "CBI");
  await writeFile(path.join(root, "GI0001.A0018.cdr"), "artwork with no suffix");
  assert.deepEqual(await officeLayoutFile("GI0001.A0018", "", root), { found: false, ambiguous: true });
  assert.equal((await officeLayoutFile("GI0001.A0018", "cbi", root)).name, suffix);
  const bare = "ЙК0001.А0019.CDR";
  await writeFile(path.join(root, bare), "artwork with no suffix");
  const unsuffixed = await officeLayoutFile("и\u0306к0001.а0019", "", root);
  assert.equal(unsuffixed.name, bare);
  assert.equal(unsuffixed.extension, "");
});

test("layout discovery does not follow a linked folder outside the layout share", async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), "ritm-layout-boundary-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, "layouts");
  const outside = path.join(fixture, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(path.join(outside, "GI0001.A0019(D).cdr"), "outside the layout share");
  await symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await officeLayoutFile("GI0001.A0019", "", root), { found: false });
  assert.deepEqual(await officeLayoutFile("GI0001.A0019", "D", root), { found: false });
});
