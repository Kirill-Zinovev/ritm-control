import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureAuthSchema, loginWithPin, resolvePrincipal } from "../../../worker/cloud/auth.js";
import { LocalD1 } from "../../../tests/helpers/d1-sqlite.mjs";
import { recoverVerified, writeVerifiedBackup } from "../runtime/owner-recovery.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const actor = "qa-owner", username = "demo-owner";
const {privateKey,publicKey} = generateKeyPairSync("ed25519");
const key = randomBytes(32).toString("hex");
const input = {key,pin:"5082"};
function grant(overrides = {}) {
  const now = Date.now();
  const bytes = Buffer.from(JSON.stringify({purpose:"ritm-stage-owner-recovery-v1",host:"ZZZ",stage:"staff-stage-20261130",
    requestId:randomUUID(),ownerSha256:sha(actor),usernameSha256:sha(username),issuedAt:now-1000,expiresAt:now+60000,...overrides}));
  return {payload:bytes.toString("base64url"),signature:sign(null,bytes,privateKey).toString("base64url")};
}
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"ritm-owner-fixture-"));
  const file = path.join(dir,"main.sqlite");
  const d1 = new LocalD1();
  d1.close();
  d1.db = new DatabaseSync(file);
  d1.db.exec("PRAGMA journal_mode=WAL");
  t.after(async () => { d1.close(); await rm(dir,{recursive:true,force:true}); });
  await ensureAuthSchema(d1);
  d1.db.prepare("INSERT INTO ritm_owner_pin_credentials(owner_id,username,pin_salt,pin_hash,attempt_count) VALUES(?,?,?,?,?)")
    .run(actor,username,"test-salt","test-verifier",3);
  d1.db.prepare("INSERT INTO ritm_owner_pin_sessions VALUES(?,?,?)").run("previous-session",actor,9999999999999);
  d1.db.prepare("INSERT INTO ritm_manager_users(id,username,display_name,pin_salt,pin_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
    .run("manager","first","Manager","salt","unchanged",1,1);
  return {d1,db:d1.db,file,dir,backupFile:path.join(dir,"backup.sqlite")};
}
test("approved existing owner is rebound after a verified backup, an ordinary PIN session works, manager stays intact and replay is blocked",async t => {
  const {db,d1,file,backupFile} = await fixture(t);
  const permit = grant(), backup = expected => writeVerifiedBackup(file,backupFile,expected);
  assert.equal(await recoverVerified(db,"check",permit,null,publicKey,backup),0);
  assert.equal(await recoverVerified(db,"active",null,{key},publicKey,backup),3);
  assert.equal(await recoverVerified(db,"apply",permit,input,publicKey,backup),0);
  assert.equal(await recoverVerified(db,"check",permit,null,publicKey,backup),3);
  assert.equal(await recoverVerified(db,"apply",permit,input,publicKey,backup),3);
  assert.equal(await recoverVerified(db,"active",null,{key},publicKey,backup),0);
  assert.equal(await recoverVerified(db,"active",null,{key:randomBytes(32).toString("hex")},publicKey,backup),3);
  const saved = new DatabaseSync(backupFile,{readOnly:true});
  try {
    assert.equal(saved.prepare("SELECT pin_hash FROM ritm_owner_pin_credentials").get().pin_hash,"test-verifier");
    assert.equal(saved.prepare("SELECT count(*) n FROM ritm_owner_pin_sessions").get().n,1);
  } finally { saved.close(); }
  assert.equal(db.prepare("SELECT pin_hash FROM ritm_manager_users").get().pin_hash,"unchanged");
  assert.equal(db.prepare("SELECT count(*) n FROM ritm_owner_pin_sessions").get().n,0);
  const bindings = {DB:d1,RITM_OWNER_PIN_KEY:key,RITM_OWNER_USER_IDS:actor};
  const response = await loginWithPin(new Request("https://ritm.test/api/auth/login",{method:"POST",
    headers:{"origin":"https://ritm.test","content-type":"application/json"},body:JSON.stringify({username,pin:input.pin})}), bindings);
  const request = new Request("https://ritm.test/api/runtime",{headers:{cookie:response.headers.get("set-cookie").split(";")[0]}});
  const session = await resolvePrincipal(request,bindings);
  assert.equal(session.id,actor);
  assert.equal(session.role,"owner");
  db.prepare("UPDATE ritm_owner_pin_credentials SET pin_hash=? WHERE owner_id=?").run("newer-value",actor);
  assert.equal(await recoverVerified(db,"active",null,{key},publicKey,backup),3);
});
test("wrong signature, stage, owner, login or period cannot recover an account; escaped identifiers do not match", async t => {
  const {db} = await fixture(t), now = Date.now(), wrongIssuer = generateKeyPairSync("ed25519").publicKey;
  const fail = () => assert.fail("Backup must not start");
  const permits = [grant({host:"OTHER"}),grant({ownerSha256:sha("other")}),grant({usernameSha256:sha("another")}),
    grant({stage:"production"}),grant({issuedAt:now-60000,expiresAt:now-1}),grant({issuedAt:now+60000}),
    grant({expiresAt:now+49*3600000}),grant({requestId:"../../outside"}),{...grant(),signature:grant().signature}];
  for (const p of permits) await assert.rejects(recoverVerified(db,"apply",p,input,publicKey,fail));
  await assert.rejects(recoverVerified(db,"apply",grant(),input,wrongIssuer,fail));
  for (const pin of ["1111","5678","9876","12","12345678"]) {
    await assert.rejects(recoverVerified(db,"apply",grant(),{key,pin},publicKey,fail));
  }
  assert.equal(db.prepare("SELECT pin_hash FROM ritm_owner_pin_credentials").get().pin_hash,"test-verifier");
});
test("backup failure and ambiguous owner leave the original access and all sessions intact",async t => {
  const {db,file,backupFile} = await fixture(t);
  const permit = grant();
  await assert.rejects(recoverVerified(db,"apply",permit,input,publicKey,()=>{throw new Error("backup failed");}));
  await assert.rejects(recoverVerified(db,"apply",permit,input,publicKey,()=>writeVerifiedBackup(file,backupFile,"wrong")));
  await assert.rejects(recoverVerified(db,"apply",permit,input,publicKey,v=>writeVerifiedBackup(file,backupFile,v)),{code:"EEXIST"});
  assert.equal(db.prepare("SELECT count(*) n FROM ritm_owner_pin_sessions").get().n,1);
  assert.equal(db.prepare("SELECT pin_hash FROM ritm_owner_pin_credentials").get().pin_hash,"test-verifier");
  assert.equal(await recoverVerified(db,"check",permit,null,publicKey),0);
  db.prepare("INSERT INTO ritm_owner_pin_credentials(owner_id,username,pin_salt,pin_hash) VALUES(?,?,?,?)")
    .run("second","second","s","h");
  await assert.rejects(recoverVerified(db,"check",permit,null,publicKey));
});
