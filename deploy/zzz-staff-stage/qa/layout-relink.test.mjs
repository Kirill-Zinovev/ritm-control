import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { inspectLinks, relink, verifiedTargets } from "../runtime/layout-relink.mjs";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";

test("verified link changes only the path and rolls back an interrupted group", async t => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "layout-check-"));
  const db = new DatabaseSync(":memory:");
  t.after(async () => { db.close(); await rm(dir,{recursive:true,force:true}); });
  db.exec("CREATE TABLE ritm_layout_workflow(article TEXT,extension TEXT,status TEXT,revision INTEGER,roll_multiple INTEGER,file_path TEXT,comment TEXT,PRIMARY KEY(article,extension))");
  const intake = path.join(dir,"in");
  await mkdir(intake);
  const plan = [];
  for (const id of ["A0001","A0002"]) {
    const article = "AD0001."+id;
    const name = article+"(CP).cdr";
    await mkdir(path.join(dir,"AD0001",id),{recursive:true});
    await writeFile(path.join(dir,"AD0001",id,name),article);
    await writeFile(path.join(intake,name),article);
    plan.push({article, extension:"CP", multiple:10, hash:createHash("sha256").update(article).digest("hex")});
    db.prepare("INSERT INTO ritm_layout_workflow VALUES(?,'CP','approved',3,10,?,'keep')").run(article,path.join(intake,name));
  }
  const targets = await verifiedTargets(plan,intake,dir);
  const before = inspectLinks(db,targets);
  db.exec("CREATE TRIGGER stop BEFORE UPDATE ON ritm_layout_workflow WHEN old.article='AD0001.A0002' BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(()=>relink(db,targets,before),/stop/);
  assert.deepEqual(inspectLinks(db,targets),before);
  db.exec("DROP TRIGGER stop");
  assert.equal(relink(db,targets,before),2);
  assert.throws(()=>relink(db,targets,before),/record-changed/);
  const after = inspectLinks(db,targets);
  assert.equal(relink(db,targets,after),0);
  assert.deepEqual(after.map(r=>r.file_path),targets.map(t=>t.original));
  db.exec("UPDATE ritm_layout_workflow SET status='review'");
  assert.throws(()=>inspectLinks(db,targets),/approval-changed/);
  await writeFile(targets[0].copy,"changed");
  await assert.rejects(verifiedTargets(plan,intake,dir),/file-changed/);
  await rm(targets[0].copy);
  await writeFile(targets[0].original,"changed");
  await assert.rejects(verifiedTargets(plan,intake,dir),/file-changed/);
});
