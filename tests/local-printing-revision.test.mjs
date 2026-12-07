import assert from "node:assert/strict";
import test from "node:test";
import { syncLocalPrintingRevision } from "../src/localPrintingRevision.ts";

test("the first probe refreshes an older displayed report, and unchanged revisions need no full read", async () => {
  let report = { revision: "local:old", fresh: true };
  let reads = 0;
  const reload = async () => { reads++; report = { revision: "local:new", fresh: true }; };
  const probe = observed => syncLocalPrintingRevision("local:new", observed, () => report, reload);
  const observed = await probe(null);
  assert.equal(observed, "local:new");
  assert.equal(await probe(observed), "local:new");
  assert.equal(reads, 1);
});

test("a failed or overtaken report read leaves the revision pending until the correct report arrives", async () => {
  let report = { revision: "local:old", fresh: true };
  const probe = reload => syncLocalPrintingRevision("local:new", "local:old", () => report, reload);
  assert.equal(await probe(async () => {}), "local:old");
  assert.equal(await probe(async () => { report = { revision: "local:intermediate", fresh: true }; }), "local:old");
  assert.equal(await probe(async () => { report = { revision: "local:new", fresh: true }; }), "local:new");
});

test("prior local servers require a successful fresh report after the probe", async () => {
  let report = { revision: null, fresh: true };
  const probe = reload => syncLocalPrintingRevision("local:next", null, () => report, reload);
  assert.equal(await probe(async () => {}), null);
  assert.equal(await probe(async () => { report = { revision: null, fresh: false }; }), null);
  assert.equal(await probe(async () => { report = { revision: null, fresh: true }; }), "local:next");
});
