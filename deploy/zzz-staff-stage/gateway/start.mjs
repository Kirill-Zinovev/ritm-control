import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, createHmac, randomUUID, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import { createSecureContext } from "node:tls";
import { hostname, networkInterfaces } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { startStaffRuntime } from "../runtime/staff-runtime.mjs";
import { createStaffFrontend, returnsScannerHandler, staffHandler, versionedClientAssets } from "./proxy.mjs";
import { isCityAtlasRequest, startCityAtlas } from "./city-atlas-service.mjs";

const stageIp = "192.168.0.35";
const ports = { main: 8671, assembly: 8672, printing: 8673 };
const names = { main: "Главный РИТМ", assembly: "РИТМ Сборка", printing: "РИТМ Печать" };
const receiptFolders = [
  String.raw`\\Zzz\проекты\не трогать\RITM\check-local-20261130\staff`,
  String.raw`\\Zzz\проекты\RITM\check-local-20261130\staff`,
];

async function json(file) {
  return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

async function loadScannerTls(stageRoot) {
  const folder = path.join(stageRoot, "returns-tls");
  try { assert.equal(path.relative(folder, await realpath(folder)), ""); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const [pfx, password, certificate] = await Promise.all([
    readFile(path.join(folder, "server.pfx")), readFile(path.join(folder, "server-key.txt"), "utf8"),
    readFile(path.join(folder, "returns-ca.cer")),
  ]);
  const ca = new X509Certificate(certificate);
  assert(ca.ca && Date.parse(ca.validTo) > Date.now(), "Сертификат сканера не подтверждён.");
  const tls = { pfx, passphrase: password.trim(), minVersion: "TLSv1.2" };
  createSecureContext(tls);
  return { tls, certificate, origin: `https://${stageIp}:${ports.main}` };
}

function openOfficeEnvelope(envelope) {
  if (!envelope) return undefined;
  assert.ok(typeof envelope === "string" && envelope.length <= 8192 && /^[A-Za-z0-9+/]+={0,2}$/u.test(envelope));
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $certificate = Get-Item -LiteralPath 'Cert:\\CurrentUser\\My\\3D7E15557BFF174789DAD70B3F43F6876690D4ED'
    try {
      if (!$certificate.HasPrivateKey) { throw 'Private certificate required.' }
      $cms = New-Object Security.Cryptography.Pkcs.EnvelopedCms
      $cms.Decode([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))
      $cms.Decrypt([Security.Cryptography.X509Certificates.X509Certificate2Collection]::new($certificate))
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      [Console]::Out.Write([Text.Encoding]::UTF8.GetString($cms.ContentInfo.Content))
    } finally { $certificate.Dispose() }
  `;
  const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const opened = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", command], {
    input: envelope, encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 8192,
  });
  if (opened.status !== 0 || !opened.stdout) throw new Error("Не удалось открыть защищённую настройку выпуска.");
  return opened.stdout;
}

function openDesignerPin(envelope) {
  const contents = openOfficeEnvelope(envelope);
  if (contents === undefined) return undefined;
  const match = /^ritm-layout-designer-pin:v1:(\d{4})$/u.exec(contents);
  if (!match) throw new Error("Не удалось открыть настройку PIN дизайнера.");
  return match[1];
}

function openReviewerBootstrap(envelope) {
  const contents = openOfficeEnvelope(envelope);
  if (contents === undefined) return undefined;
  const match = /^ritm-printing-reviewer-bootstrap:v1:(\d{4})$/u.exec(contents);
  if (!match) throw new Error("Не удалось открыть настройку PIN проверяющего.");
  return match[1];
}

function openLayoutApprovalRecipients(envelope) {
  const contents = openOfficeEnvelope(envelope);
  if (contents === undefined) return undefined;
  const prefix = "ritm-layout-approval-recipients:v1:";
  assert.ok(contents.startsWith(prefix) && contents.length <= 2048);
  return contents.slice(prefix.length);
}

async function stopServer(server) {
  if (!server.listening) return;
  const drained = new Promise(resolve => server.close(resolve));
  const timeout = setTimeout(() => server.closeAllConnections(), 15_000);
  try { await drained; } finally { clearTimeout(timeout); }
}

async function confirmManagerLink(runtime,token) {
  const base = "https://zzz:8672";
  const login = await runtime.dispatch("assembly",new Request(base+"/api/access/manager/link",{
    method:"POST",headers:{origin:base,"content-type":"application/json"},body:JSON.stringify({token}),
  }));
  const cookie = login.headers.getSetCookie().find(line=>line.startsWith("__Host-av2-manager-link="))?.split(";")[0];
  if (!login.ok || !cookie) return null;
  const session = await runtime.dispatch("assembly",new Request(base+"/api/access",{headers:{cookie}}));
  return session.ok && (await session.json()).role === "manager" ? cookie : null;
}

async function checkCatalogPhotos(runtime,cookie,targets) {
  if (!targets.length) return undefined;
  const base = "https://zzz:8672";
  const results = cookie ? await Promise.allSettled(targets.map(async target => {
    const get = route => runtime.dispatch("assembly",new Request(base+route,{headers:{cookie}}));
    const entry = await get("/api/catalog/entry?"+new URLSearchParams(target));
    if (!entry.ok) return false;
    const {sku,market,store,thumbnailUrl} = await entry.json();
    if (sku !== target.sku || market !== target.market || String(store) !== target.store ||
        !/^\/api\/catalog\/media\?sha256=[a-f0-9]{64}$/.test(thumbnailUrl || "")) return false;
    const photo = await get(thumbnailUrl);
    return photo.ok && /^image\//.test(photo.headers.get("content-type") || "") &&
      (await photo.arrayBuffer()).byteLength > 0;
  })) : [];
  return {expected:targets.length,verified:results.filter(r=>r.status==="fulfilled" && r.value).length};
}

async function saveAssemblyLinks(stageRoot,collectorToken,managerToken) {
  const location = path.join(stageRoot,"Ссылки-Сборки.txt");
  const temp = path.join(stageRoot,".assembly-links-"+randomUUID()+".tmp");
  await writeFile(temp,"\uFEFFСборщики\r\nhttps://zzz:8672/#access="+collectorToken+
    "\r\n\r\nМенеджеры и справочник\r\nhttps://zzz:8672/?view=catalog#manager-access="+managerToken+"\r\n",{flag:"wx",mode:0o600});
  await rename(temp,location);
}

async function recordStartup(stageRoot,runtime,manifestSha256,mainVersion,printingVersion,assemblyVersion,assemblyManagerLink,assemblyLinksSaved,catalogPhotos,catalogRouteReplay,importedCatalogRepair) {
  const sync = await runtime.sync();
  const printing = sync.printing.status === "fulfilled" ? sync.printing.value : {};
  const printVerified = result => result?.status === "fulfilled" && result.value.deferred === false;
  const imported = await runtime.importStatus().catch(() => ({ verified: false }));
  const assemblyArchive = await runtime.assemblyArchiveStatus().catch(() => ({ verified:false }));
  const started = {
    host:"ZZZ", type:"isolated-staff-rehearsal", checkedAt:new Date().toISOString(), manifestSha256, mainVersion, printingVersion, assemblyVersion,
    catalogPhotoCache:runtime.photoCacheInfo, catalogPhotos, imported, assemblyArchive, catalogRouteReplay, importedCatalogRepair,
    layoutApprovalRecipients:runtime.layoutApprovalRecipients,
    checks:{mainLogin:true,assemblyAccess:true,printingAccess:true,ownerPinConfigured:runtime.ownerPinConfigured,
      cutterConfigured:runtime.cutterConfigured,layoutDesignerConfigured:runtime.designerPinConfigured,
      printingReviewerConfigured:runtime.reviewerConfigured,
      assemblyFeed:sync.assembly.status === "fulfilled" && ["synced","already"].includes(sync.assembly.value.status),
      assemblyWorkDelivery:sync.delivery.status === "fulfilled" && sync.delivery.value.ok === true,
      ...(assemblyVersion !== "baseline" && {assemblyManagerLink,assemblyLinksSaved}),
      returnsScannerHttps:Boolean(runtime.returnsScannerOrigin), boxFeed:printVerified(printing.box),
      rollFeed:printVerified(printing.roll),
      ...(printingVersion !== "baseline" && { stockBoxFeed:printVerified(printing.stocks?.box),
        stockRollFeed:printVerified(printing.stocks?.roll) })},
  };
  const data = JSON.stringify(started,null,2);
  const file = "last-start-ZZZ.json";
  const save = async dir => {
    const temp = path.join(dir,".staff-status-" + randomUUID() + ".tmp");
    await writeFile(temp,data,{flag:"wx"});
    try { await rename(temp,path.join(dir,file)); }
    catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  };
  await save(stageRoot);
  let mirrored = false;
  for (const folder of receiptFolders) {
    try {
      await save(folder);
      mirrored = true;
      break;
    } catch { /* The other recognized package path may still be in use. */ }
  }
  if (!mirrored) console.log("Отчёт запуска сохранён в закрытой папке стенда. Общая папка для отчёта недоступна.");
  if (!started.checks.assemblyFeed || !started.checks.assemblyWorkDelivery || !started.checks.boxFeed || !started.checks.rollFeed) {
    console.log("Один из обменов ещё не подтверждён. Подробности есть в отчёте запуска.");
  }
  if (assemblyArchive?.stillActive || assemblyArchive?.verified === false) {
    console.log("Архив Сборки ещё не полностью сверён. Проверьте отчёт запуска.");
  }
  if (printingVersion !== "baseline" && (!started.checks.stockBoxFeed || !started.checks.stockRollFeed)) {
    console.log("Одна из очередей запасов ещё не подтверждена. Подробности есть в отчёте запуска.");
  }
}

async function serve([stageRoot, kit, packageRoot, mainVersion = "baseline"]) {
  assert.equal(hostname().split(".")[0].toUpperCase(), "ZZZ", "Этот запуск предназначен для ZZZ.");
  const profile = process.env.LOCALAPPDATA;
  assert.ok(profile && path.isAbsolute(profile), "Нужен профиль Windows, под которым работает офисный РИТМ.");
  const root = path.join(profile,"RITM-ZZZ");
  const expected = path.join(root,"staff-stage-20261130","current");
  assert.equal(path.relative(expected,await realpath(stageRoot)), "", "Выберите подготовленную копию стенда.");
  assert.equal(path.relative("D:\\RITM\\pilot-20261124\\kit", await realpath(kit)), "", "Не найден установленный комплект на ZZZ.");
  assert.equal(path.relative(await realpath(packageRoot), await realpath(fileURLToPath(new URL("../",import.meta.url)))), "");
  const manifestBytes = await readFile(path.join(packageRoot,"staff-release.json"));
  const release = JSON.parse(manifestBytes.toString("utf8").replace(/^\uFEFF/, ""));
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const replayInput = process.env.RITM_LOCAL_CATALOG_REPLAY;
  delete process.env.RITM_LOCAL_CATALOG_REPLAY;
  const importedRepairRequested = process.env.RITM_LOCAL_IMPORTED_ROUTE_REPAIR === "AD0003.A6031";
  delete process.env.RITM_LOCAL_IMPORTED_ROUTE_REPAIR;
  const photoTargets = release.catalogPhotoChecks ?? [];
  assert.ok(Array.isArray(photoTargets) && photoTargets.length <= 10 && photoTargets.every(target =>
    typeof target?.sku === "string" && /^[a-z0-9._()-]{1,120}$/i.test(target.sku) &&
    ["WB","OZON"].includes(target.market) && /^[1-9]\d{0,2}$/.test(target.store)),
  "Некорректный список проверки фото Сборки.");
  const stockSeed = release.stockSeed ? await readFile(path.join(packageRoot,"stock-seed.json"), "utf8") : undefined;
  const printingVersion = release.printing?.sha256 ?? "baseline";
  const assemblyVersion = release.assembly?.sha256 ?? "baseline";
  if (printingVersion !== "baseline") assert.match(printingVersion, /^[a-f0-9]{64}$/);
  if (assemblyVersion !== "baseline") assert.match(assemblyVersion, /^[a-f0-9]{64}$/);
  if (mainVersion !== "baseline") {
    assert.match(mainVersion, /^[a-f0-9]{64}$/);
    assert.equal(mainVersion, release.main?.sha256, "Не совпала версия главного РИТМа.");
  }
  assert.ok(Object.values(networkInterfaces()).flat().some(n => n.address === stageIp), "Офисный адрес ZZZ недоступен.");
  const office = path.join(root,"office-20261124");
  const [officeConfig, service, cutter, pfx, passphrase] = await Promise.all([
    json(path.join(office,"native-access","access.json")), json(path.join(stageRoot,"service.json")),
    release.cutterEmployee === undefined && json(path.join(office,"printing-v30","cutter.json"))
      .catch(err => {if (err.code !== "ENOENT") throw err; return null;}),
    readFile(path.join(office,"tls","server.pfx")), readFile(path.join(office,"tls","server-key.txt"),"utf8"),
  ]);
  const servers = [];
  const assemblyManagerToken = assemblyVersion === "baseline" ? undefined :
    createHmac("sha256",service.assembly).update("zzz-staff-assembly-manager-link:v1").digest("hex");
  const versionedAssets = {
    main: versionedClientAssets(mainVersion !== "baseline" ? release.main : undefined),
    assembly: versionedClientAssets(assemblyManagerToken ? release.assembly : undefined),
    printing: versionedClientAssets(release.printing, "printing-app/client"),
  };
  const officeTls = { pfx, passphrase: passphrase.trim(), minVersion: "TLSv1.2" };
  const scanner = await loadScannerTls(stageRoot).catch(() => {
    console.warn("Не удалось подтвердить сертификат сканера возвратов.");
  });
  const legacyContext = scanner && createSecureContext(officeTls);
  const frontends = new Map();
  let runtime, cityAtlas, ready = false, resolveStop;
  const stopped = new Promise(resolve => {resolveStop = resolve;});
  process.once("SIGINT",resolveStop);
  process.once("SIGTERM",resolveStop);
  try {
    if (release.staffFrontend?.publicKeyDer) {
      const settings = await json(path.join(path.dirname(stageRoot), "autostart", "settings.json")).catch(() => null);
      const programSource = settings?.packageRoot;
      await Promise.all(Object.keys(ports).map(async app => {
        if (!release[app]?.sha256) return;
        try {
          const frontend = await createStaffFrontend({
            app, release: release[app],
            clientRoot: app === "printing"
              ? path.join(packageRoot, "printing", "printing-app", "client") : path.join(packageRoot, app, "client"),
            publicKeyDer: release.staffFrontend.publicKeyDer,
            publicationFile: typeof programSource === "string" && path.isAbsolute(programSource)
              ? path.join(programSource, "frontend-releases", app, "current.json") : undefined,
            cacheRoot: path.join(stageRoot, "frontend-releases", app, release[app].sha256),
            onInvalid: () => console.warn("Пакет фонового обновления " + names[app] + " отклонён."),
          });
          frontends.set(app, frontend);
        } catch {
          console.warn("Фоновое обновление интерфейса " + names[app] + " недоступно. Работает комплект из штатного выпуска.");
        }
      }));
    }
    for (const [app, port] of Object.entries(ports)) {
      const handler = staffHandler({app,origin:`https://zzz:${port}`,versionedAssets:versionedAssets[app],staffFrontend:frontends.get(app),
        dispatch:(...args) => runtime.dispatch(...args)});
      const mobile = app === "main" && scanner ? returnsScannerHandler({ origin: scanner.origin,
        versionedAssets: versionedAssets.main, dispatch: (...args) => runtime.dispatch(...args) }) : null;
      // IP clients omit SNI and receive the scanner certificate. Existing named
      // RITM links continue to receive the original zzz certificate.
      const tls = mobile ? { ...scanner.tls, SNICallback: (_name, callback) => callback(null, legacyContext) } : officeTls;
      const listener = createServer({...tls,headersTimeout:20_000,requestTimeout:90_000}, (req,res) => {
        if (ready) {
          if (app === "main" && cityAtlas && isCityAtlasRequest(req)) return cityAtlas.handle(req, res);
          const serveRequest = mobile && req.headers.host === `${stageIp}:${port}` ? mobile : handler;
          return runtime.withHttpRequest(serveRequest,serveRequest === handler ? app : undefined)(req,res);
        }
        res.writeHead(503,{"content-type":"application/json; charset=utf-8","retry-after":"5","cache-control":"no-store"});
        res.end(JSON.stringify({ok:false,message:"Запускаем проверочную копию РИТМа."}));
      });
      servers.push(listener);
      const bound = once(listener,"listening");
      listener.listen({host:stageIp,port,exclusive:true});
      await bound;
      listener.on("error",resolveStop);
    }
    const ownerPinKey = process.env.RITM_OWNER_PIN_KEY;
    delete process.env.RITM_OWNER_PIN_KEY;
    let layoutDesignerPin;
    try { layoutDesignerPin = openDesignerPin(release.layoutDesignerPinEnvelope); }
    catch { console.warn("Не удалось открыть настройку PIN дизайнера. Проверьте конфигурацию выпуска."); }
    let printingReviewerBootstrap;
    try { printingReviewerBootstrap = openReviewerBootstrap(release.printingReviewerPinEnvelope); }
    catch { console.warn("Не удалось открыть настройку PIN проверяющего. Проверьте конфигурацию выпуска."); }
    let layoutApprovalRecipientNames;
    try { layoutApprovalRecipientNames = openLayoutApprovalRecipients(release.layoutApprovalRecipientsEnvelope); }
    catch { console.warn("Не удалось открыть список получателей готовых макетов."); }
    // Opt in only with a locally provisioned verification key. No signing key on the server.
    const backendRoot = path.join(stageRoot, "backend");
    const publicKeyDer = await readFile(path.join(backendRoot,"public-key.txt"), "utf8")
      .then(value => value.trim()).catch(error => { if (error.code !== "ENOENT") throw error; });
    const hotUpdate = publicKeyDer ? {
      publicKeyDer, releaseRoot:path.join(backendRoot,"releases"), pointerRoot:path.join(backendRoot,"publication"),
      cacheRoot:path.join(backendRoot,"verified"),
      initialVersions:{main:mainVersion,assembly:assemblyVersion,printing:printingVersion},
      onResult:result => console.info("ritm-backend",JSON.stringify(result))
    } : undefined;
    runtime = await startStaffRuntime({stageRoot,kit,hotUpdate,programRoot:path.join(stageRoot,"program"),officeConfig, layoutDesignerPin,
      plannerTokenHash:release.plannerTokenHash,
      layoutApprovalRecipientNames, printingReviewerBootstrap,
      retiredAssemblyShipmentIds:release.retiredAssemblyShipmentIds,
      assemblyReleaseRoot:assemblyManagerToken ? path.join(packageRoot,"assembly") : undefined,assemblyManagerToken,
      mainProgramRoot:mainVersion === "baseline" ? undefined : path.join(packageRoot,"main"),
      printingReleaseRoot:printingVersion === "baseline" ? undefined : path.join(packageRoot,"printing"), stockSeed,
      cutterEmployee:release.cutterEmployee ?? cutter?.employee,keys:service,activatedAt:service.activatedAt,ownerPinKey,
      returnsScannerOrigin: scanner?.origin, returnsScannerCertificate: scanner?.certificate});
    layoutDesignerPin = undefined;
    printingReviewerBootstrap = undefined;
    layoutApprovalRecipientNames = undefined;
    const routes = {main:"/api/runtime", printing:"/api/printing-access", assembly:"/api/access"};
    for (const [app,route] of Object.entries(routes)) {
      const response = await runtime.dispatch(app,new Request(`https://zzz:${ports[app]}${route}`));
      assert.ok(response.ok && response.headers.get("content-type")?.includes("application/json"), "Не удалось открыть штатный вход: " + names[app]);
      const state = await response.json();
      if (app === "main") assert.ok(state.mode === "cloud" && state.authorized === false, "Проверьте штатный вход главного РИТМа.");
    }
    const managerCookie = assemblyManagerToken ? await confirmManagerLink(runtime,assemblyManagerToken).catch(()=>null) : null;
    const assemblyManagerLink = Boolean(managerCookie);
    let assemblyLinksSaved = false;
    if (assemblyManagerLink) {
      try {
        await saveAssemblyLinks(stageRoot,officeConfig.collectorToken,assemblyManagerToken);
        assemblyLinksSaved = true;
      } catch { console.log("Не удалось сохранить рабочие ссылки в закрытой папке Сборки."); }
    }
    const catalogPhotos = assemblyManagerToken ? await checkCatalogPhotos(runtime,managerCookie,photoTargets) : undefined;
    let catalogRouteReplay;
    if (replayInput) {
      try {
        assert.ok(Buffer.byteLength(replayInput) <= 4096);
        await runtime.sync();
        catalogRouteReplay = await runtime.replayCatalogRoute(JSON.parse(replayInput));
      } catch {
        catalogRouteReplay = { status: "replay-check-failed" };
      }
    }
    let importedCatalogRepair;
    if (importedRepairRequested) {
      try {
        await runtime.sync();
        importedCatalogRepair = await runtime.repairImportedCatalogRoute();
      } catch {
        importedCatalogRepair = { status: "repair-check-failed" };
      }
      if (importedCatalogRepair.assemblyUpdated === true) {
        console.log("AD0003.A6031: перенос 18 шт. в Бокс подтверждён.");
      } else {
        console.log("AD0003.A6031: перенос ещё не подтверждён. Итог записан в отчёт запуска.");
      }
    }
    ready = true;
    cityAtlas = await startCityAtlas({ directory: path.join(path.dirname(stageRoot), "city-atlas") }).catch(() => {
      console.warn("Факты о городах временно недоступны. Работает сохранённая подборка.");
    });
    await recordStartup(stageRoot,runtime,manifestSha256,mainVersion,printingVersion,assemblyVersion,assemblyManagerLink,assemblyLinksSaved,catalogPhotos,catalogRouteReplay,importedCatalogRepair);
    console.log("Проверочный стенд запущен. Все операции сохраняются в отдельных копиях.");
    for (const [app,port] of Object.entries(ports)) console.log(`${names[app]}  https://zzz:${port}/`);
    if (!runtime.ownerPinConfigured) console.log("Вход владельца главного РИТМа требует исходного ключа проверки PIN. Менеджеры входят со своими данными из среза.");
    if (!runtime.cutterConfigured) console.log("Для входа резчика требуется сохранённое назначение сотрудника на ZZZ.");
    if (assemblyLinksSaved) console.log("Рабочие ссылки Сборки сохранены в закрытом профиле: "+path.join(stageRoot,"Ссылки-Сборки.txt"));
    if (assemblyManagerToken && !assemblyManagerLink) console.log("Вход менеджера по ссылке ещё не подтверждён. Подробности есть в отчёте запуска.");
    if (catalogPhotos) console.log("Фото справочника проверены: "+catalogPhotos.verified+" из "+catalogPhotos.expected+".");
    console.log("Для остановки проверочного стенда нажмите Ctrl+C.");
    const cause = await stopped;
    if (cause instanceof Error) throw cause;
  } finally {
    ready = false;
    cityAtlas?.close();
    process.off("SIGINT",resolveStop);
    process.off("SIGTERM",resolveStop);
    await Promise.all(servers.map(stopServer));
    await Promise.all([...frontends.values()].map(frontend => frontend.close()));
    await runtime?.close();
  }
}

serve(process.argv.slice(2)).catch(error => {
  const messages = { EADDRINUSE:"Один из портов стенда 8671–8673 уже занят.", ENOENT:"Не найден компонент стенда, файл штатного доступа или сертификат. Проверьте подготовку под рабочим профилем ZZZ.",
    EACCES:"Профиль Windows не имеет доступа к файлам стенда или адресу сервера." };
  // Native access files include PINs. Parse errors must never echo their input.
  console.error(messages[error.code] || (error instanceof SyntaxError ? "Повреждён один из файлов настроек." : error.message));
  process.exitCode = 1;
});
