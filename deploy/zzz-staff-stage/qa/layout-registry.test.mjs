import assert from "node:assert/strict";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { printingLayoutBindings } from "../runtime/staff-runtime.mjs";

test("реестр загружается из частного выпуска Печати и не требуется у прежних выпусков", async t => {
  const release = await mkdtemp(path.join(tmpdir(), "ritm-layouts-test-"));
  const folder = path.join(release, "printing-app");
  await mkdir(folder);
  const file = path.join(folder, "release.json");
  t.after(async () => { await unlink(file); await rmdir(folder); await rmdir(release); });
  assert.deepEqual(await printingLayoutBindings(), {});
  await writeFile(file, JSON.stringify({version:35}));
  assert.deepEqual(await printingLayoutBindings(release), {});

  const registry = {version:1, capturedAt:"2026-12-03T10:00:00.000Z", articles:["PT0001.A8480", "JD0053.A5582"]};
  await writeFile(file, JSON.stringify({version:35, layoutRegistry:registry, feature:"stock-queues"}));
  assert.deepEqual(await printingLayoutBindings(release), {PRINTING_LAYOUT_REGISTRY:JSON.stringify(registry)});
  for (const invalid of [null, {...registry, version:2}, {...registry, capturedAt:"сегодня"},
    {...registry, articles:[]}, {...registry, articles:["A", "a"]}, {...registry, articles:[{}]}]) {
    await writeFile(file, JSON.stringify({layoutRegistry:invalid}));
    await assert.rejects(printingLayoutBindings(release), /реестр макетов/);
  }
  await writeFile(file, Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(printingLayoutBindings(release), /файл выпуска/);
});
