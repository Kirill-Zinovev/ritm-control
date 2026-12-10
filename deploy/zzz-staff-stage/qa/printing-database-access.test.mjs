import assert from "node:assert/strict";
import test from "node:test";
import { createPrintingDatabaseAccess } from "../runtime/staff-runtime.mjs";

test("Printing D1 batches and native writes take turns on the shared database", async () => {
  const access = createPrintingDatabaseAccess();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const steps = [];
  const db = access.connect({
    prepare(sql) {
      return {
        bind: (...params) => ({ sql, params }),
        first: async () => { steps.push(sql); return { current: 1 }; },
      };
    },
    async batch(statements) {
      steps.push(...statements.map(({ sql }) => sql));
      entered.resolve();
      await release.promise;
      return statements.map(({ params }) => ({ results: params }));
    },
  });
  const read = access.fetch(new Request("https://printing-d1.internal/query", {
    method: "POST",
    body: JSON.stringify([{ sql: "session", params: [2] }, { sql: "queue", params: [3] }]),
  }));
  await entered.promise;
  const write = access.run(() => { steps.push("native import"); throw new Error("import failed"); });
  const checkFailure = assert.rejects(write, /import failed/);
  const internalRead = db.prepare("journal").first();
  assert.deepEqual(steps, ["session", "queue"]);
  release.resolve();
  assert.deepEqual(await (await read).json(), [{ results: [2] }, { results: [3] }]);
  await checkFailure;
  assert.deepEqual(await internalRead, { current: 1 });
  assert.deepEqual(steps, ["session", "queue", "native import", "journal"]);
});
