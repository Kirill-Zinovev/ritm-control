import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { officeLayoutFile, officeLayoutFiles } from "../runtime/staff-runtime.mjs";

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

test("batch layout discovery keeps exact, generic and ambiguous matches separate", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "ritm-layout-batch-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "nested");
  await mkdir(folder);
  const explicit = "GI0001.A0018(CBI).cdr", variant = "GI0001.A0018(OZ)(D).CDR";
  const unsuffixed = "GI0001.A0020.cdr";
  await writeFile(path.join(root, explicit), "layout");
  await writeFile(path.join(folder, variant), "layout");
  await writeFile(path.join(folder, unsuffixed), "layout");
  await writeFile(path.join(root, "GI0001.A0020(D).cdr"), "");
  await writeFile(path.join(root, "GI0001.A0018(CP).cdr"), "layout");
  await writeFile(path.join(root, "GI0001.A0019(D).pdf"), "wrong file type");
  const targets = [
    { article: "GI0001.A0018", extension: "cbi" }, { article: "GI0001.A0018" },
    { article: "GI0001.A0018(OZ)" }, { article: "GI0001.A0019", extension: "D" },
    { article: "GI0001.A0020" }, { article: "../GI0001.A0020" },
    { article: "gi0001.a0018", extension: "CBI" },
  ];
  const result = await officeLayoutFiles(targets, root);
  assert.equal(result.length, targets.length);
  assert.equal(result[0].name, explicit);
  assert.equal(result[0].extension, "CBI");
  assert.deepEqual(result[1], { found: false, ambiguous: true });
  assert.equal(result[2].name, variant);
  assert.equal(result[2].extension, "D");
  assert.deepEqual(result[3], { found: false });
  assert.equal(result[4].name, unsuffixed);
  assert.equal(result[4].extension, "");
  assert.deepEqual(result[5], { found: false });
  assert.deepEqual(result[6], result[0]);
});

test("direct library read is shared, exact and never creates an intake copy", async t => {
  const base = await mkdtemp(path.join(await realpath(tmpdir()), "ritm-direct-"));
  t.after(() => rm(base, { recursive:true, force:true }));
  const intake = path.join(base,"intake"), library = path.join(base,"library");
  const folder = path.join(library,"AD0001","A0289");
  await mkdir(intake);
  await mkdir(folder,{recursive:true});
  const name = "AD0001.A0289(CBI).cdr";
  const original = path.join(folder,name);
  await writeFile(original,"original");
  const pair = { article:"AD0001.A0289", extension:"CBI" };
  const lookup = (...pairs) => officeLayoutFiles(pairs,intake,library);
  const hits = await lookup(pair, {...pair,article:"ad0001.a0289(OZ)"}, {...pair,extension:"X"},
    {...pair,extension:""}, {...pair,article:"../AD0001.A0289"});
  assert.deepEqual(hits.map(item=>item.path),[original,original,undefined,undefined,undefined]);
  assert.deepEqual(await officeLayoutFile(pair.article,pair.extension,intake),{found:false});
  await writeFile(original,"");
  assert.equal((await lookup(pair))[0].found,false);
  await writeFile(original,"original");
  await writeFile(path.join(intake,name),"designer");
  assert.equal((await lookup(pair))[0].path,path.join(intake,name));
  await mkdir(path.join(intake,"second"));
  await writeFile(path.join(intake,"second",name),"duplicate");
  assert.equal((await lookup(pair))[0].ambiguous,true);
});
