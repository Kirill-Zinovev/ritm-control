import { createHash, createPublicKey, pbkdf2Sync, randomBytes, randomUUID, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, open, readdir, realpath, rename } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

// This offline issuer approved one particular Sites owner and one rehearsal.
const issuerSpki = "MCowBQYDK2VwAyEAGsyk/SgwWzrtiVUD4gHvDevecJ0+LFiFh4Vs/CgFvIM=";
const stage = "staff-stage-20261130";
const host = "ZZZ";
const table = "ritm_stage_owner_recovery";
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = s => createHash("sha256").update(s).digest("hex");
const credential = row => sha(JSON.stringify([row.owner_id, row.username, row.pin_salt, row.pin_hash]));
const used = 3;

class Stop extends Error {}
function need(ok, message) { if (!ok) throw new Stop(message); }

function keys(value, expected) {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function parseGrant(envelope, publicKey) {
  need(keys(envelope, ["payload", "signature"]), "Некорректный файл разрешения.");
  const bytes = Buffer.from(envelope.payload, "base64url");
  const signature = Buffer.from(envelope.signature, "base64url");
  need(bytes.toString("base64url") === envelope.payload && signature.toString("base64url") === envelope.signature &&
    signature.length === 64, "Повреждённое разрешение.");
  need(verify(null, bytes, publicKey, signature), "Подпись разрешения не подтверждена.");
  const grant = JSON.parse(bytes.toString("utf8"));
  need(keys(grant, ["purpose","host","stage","requestId","ownerSha256","usernameSha256","issuedAt","expiresAt"]) &&
    grant.purpose === "ritm-stage-owner-recovery-v1" && grant.host === host && grant.stage === stage &&
    uuid.test(grant.requestId) && hex.test(grant.ownerSha256) && hex.test(grant.usernameSha256),
  "Разрешение не предназначено для этого стенда.");
  validTime(grant);
  return grant;
}

function validTime(grant) {
  const now = Date.now();
  need(Number.isSafeInteger(grant.issuedAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.issuedAt <= now && now < grant.expiresAt && grant.expiresAt - grant.issuedAt <= 48 * 3600000,
  "Разрешение ещё не действует или уже истекло.");
}

async function readGrant(file) {
  need(path.isAbsolute(file), "Нужен абсолютный путь к разрешению.");
  const fd = await open(file, "r");
  try {
    const st = await fd.stat();
    need(st.isFile() && st.size > 0 && st.size <= 8192, "Некорректный файл разрешения.");
    return JSON.parse((await fd.readFile("utf8")).replace(/^\uFEFF/, ""));
  } finally { await fd.close(); }
}

async function secrets(mode) {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    need(size <= 2048, "Некорректные параметры восстановления.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, ""));
}

function validateInput(input, mode) {
  need(keys(input, mode === "active" ? ["key"] : ["pin","key"]) && typeof input.key === "string" &&
    /^[A-Za-z0-9+/_=-]{32,160}$/.test(input.key), "Некорректный локальный служебный ключ.");
  if (mode === "apply") {
    need(typeof input.pin === "string" && /^\d{4}$/.test(input.pin) && !/^(\d)\1{3}$/.test(input.pin) &&
      !"0123456789012".includes(input.pin) && !"9876543210987".includes(input.pin),
    "Введите четыре цифры без простого повтора или последовательности.");
  }
}

// lstat catches ordinary symlinks and hard links. GetAttributes also covers
// Windows reparse points which do not appear as links in Node.
function checkWindows(current, files, requireAdmin) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($env:RITM_RECOVERY_ADMIN -eq 'yes' -and -not ([Security.Principal.WindowsPrincipal]::new($user)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 }
    $root = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    if ([IO.Path]::Combine($root,'RITM-ZZZ','staff-stage-20261130','current') -ine $env:RITM_RECOVERY_ROOT) { exit 1 }
    $allowed = @($user.User.Value,'S-1-5-18','S-1-5-32-544')
    foreach ($item in @($env:RITM_RECOVERY_FILES | ConvertFrom-Json)) {
      $p = $item
      while ($p) {
        if ([IO.File]::Exists($p) -or [IO.Directory]::Exists($p)) {
          if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
          if ($p -ieq $env:RITM_RECOVERY_ROOT -or $p.StartsWith($env:RITM_RECOVERY_ROOT + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) {
            $acl = Get-Acl -LiteralPath $p
            if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { exit 1 }
            foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
              if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
            }
          }
        }
        $p = [IO.Path]::GetDirectoryName($p)
      }
    }`;
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(ps, ["-NoProfile","-NonInteractive","-Command",script], {windowsHide:true, timeout:20000, stdio:"ignore",
    env:{...process.env,RITM_RECOVERY_ROOT:current,RITM_RECOVERY_FILES:JSON.stringify(files),RITM_RECOVERY_ADMIN:requireAdmin ? "yes" : "no"}});
}

async function findDatabase(current, admin) {
  need(process.platform === "win32" && hostname().split(".")[0].toUpperCase() === host,
    "Откройте настройку в офисном профиле Windows на ZZZ.");
  need(path.isAbsolute(current) && /^[a-z]:\\/i.test(current) &&
    path.normalize(current) === current && !path.relative(current, await realpath(current)), "Неверная папка стенда.");
  const folder = path.join(current, "ritm", "d1", "miniflare-D1DatabaseObject");
  checkWindows(current, [folder], admin);
  const entries = (await readdir(folder)).filter(n => /^[a-f0-9]{64}\.sqlite$/.test(n));
  need(entries.length === 1, "Не удалось однозначно определить основную базу стенда.");
  const file = path.join(folder, entries[0]);
  const files = [file, ...["-wal","-shm","-journal"].map(s => file + s)];
  for (const entry of files) {
    try {
      const stat = await lstat(entry);
      need(stat.isFile() && stat.nlink === 1 && !path.relative(entry, await realpath(entry)), "Неверный файл базы стенда.");
    } catch (err) { if (entry === file || err.code !== "ENOENT") throw err; }
  }
  checkWindows(current, files, admin);
  return file;
}

function owner(db, grant) {
  const rows = db.prepare("SELECT owner_id,username,pin_salt,pin_hash FROM ritm_owner_pin_credentials LIMIT 2").all();
  need(rows.length === 1, "Требуется одна существующая учётная запись владельца.");
  const [row] = rows;
  if (grant) need(sha(row.owner_id) === grant.ownerSha256 &&
    sha(row.username.normalize("NFKC").trim().toLocaleLowerCase("ru-RU")) === grant.usernameSha256,
  "Разрешение выдано другой учётной записи.");
  return row;
}

function hasReceipts(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

function grantUsed(db, grant) {
  return hasReceipts(db) && Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE request_id=?`).get(grant.requestId));
}

async function snapshot(current, file, expected) {
  const folder = path.join(current, "owner-access-backups");
  checkWindows(current, [folder], true);
  await mkdir(folder, {recursive:true});
  const attempt = path.join(folder, randomUUID());
  await mkdir(attempt);
  const final = path.join(attempt, "main.sqlite");
  const pending = final + ".pending";
  await writeVerifiedBackup(file, pending, expected);
  checkWindows(current, [pending], true);
  await rename(pending, final);
}

export async function writeVerifiedBackup(file, pending, expected) {
  const reserve = await open(pending, "wx", 0o600);
  await reserve.close();
  const read = new DatabaseSync(file, {readOnly:true});
  try { await backup(read,pending); } finally { read.close(); }
  const copy = new DatabaseSync(pending, {readOnly:true});
  try {
    need(copy.prepare("PRAGMA quick_check").get()?.quick_check === "ok" &&
      credential(owner(copy)) === expected, "Не удалось проверить резервную копию базы.");
  } finally { copy.close(); }
}

async function run() {
  const [mode, current, approval, ...extra] = process.argv.slice(2);
  need(["check","apply","active"].includes(mode) && typeof current === "string" && extra.length === 0 &&
    (mode === "active" ? approval === undefined : typeof approval === "string"), "Неверные параметры команды.");
  const file = await findDatabase(current, mode !== "active");
  const envelope = mode === "active" ? null : await readGrant(approval);
  const input = mode === "check" ? null : await secrets(mode);
  const db = new DatabaseSync(file, {readOnly:mode !== "apply"});
  try {
    const issuer = createPublicKey({key: Buffer.from(issuerSpki, "base64"), format: "der", type: "spki"});
    return await recoverVerified(db, mode, envelope, input, issuer, fingerprint => snapshot(current,file,fingerprint));
  } finally { db.close(); }
}

// A database connection and the issuer are supplied by the trusted caller.
// The installed command always obtains both from its server configuration.
export async function recoverVerified(db, mode, envelope, input, issuer, backupOwner) {
  need(["active","check","apply"].includes(mode), "Неверные параметры команды.");
  const grant = mode === "active" ? null : parseGrant(envelope, issuer);
  if (mode !== "check") validateInput(input, mode);
  try {
    if (mode === "apply") db.exec("BEGIN IMMEDIATE");
    const row = owner(db,grant);
    if (mode === "active") {
      const ok = hasReceipts(db) && db.prepare(`SELECT 1 FROM ${table} WHERE credential=? AND key_sha256=?`)
        .get(credential(row), sha(input.key));
      return ok ? 0 : used;
    }
    if (grantUsed(db,grant)) return used;
    if (mode === "check") return 0;
    await backupOwner(credential(row));
    const salt = randomBytes(16);
    const hash = pbkdf2Sync(input.key + ":" + input.pin, salt, 100000, 32, "sha256");
    validTime(grant);
    const changes = db.prepare(`UPDATE ritm_owner_pin_credentials SET pin_salt=?,pin_hash=?,attempt_window_started_at=0,attempt_count=0
      WHERE owner_id=? AND username=? AND pin_salt=? AND pin_hash=?`).run(salt.toString("base64url"),
      hash.toString("base64url"),row.owner_id,row.username,row.pin_salt,row.pin_hash);
    need(changes.changes === 1, "Учётная запись изменилась. Восстановление остановлено.");
    db.prepare("DELETE FROM ritm_owner_pin_sessions WHERE owner_id=?").run(row.owner_id);
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (request_id TEXT PRIMARY KEY NOT NULL,credential TEXT NOT NULL,
      key_sha256 TEXT NOT NULL,applied_at INTEGER NOT NULL)`);
    db.prepare(`INSERT INTO ${table} (request_id,credential,key_sha256,applied_at) VALUES(?,?,?,?)`)
      .run(grant.requestId,credential(owner(db,grant)),sha(input.key),Date.now());
    db.exec("COMMIT");
    return 0;
  } finally { if (mode === "apply" && db.isTransaction) db.exec("ROLLBACK"); }
}

if (process.argv[1] && !path.relative(path.resolve(process.argv[1]),fileURLToPath(import.meta.url))) try {
  process.exitCode = await run();
  if (process.exitCode === 0) console.log("OK");
  else console.error("Действие не требуется или разрешение уже использовано.");
} catch (error) {
  console.error(error instanceof Stop ? error.message : "Не удалось подтвердить или выполнить локальное восстановление.");
  process.exitCode = 1;
}
