import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const paths = ['gateway/proxy.mjs', 'gateway/start.mjs', 'runtime/staff-runtime.mjs', 'runtime/staff-media.mjs',
  'runtime/owner-recovery.mjs', 'runtime/current-supply.mjs',
  'gateway/city-atlas-service.mjs', 'gateway/city-atlas-update.mjs', 'gateway/city-atlas-seed.json'];
// The published seed is verified by the gateway manifest. Its durable history
// is subsequently maintained in the private ZZZ data folder.
await writeFile(path.join(root, 'gateway/city-atlas-seed.json'),
  await readFile(new URL('../../../src/cityAtlasData.json', import.meta.url)));
const returnsRuntime = ['runtime/returns.mjs', 'runtime/returns-catalog.mjs'];
const returnsModels = new Set(['client/returns-ocr/tessdata-best-int-v1/eng.traineddata.gz',
  'client/returns-ocr/tessdata-best-int-v1/rus.traineddata.gz']);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const { values } = parseArgs({ options: {
  main: { type: 'string' },
  printing: { type: 'string' },
  assembly: { type: 'string' },
  'cutter-employee': { type: 'string' },
} });
const manifestPath = path.join(root, 'staff-release.json');
const current = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
const cutterEmployee = values['cutter-employee']?.trim() ?? current?.cutterEmployee;
if (cutterEmployee !== undefined && (typeof cutterEmployee !== 'string' || !cutterEmployee.trim() ||
    cutterEmployee.length > 100 || /[\x00-\x1f\x7f]/.test(cutterEmployee))) {
  throw Error('Укажите имя сотрудника для журнала резчика.');
}

const printingFiles = [
  'printing-app/server/index.mjs', 'printing-app/migrations.json', 'printing-app/release.json',
  'office-printing-sync.mjs', 'office-print-inbox.mjs', 'office-stock-inbox.mjs', 'office-stock-schema.mjs',
];

async function packProgram(dist, client, entries, optionalAssets = new Set()) {
  const names = [...entries];
  const clientFolder = path.join(dist, client);
  if (!(await lstat(clientFolder)).isDirectory()) throw Error('Expected a built client folder.');
  for (const entry of await readdir(clientFolder, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const relative = path.relative(dist, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (!entry.isFile() || !relative.startsWith(client + '/') ||
        !(optionalAssets.has(relative) || /^(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:html|js|css|bin|json|mp4|png|svg|txt|vtt|webp|ico)$/i
          .test(relative.slice(client.length + 1)))) throw Error('Unexpected built asset: ' + relative);
    names.push(relative);
  }
  if (!names.includes(client + '/index.html') || names.length > 2000) throw Error('Incomplete or oversized client build.');
  const files = [];
  for (const name of names.sort()) {
    const file = path.join(dist, name);
    if (!(await lstat(file)).isFile()) throw Error('Expected regular file: ' + name);
    files.push({ path: name, sha256: sha(await readFile(file)) });
  }
  const dir = path.join(root, 'bundles');
  await mkdir(dir, { recursive: true });
  const archive = path.join(dir, '.prepare-' + randomUUID() + '.zip');
  try {
    execFileSync('tar.exe', ['-acf', archive, '-C', dist, ...names], { windowsHide: true, stdio: 'pipe' });
    const digest = sha(await readFile(archive));
    const finalPath = path.join(dir, digest + '.zip');
    // A rebuild may refer to an archive already in use by an earlier manifest.
    try {
      if (sha(await readFile(finalPath)) !== digest) throw Error('Existing archive digest mismatch.');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await rename(archive, finalPath);
    }
    return { sha256: digest, files };
  } finally { await unlink(archive).catch(err => { if (err.code !== 'ENOENT') throw err; }); }
}

async function packPrinting(dist) {
  const metadata = JSON.parse(await readFile(path.join(dist, 'printing-app/release.json'), 'utf8'));
  const knownReleases = [
    { version: 30, feature: 'stock-queues', commit: '7b9b1f6720017315ff07c405a26e9ef6ef4b04bf' },
    { version: 31, feature: 'local-supply-retirements', commit: 'e781b6228a1e1d99ad744c238177b6bad99ddb57' },
    { version: 32, feature: 'empty-stock-queues', commit: 'a676d44782de4308a99933a287dc7d143e1eaaa8' },
    { version: 33, feature: 'catalog-route-moves', commit: 'd81ea25e1a7de4c69bcf8413e81c81290202236b' },
    { version: 34, feature: 'warehouse-roll-groups', commit: '3eadbf4dfdbb3cd3a5e054b4e72e0e7024c31dfa' },
    { version: 35, feature: 'visible-roll-allocation-actions', commit: 'c2ac440956dc9df0af921bca8b79a9b4e24ae3ff' },
  ];
  if (metadata.workerCommit !== metadata.clientCommit || !knownReleases.some(release =>
    metadata.version === release.version && metadata.feature === release.feature && metadata.clientCommit === release.commit
  )) throw Error('Expected a verified printing release.');
  const entries = metadata.version >= 33 ? [...printingFiles, 'office-print-route.mjs'] : printingFiles;
  return packProgram(dist, 'printing-app/client', entries);
}
const availableReturnsRuntime = (await Promise.all(returnsRuntime.map(async name => {
  const stat = await lstat(path.join(root, name)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && !stat.isFile()) throw Error('Unexpected returns runtime file: ' + name);
  return stat ? name : null;
}))).filter(Boolean);
if (availableReturnsRuntime.length && availableReturnsRuntime.length !== returnsRuntime.length)
  throw Error('Incomplete returns runtime.');
const files = await Promise.all([...paths, ...availableReturnsRuntime].map(async relative => ({ path: relative,
  sha256: createHash('sha256').update(await readFile(path.join(root, relative))).digest('hex'),
})));
const temp = path.join(root, '.staff-release-' + randomUUID() + '.tmp');
try {
  const main = values.main ? await packProgram(path.resolve(values.main), 'client', ['server/index.js'], returnsModels) : current?.main;
  const printing = values.printing ? await packPrinting(path.resolve(values.printing)) : current?.printing;
  const assembly = values.assembly ? await packProgram(path.resolve(values.assembly), 'client', ['server/index.mjs']) : current?.assembly;
  const payload = JSON.stringify({ ...current, format: 1, files, main, printing, assembly, cutterEmployee }, null, 2) + '\n';
  await writeFile(temp, payload, { flag: 'wx' });
  await rename(temp, manifestPath);
  console.log(createHash('sha256').update(payload).digest('hex'));
} finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
