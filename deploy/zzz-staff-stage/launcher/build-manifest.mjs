import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const paths = ['gateway/proxy.mjs', 'gateway/start.mjs', 'runtime/staff-runtime.mjs', 'runtime/staff-media.mjs'];
const files = await Promise.all(paths.map(async relative => ({ path: relative,
  sha256: createHash('sha256').update(await readFile(path.join(root, relative))).digest('hex'),
})));
const temp = path.join(root, '.staff-release-' + randomUUID() + '.tmp');
try {
  const payload = JSON.stringify({ format: 1, files }, null, 2) + '\n';
  await writeFile(temp, payload, { flag: 'wx' });
  await rename(temp, path.join(root, 'staff-release.json'));
  console.log(createHash('sha256').update(payload).digest('hex'));
} finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
