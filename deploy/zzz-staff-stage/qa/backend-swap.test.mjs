import test from "node:test";
import assert from "node:assert/strict";
import { createBackendSwap } from "../runtime/backend-swap.mjs";

for (const reject of [true, false]) {
  test("queued writes run exactly once after " + (reject ? "rollback" : "worker exchange"), async () => {
    const trace = [];
    let started, resume;
    const ready = new Promise(resolve => { started = resolve; });
    const pause = new Promise(resolve => { resume = resolve; });
    const service = createBackendSwap({
      prepareCandidate: async (_, candidate) => candidate,
      beforeStop: async () => { trace.push("snapshot"); return "backup"; },
      startWorker: async (_, descriptor) => {
        trace.push("start " + descriptor.version);
        started();
        await pause;
        return descriptor.version;
      },
      verifyWorker: async (_, worker) => { if (reject && worker === "new") throw new Error("failed check"); },
      stopWorker: async (_, worker) => { trace.push("stop " + worker); },
      restoreState: async (_, snapshot) => { assert.equal(snapshot, "backup"); trace.push("restore"); },
    });
    service.register("assembly", {version:"old"}, "old");
    const result = service.swap("assembly", {version:"new"});
    await ready;
    const save = service.withRequest(() => trace.push("save " + service.get("assembly")));
    const cancel = new AbortController();
    const abandoned = service.withRequest(() => trace.push("abandoned"), {signal:cancel.signal});
    cancel.abort();
    await assert.rejects(abandoned, {name:"AbortError"});
    assert.equal(service.status().queued, 1);
    resume();
    const update = await result;
    await save;
    assert.equal(update.result, reject ? "reverted" : "updated");
    assert.deepEqual(trace, ["snapshot","stop old","start new",
      ...(reject ? ["stop new","restore","start old","save old"] : ["save new"])]);
    assert.equal(service.status().active, 0);
    await service.close();
  });
}
