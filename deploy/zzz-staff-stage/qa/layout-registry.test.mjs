import assert from "node:assert/strict";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { printingLayoutBindings, printingReleaseBindings } from "../runtime/staff-runtime.mjs";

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

test("возврат Бокса разрешает только точные исходные строки и совместим с реестром макетов", async t => {
  const release = await mkdtemp(path.join(tmpdir(), "ritm-box-recovery-test-"));
  const folder = path.join(release, "printing-app");
  await mkdir(folder);
  const file = path.join(folder, "release.json");
  t.after(async () => { await unlink(file); await rmdir(folder); await rmdir(release); });
  const capturedAt = "2026-12-03T14:54:04.000Z";
  const row = {supplyId:"source-document-for-box:72", rowId:"72::uid:5", article:"PT0001.A8480"};
  const other = {supplyId:"second-document-for-box:72", rowId:row.rowId, article:row.article};
  const boxRecovery = {version:1, capturedAt, rows:[row, other]};
  const box = {PRINTING_BOX_RECOVERY:JSON.stringify(boxRecovery)};
  const layoutRegistry = {version:1, capturedAt, articles:[row.article]};
  await writeFile(file, JSON.stringify({boxRecovery}));
  assert.deepEqual(await printingReleaseBindings(release), box);
  await writeFile(file, JSON.stringify({boxRecovery, layoutRegistry}));
  assert.deepEqual(await printingReleaseBindings(release), {...box, PRINTING_LAYOUT_REGISTRY:JSON.stringify(layoutRegistry)});
  const invalidRows = [
    [row, {...row, article:"OTHER"}], [{...row, rowId:"73::uid:5"}], [{...row, rowId:"72::"}],
    [{...row, supplyId:"bad:72"}], [{...row, article:"Bad#"}], [{...row, article:"A\u0081"}],
    [{...row, article:"E\u0301"}], [{...row, extension:"U3"}], [],
    Array.from({length:1001}, (_, i) => ({...row, rowId:"72::"+i})),
    Array.from({length:800}, (_, i) => ({...row, rowId:"72::"+i, article:"漢".repeat(240)})),
  ];
  for (const invalid of [...invalidRows.map(rows => ({...boxRecovery, rows})), {...boxRecovery, all:true},
    {...boxRecovery, capturedAt:"сегодня"}, {...boxRecovery, version:2}, null]) {
    await writeFile(file, JSON.stringify({boxRecovery:invalid}));
    await assert.rejects(printingReleaseBindings(release), /позиций Бокса/);
  }
});
