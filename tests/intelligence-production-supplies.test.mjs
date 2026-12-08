import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { IncidentStore } from "../agent/store.js";
import { createAgentServer } from "../agent/server.js";
import {
  ProductionSupplyService,
  ProductionSupplyWriter,
  routeSupplyLines,
  routeAssemblyCatalogLines,
  machineDepartment,
  shipmentMarketplace,
  DEPARTMENTS,
} from "../agent/productionSupplies.js";

const catalog = {
  WB: [
    [
      "Артикул",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "Кто печатает",
      "",
      "",
      "",
      "Вид станка по умолчанию",
    ],
    ["ROLL", "", "", "", "", "", "", "", "Бокс", "", "", "", "2-GO"],
    ["BOX", "", "", "", "", "", "", "", "Красное здание", "", "", "", "XEROX"],
  ],
  OZON: [
    ["Артикул", "", "", "", "", "", "", "", "", "", "", "", "", "", "станок"],
    [
      "ROLL(OZ)",
      "ROLL",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "2-GO",
    ],
    ["BOX(OZ)", "BOX", "", "", "", "", "", "", "", "", "", "", "", "", "XEROX"],
  ],
  extensions: [
    ["Артикул", "Расширение печати"],
    ["ROLL", "A3"],
    ["ROLL(OZ)", "A3"],
  ],
};
const payload = () => ({
  action: "create",
  operationId: randomUUID(),
  explicitWriteApproval: true,
  name: "OZON Общая поставка",
  lines: [
    { article: "ROLL", quantity: 10 },
    { article: "BOX", quantity: 7 },
  ],
});

test('urgent supply keeps marketplace prefix and propagates fire to both new sheets', async () => {
  const f = fixture();
  const input = {...payload(), priority:'urgent'};
  const preview = await f.service.preview(input);
  const result = await f.service.execute({...input, previewId:preview.id});
  assert.equal(result.status, 'verified');
  assert.equal(result.name, 'OZON Общая поставка 🔥');
  const op = f.service.operations().find(item => item.id === input.operationId);
  assert.equal(op.priority, 'urgent');
  assert.deepEqual(op.steps.map(step => step.plan.name), [result.name, result.name]);
  assert.match(result.name, /^(OZON|WB)\s/);
});
test('changing priority after preview requires a new preview before writes', async () => {
  const f=fixture(), input={...payload(),priority:'normal'};
  const preview=await f.service.preview(input);
  await assert.rejects(f.service.execute({...input,priority:'urgent',previewId:preview.id}),/Проверьте распределение/);
  assert.equal(f.writers.box.writes,0);assert.equal(f.writers.roll.writes,0);
});

test("Xerox preview reads the same OZON, WB and layout columns as the new box sheet", async () => {
  const samples = [
    ["Артикул", "A", "B", "C", "B"],
    ["Xerox", 8, 8, 4, 12],
    ["A", "B", "C"],
    [16, 12, 12],
    [2, "A", "B"],
    [6, 20, 0],
  ];
  const reader = {
    documentId: "box-test",
    async request(url) {
      const query = new URL(url).searchParams;
      assert.equal(query.get("majorDimension"), "COLUMNS");
      assert.equal(query.get("valueRenderOption"), "UNFORMATTED_VALUE");
      const ranges = query.getAll("ranges");
      assert.deepEqual(ranges.slice(0, 4), ["'_RITM_МАКЕТЫ'!A:A", "'_RITM_МАКЕТЫ'!P:P", "'_RITM_WB_SOURCE'!A:A", "'_RITM_WB_SOURCE'!B:B"]);
      return { spreadsheetId: "box-test", valueRanges: ranges.map((_, index) => ({ values: [samples[index]] })) };
    },
  };
  const ozon = await ProductionSupplyWriter.prototype.xeroxFormats.call(reader, "OZON", ["A", "B", "C"]);
  const wb = await ProductionSupplyWriter.prototype.xeroxFormats.call(reader, "WB", ["A"]);
  assert.deepEqual([...ozon.values()], [
    { factor: 20, multiplicity: 8 }, { factor: 12, multiplicity: 8 }, { factor: 12, multiplicity: 4 },
  ]);
  assert.deepEqual(wb.get("A"), { factor: 16, multiplicity: 8 });
});

test("creating a mixed supply requires one Xerox choice and writes the chosen quantity once", async () => {
  for (const [direction, expected] of [["down", 18], ["up", 20]]) {
    const f = fixture();
    f.writers.box.xeroxFormats = async () => new Map([["BOX", { factor: 20, multiplicity: 8 }]]);
    const input = {...payload(), lines: [{article: "ROLL", quantity: 10}, {article: "BOX", quantity: 19}]};
    const preview = await f.service.preview(input);
    assert.deepEqual(preview.lines[1].rounding.choices, [
      {direction: "down", quantity: 18, sheets: 45},
      {direction: "up", quantity: 20, sheets: 50},
    ]);
    const request = {...input, previewId: preview.id};
    await assert.rejects(f.service.execute(request), {code: "production_xerox_rounding_required"});
    await assert.rejects(f.service.execute({...request, xeroxRounding: [{article: "ROLL", direction}, {article: "BOX", direction}]}), {code: "production_xerox_rounding_required"});
    await assert.rejects(f.service.execute({...request, xeroxRounding: [{article: "BOX", direction, quantity: 25}]}), {code: "production_xerox_rounding_required"});
    assert.equal(f.writers.box.writes + f.writers.roll.writes, 0);
    const confirmed = {...request, xeroxRounding: [{article: "BOX", direction}]};
    assert.equal((await f.service.execute(confirmed)).status, "verified");
    assert.equal((await f.service.execute(confirmed)).status, "verified");
    const saved = f.service.operations().find(op => op.id === input.operationId);
    assert.deepEqual(saved.steps.map(step => [step.department, step.plan.lines[0].quantity]), [["roll", 10], ["box", expected]]);
    assert.equal(f.writers.box.writes + f.writers.roll.writes, 2);
  }
});

test("Xerox catalog changes require a new preview and a zero choice creates no empty box sheet", async () => {
  const f = fixture();
  let multiplicity = 8;
  f.writers.box.xeroxFormats = async () => new Map([["BOX", { factor: 20, multiplicity }]]);
  const input = {...payload(), lines: [{article: "ROLL", quantity: 10}, {article: "BOX", quantity: 1}]};
  const preview = await f.service.preview(input);
  const request = {...input, previewId: preview.id, xeroxRounding: [{article: "BOX", direction: "down"}]};
  multiplicity = 16;
  await assert.rejects(f.service.execute(request), {code: "production_routing_changed"});
  assert.equal(f.writers.box.writes + f.writers.roll.writes, 0);
  const current = await f.service.preview(input);
  const result = await f.service.execute({...request, previewId: current.id});
  assert.equal(result.status, "verified");
  assert.deepEqual(result.skippedLines, []);
  assert.equal(f.writers.box.writes, 0);
  assert.equal(f.writers.roll.writes, 1);
});

test("roll rounding uses the catalog multiplicity and leaves DTF and UV flatbed quantities as entered", async () => {
  for (const [direction, expected] of [["down", 20], ["up", 30]]) {
    const f = fixture();
    let rollMultiplicity = "10";
    f.service.createCatalog = async () => [
      {article: "ROLL", primary: true, store: "1", machine: "2-GO", printExtension: "CBI", rollMultiplicity},
      {article: "DTF", primary: true, store: "1", machine: "DTF", printExtension: "D", rollMultiplicity: "10"},
      {article: "UV", primary: true, store: "1", machine: "УФ планшет", printExtension: "U3", rollMultiplicity: "10"},
      {article: "UNKNOWN", primary: true, store: "1", machine: "УФ", printExtension: "CP", rollMultiplicity: ""},
    ];
    const input = {...payload(), lines: ["ROLL", "DTF", "UV", "UNKNOWN"].map(article => ({article, quantity: 23}))};
    const preview = await f.service.preview(input);
    const [roll, dtf, uv, unknown] = preview.lines;
    assert.deepEqual(roll.rounding.choices, [
      {direction: "down", quantity: 20}, {direction: "up", quantity: 30},
    ]);
    assert.deepEqual([dtf.department, uv.department, unknown.department], ["box", "box", "roll"]);
    assert.ok([dtf, uv, unknown].every(line => !line.rounding));
    assert.match(unknown.rollIssue, /кратность/);
    const request = {...input, previewId: preview.id};
    await assert.rejects(f.service.execute(request), {code: "production_roll_rounding_required"});
    await assert.rejects(f.service.execute({...request, rollRounding: [{article: "ROLL", direction}, {article: "DTF", direction}]}),
      {code: "production_roll_rounding_required"});
    const confirmed = {...request, rollRounding: [{article: "ROLL", direction}]};
    rollMultiplicity = "4";
    await assert.rejects(f.service.execute(confirmed), {code: "production_routing_changed"});
    assert.equal(f.writers.roll.writes + f.writers.box.writes, 0);
    rollMultiplicity = "10";
    assert.equal((await f.service.execute(confirmed)).status, "verified");
    assert.equal((await f.service.execute(confirmed)).status, "verified");
    const saved = f.service.operations().find(operation => operation.id === input.operationId);
    assert.deepEqual(saved.steps.map(step => [step.department, step.plan.lines.map(line => line.quantity)]),
      [["roll", [expected, 23]], ["box", [23, 23]]]);
    assert.equal(f.writers.roll.writes + f.writers.box.writes, 2);
  }
});

test("production preview and execution require a local owner cookie and reject foreign origins, bearer-only and proxy requests", async () => {
  const store = new IncidentStore(":memory:");
  const config = {
    ownerToken: "a".repeat(40),
    port: 4318,
    allowedOrigins: ["http://localhost:4318"],
    sources: [],
    apiRateLimit: 1000,
  };
  let previews = 0,
    writes = 0;
  const notifications = [];
  const productionSupplyService = {
    async preview() {
      previews++;
      return { id: "checked", blocked: false };
    },
    async execute(input) {
      writes++;
      return { id: input.operationId, action: input.action, status: "verified" };
    },
    operations: () => [],
    state: () => ({ supplies: [] }),
  };
  const server = createAgentServer(store, config, {
    rollSupplyService: {},
    productionSupplyService,
    assemblySync: { enqueue: operation => notifications.push(operation) },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const request = (path, headers, body) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            host: `localhost:${port}`,
            origin: "http://localhost:4318",
            "content-type": "application/json",
            ...headers,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  try {
    assert.equal(
      (await request("/api/roll-supplies/preview", {}, payload())).statusCode,
      401,
    );
    const login = await request(
      "/api/intelligence/session",
      {},
      { token: config.ownerToken },
    );
    assert.equal(login.statusCode, 200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    for (const endpoint of [
      "/api/roll-supplies/preview",
      "/api/roll-supplies",
    ]) {
      for (const extra of [
        { origin: "https://foreign.test" },
        { "x-forwarded-for": "100.1.1.1" },
        { forwarded: "for=100.1.1.1" },
        { authorization: "Bearer " + config.ownerToken, cookie: "" },
      ])
        assert.equal(
          (await request(endpoint, { cookie, ...extra }, payload())).statusCode,
          403,
        );
    }
    assert.equal(previews, 0);
    assert.equal(writes, 0);
    assert.equal(notifications.length, 0);
    assert.equal(
      (await request("/api/roll-supplies/preview", { cookie }, payload()))
        .statusCode,
      200,
    );
    assert.equal(previews, 1);
    assert.equal(writes, 0);
    assert.equal(
      (
        await request(
          "/api/roll-supplies",
          { cookie },
          { ...payload(), previewId: "checked" },
        )
      ).statusCode,
      200,
    );
    assert.equal(writes, 1);
    const partDelete = await request("/api/roll-supplies", { cookie }, {
      action: "deletePart",
      department: "box",
      explicitWriteApproval: true,
      operationId: randomUUID(),
      name: "OZON Общая поставка",
      sheetId: 999,
    });
    assert.equal(partDelete.statusCode, 200);
    assert.equal(writes, 2, "department deletion is routed through the shared production service");
    assert.deepEqual(notifications.map(operation => operation.action), ["create", "deletePart"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
});

function fixture() {
  const metadata = new Map();
  const store = {
    meta(key, value) {
      if (arguments.length === 1)
        return structuredClone(metadata.get(key) ?? null);
      metadata.set(key, structuredClone(value));
    },
    log() {},
  };
  const legacy = { busy: false, writeConflict: () => null };
  const writers = {};
  let seq = 100;
  for (const department of ["roll", "box"]) {
    const sheets = new Map();
    const writer = {
      documentId: DEPARTMENTS[department].documentId,
      sheets,
      preparedTemplates: new Map(),
      writes: 0,
      commits: 0,
      reject: false,
      lost: false,
      unreadable: false,
      async xeroxFormats() {
        return new Map([["BOX", { factor: 4, multiplicity: 4 }]]);
      },
      async verifyEditAccess() {
        if (this.forbidden) throw new Error("forbidden destination");
      },
      async prepareCreate(p) {
        await this.verifyEditAccess();
        this.preparedTemplates.set(p.operationId, true);
        return { ...p, action: "create", sheetId: seq++, startRow: 5 };
      },
      async prepareAppend(p) {
        return { ...p, startRow: 5 };
      },
      async prepareDelete(p) {
        const target = sheets.get(p.sheetId);
        if (!target || target.name !== p.name)
          throw new Error("exact delete target mismatch");
        return { action: "delete", name: p.name, sheetId: p.sheetId };
      },
      async metadata() {
        return [...sheets.values()].map((s) => ({
          sheetId: s.sheetId,
          title: s.name,
          hidden: s.hidden === true,
          gridProperties: { rowCount: 600 },
        }));
      },
      async grid(name) {
        const sheet = [...sheets.values()].find((s) => s.name === name);
        return {
          data: [
            {
              startRow: 4,
              startColumn: 0,
              rowData: sheet.lines.map((l) => ({
                values: Array.from({ length: 5 }, (_, i) =>
                  i === 4
                    ? { userEnteredValue: { stringValue: l.article } }
                    : {},
                ),
              })),
            },
          ],
        };
      },
      async request(url, options) {
        const body =
            typeof options.body === "string"
              ? JSON.parse(options.body)
              : options.body,
          manifest =
            body.requests.at(-1).createDeveloperMetadata.developerMetadata;
        sheets.get(manifest.location.sheetId).manifest = JSON.parse(
          manifest.metadataValue,
        );
      },
      async execute(plan) {
        if (this.reject) throw new Error("rejected before write");
        this.writes++;
        if (plan.action === "delete") {
          sheets.delete(plan.sheetId);
          return;
        }
        const saved = structuredClone(plan);
        if (plan.action === "append")
          saved.lines = [
            ...saved.lines,
            ...(sheets.get(plan.sheetId)?.lines || []),
          ];
        sheets.set(plan.sheetId, saved);
        if (this.lost)
          throw Object.assign(new Error("lost after accept"), {
            uncertain: true,
          });
      },
      async manifest(id) {
        return sheets.get(id)?.manifest || null;
      },
      async verify(plan) {
        if (plan.action === "delete") {
          if (sheets.has(plan.sheetId)) throw new Error("delete readback failed");
          return { calculations: [] };
        }
        if (this.unreadable || !sheets.has(plan.sheetId))
          throw new Error("readback unavailable");
        return { calculations: [] };
      },
      async publish(plan, manifest) {
        this.commits++;
        sheets.get(plan.sheetId).manifest = { ...manifest, ready: true };
      },
    };
    writers[department] = writer;
  }
  const createService = () => {
    const s = new ProductionSupplyService(store, { writers, legacy });
    s.catalog = async () => structuredClone(catalog);
    return s;
  };
  return { store, writers, legacy, createService, service: createService() };
}

test("confirmed machines determine departments independently of Who prints and marketplace article text", () => {
  for (const machine of ["2-GO", "УФ", "Уф. бел", "УФ бел.", "Уф двусторонний"])
    assert.equal(machineDepartment(machine), "roll");
  for (const machine of ["УФ Планшет", "DTF", "xerox"])
    assert.equal(machineDepartment(machine), "box");
  assert.equal(machineDepartment("UNKNOWN"), null);
  assert.equal(shipmentMarketplace("WB тестовая"), "WB");
  assert.equal(shipmentMarketplace("WBX"), null);
  assert.equal(shipmentMarketplace("WB OZON"), null);
  const routed = routeSupplyLines(payload().lines, "WB", catalog);
  assert.deepEqual(
    routed.map((l) => l.department),
    ["roll", "box"],
  );
  assert.equal(routed[0].extension, "A3");
  assert.equal(routed[1].extension, null);
});

test("OZON suffix and broken lookup use exact base WB machine; conflicting catalog rows block", () => {
  const data = structuredClone(catalog);
  data.OZON[2][14] = "#N/A";
  assert.equal(
    routeSupplyLines([{ article: " box(OZ) ", quantity: 1 }], "OZON", data)[0]
      .department,
    "box",
  );
  data.WB.push([...data.WB[2].slice(0, 12), "2-GO"]);
  const conflict = routeSupplyLines(
    [{ article: "BOX", quantity: 1 }],
    "OZON",
    data,
  )[0];
  assert.equal(conflict.department, null);
  assert.match(conflict.issue, /Разные станки/);
});

test("preview separates unknown articles and writes only the recognized subset", async () => {
  const f = fixture(),
    p = payload();
  p.lines.push({ article: "MISSING", quantity: 2 });
  const preview = await f.service.preview(p);
  assert.equal(preview.blocked, false);
  assert.equal(preview.acceptedRows, 2);
  assert.equal(preview.skippedRows, 1);
  assert.equal(f.writers.roll.writes + f.writers.box.writes, 0);
  const result = await f.service.execute({ ...p, previewId: preview.id });
  assert.equal(result.status, "verified");
  assert.equal(result.rows, 2);
  assert.equal(result.skippedLines.length, 1);
  assert.equal(result.skippedLines[0].article, "MISSING");
  assert.equal(result.skippedLines[0].quantity, 2);
  assert.ok(
    Object.values(f.writers).every((writer) =>
      [...writer.sheets.values()].every((sheet) =>
        sheet.lines.every((line) => line.article !== "MISSING"),
      ),
    ),
  );
  assert.equal(
    f.store.meta("productionSupplyOperations")[0].lines.length,
    3,
    "keep the original approved input for audit",
  );
});

test("cloud supply creation can return after verified writes without waiting for full source refresh", async () => {
  const f = fixture();
  const service = f.createService();
  let refreshCalls = 0;
  service.refresh = async () => { refreshCalls++; };
  service.refreshAfterWrite = false;
  const input = payload();
  const preview = await service.preview(input);
  const result = await service.execute({ ...input, previewId: preview.id });
  assert.equal(result.status, "verified");
  assert.equal(refreshCalls, 0);
  assert.ok(Object.values(f.writers).every((writer) => writer.writes === 1));
});

test("an entirely unknown list creates no empty supply or department jobs", async () => {
  const f = fixture(),
    p = { ...payload(), lines: [{ article: "MISSING", quantity: 2 }] };
  const preview = await f.service.preview(p);
  assert.equal(preview.blocked, true);
  assert.equal(preview.acceptedRows, 0);
  assert.equal(preview.skippedRows, 1);
  await assert.rejects(
    () => f.service.execute({ ...p, previewId: preview.id }),
    /Нет распознанных товаров/,
  );
  assert.equal(f.writers.roll.writes + f.writers.box.writes, 0);
  assert.equal(f.store.meta("productionSupplies"), null);
});

test("skipped items survive restart and are rechecked and appended to the same supply after catalog repair", async () => {
  const f = fixture(),
    p = payload();
  p.lines.push({ article: "MISSING", quantity: 2 });
  const preview = await f.service.preview(p);
  await f.service.execute({ ...p, previewId: preview.id });
  const restarted = f.createService();
  const source = restarted
    .state()
    .operations.find((op) => op.id === p.operationId);
  assert.equal(source.skippedLines.length, 1);
  const before = f.store.meta("productionSupplies")[0];
  const retry = {
    ...payload(),
    action: "append",
    name: p.name,
    department: source.retryTarget.department,
    sheetId: source.retryTarget.sheetId,
    lines: source.skippedLines.map(({ article, quantity }) => ({
      article,
      quantity,
    })),
  };
  const unknown = await restarted.preview(retry);
  assert.equal(unknown.blocked, true);
  const repaired = structuredClone(catalog);
  repaired.WB.push(["MISSING", ...Array(11).fill(""), "XEROX"]);
  restarted.catalog = async () => repaired;
  const checked = await restarted.preview(retry);
  assert.equal(checked.acceptedRows, 1);
  const result = await restarted.execute({ ...retry, previewId: checked.id });
  assert.equal(result.status, "verified");
  assert.equal(f.store.meta("productionSupplies").length, 1);
  assert.equal(f.store.meta("productionSupplies")[0].id, before.id);
  assert.equal(
    restarted.state().operations.find((op) => op.id === p.operationId)
      .skippedLines.length,
    0,
  );
  assert.equal(
    f.store
      .meta("productionSupplyOperations")
      .find((op) => op.id === p.operationId).skippedLines.length,
    1,
    "retain the original skip audit after successful reimport",
  );
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 2);
  await restarted.execute({ ...retry, previewId: checked.id });
  assert.equal(
    f.writers.box.writes,
    2,
    "repeat confirmation cannot duplicate the repaired item",
  );
});

test("cancelling selected skipped items persists without changing any supply, sheet or original operation", async () => {
  const f = fixture();
  const p = payload();
  p.lines.push({ article: "MISSING", quantity: 2 }, { article: "OTHER", quantity: 3 });
  const preview = await f.service.preview(p);
  const operation = await f.service.execute({ ...p, previewId: preview.id });
  assert.equal(operation.canCancelSkipped, true);
  const history = f.store.meta("productionSupplyOperations");
  const registry = f.store.meta("productionSupplies");
  const action = { action: "cancelSkipped", operationId: operation.id, explicitWriteApproval: true };
  const cancel = lines => f.service.cancelSkipped({ ...action, lines }, "manager");

  assert.throws(() => cancel([{ article: "MISSING", quantity: 4 }]), { code: "production_skipped_changed" });
  assert.throws(() => cancel([{ article: "ROLL", quantity: 1 }]), { code: "production_skipped_changed" });
  const result = cancel([{ article: "MISSING", quantity: 2 }]);
  assert.deepEqual(result.skippedLines.map(line => line.article), ["OTHER"]);
  assert.equal(result.canCancelSkipped, true);
  assert.deepEqual(cancel([{ article: "MISSING", quantity: 2 }]), result);

  const restarted = f.createService();
  assert.deepEqual(restarted.state().operations.find(op => op.id === operation.id), result);
  const finished = restarted.cancelSkipped({ ...action, lines: [{ article: "OTHER", quantity: 3 }] }, "manager");
  assert.deepEqual(finished.skippedLines, []);
  assert.equal(finished.canCancelSkipped, undefined);
  assert.deepEqual(f.store.meta("productionSupplyOperations"), history);
  assert.deepEqual(f.store.meta("productionSupplies"), registry);
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
});

test("skipped cancellation waits for an uncertain append to the same supply and refuses an already added item", async () => {
  const f = fixture();
  const p = payload();
  p.lines.push({ article: "MISSING", quantity: 2 });
  const preview = await f.service.preview(p);
  const operation = await f.service.execute({ ...p, previewId: preview.id });
  const request = { action: "cancelSkipped", operationId: operation.id, explicitWriteApproval: true,
    lines: [{ article: "MISSING", quantity: 2 }] };
  const [original] = f.store.meta("productionSupplyOperations");
  const append = { id: randomUUID(), shipmentId: original.shipmentId, action: "append", status: "partial",
    steps: [{ department: "box", lines: [{ article: "MISSING", quantity: 2 }] }] };
  f.store.meta("productionSupplyOperations", [original, append]);
  assert.throws(() => f.service.cancelSkipped(request), { code: "production_skipped_busy" });
  f.store.meta("productionSupplyOperations", [original, { ...append, status: "verified" }]);
  assert.throws(() => f.service.cancelSkipped(request), { code: "production_skipped_changed" });
  f.store.meta("productionSupplyOperations", [original]);
  f.store.meta("productionSupplies", []);
  assert.throws(() => f.service.cancelSkipped(request), { code: "production_operation_missing" });
  assert.deepEqual(f.service.state().operations.find(op => op.id === operation.id).skippedLines, []);
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
});

test("two destinations are preflighted before writes; fresh catalog routing must match preview", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  f.writers.box.forbidden = true;
  await assert.rejects(
    () => f.service.execute({ ...p, previewId: preview.id }),
    /forbidden/,
  );
  assert.equal(f.writers.roll.writes, 0);
  f.writers.box.forbidden = false;
  const changed = structuredClone(catalog);
  changed.OZON[2][14] = "2-GO";
  f.service.catalog = async () => changed;
  await assert.rejects(
    () => f.service.execute({ ...p, previewId: preview.id }),
    {code: "production_routing_changed"},
  );
  assert.equal(f.writers.roll.writes, 0);
});

test("one owner action creates disjoint department jobs with one committed Assembly identity", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  const result = await f.service.execute({ ...p, previewId: preview.id });
  assert.equal(result.status, "verified");
  const supply = f.store.meta("productionSupplies")[0];
  assert.equal(supply.parts.length, 2);
  assert.deepEqual([...f.writers.roll.sheets.values()][0].lines, [{ ...p.lines[0], extension: "A3" }]);
  assert.deepEqual([...f.writers.box.sheets.values()][0].lines, [p.lines[1]]);
  for (const writer of Object.values(f.writers)) {
    const sheet = [...writer.sheets.values()][0];
    assert.equal(sheet.manifest.id, supply.id);
    assert.equal(sheet.manifest.ready, true);
  }
  await f.service.execute({ ...p, previewId: preview.id });
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
  await assert.rejects(
    () =>
      f.service.execute({
        ...p,
        lines: [{ article: "BOX", quantity: 100 }],
        previewId: preview.id,
      }),
    /другого состава/,
  );
});

for (const department of ["roll", "box"]) {
  test(`deleting the ${department} part removes only that department and updates the shared manifest`, async () => {
    const f = fixture(),
      p = payload(),
      preview = await f.service.preview(p);
    await f.service.execute({ ...p, previewId: preview.id });
    const supply = f.store.meta("productionSupplies")[0];
    const target = supply.parts.find((part) => part.department === department);
    const survivor = supply.parts.find((part) => part.department !== department);
    const targetWriter = f.writers[department];
    const survivorWriter = f.writers[survivor.department];
    const deletion = {
      action: "deletePart",
      department,
      explicitWriteApproval: true,
      name: p.name,
      operationId: randomUUID(),
      sheetId: target.sheetId,
    };
    const deleted = await f.service.execute(deletion);
    assert.equal(deleted.status, "verified");
    assert.equal(deleted.action, "deletePart");
    assert.equal(targetWriter.sheets.has(target.sheetId), false);
    assert.equal(survivorWriter.sheets.has(survivor.sheetId), true);
    const survivorLine = p.lines[department === "roll" ? 1 : 0];
    assert.deepEqual(survivorWriter.sheets.get(survivor.sheetId).lines, [
      department === "box" ? { ...survivorLine, extension: "A3" } : survivorLine,
    ]);
    const remainingManifest = await survivorWriter.manifest(survivor.sheetId);
    assert.equal(remainingManifest.ready, true);
    assert.deepEqual(
      remainingManifest.parts.map((part) => part.department),
      [survivor.department],
    );
    const updatedSupply = f.store.meta("productionSupplies")[0];
    assert.deepEqual(
      updatedSupply.parts.map((part) => part.department),
      [survivor.department],
    );
    assert.equal(
      f.service.state().operations.some((item) => item.id === deletion.operationId),
      false,
      "verified department deletions stay in the audit store but leave the operator panel",
    );
    const writesAfterDelete = targetWriter.writes;
    assert.equal((await f.service.execute(deletion)).status, "verified");
    assert.equal(targetWriter.writes, writesAfterDelete, "repeating the same confirmation never deletes or writes twice");
  });
}

test("whole-supply deletion verifies both hidden tabs before continuing and retires only after both are gone", async () => {
  const f = fixture();
  const input = payload();
  const preview = await f.service.preview(input);
  await f.service.execute({ ...input, previewId: preview.id });
  const supply = f.store.meta("productionSupplies")[0];
  for (const part of supply.parts) f.writers[part.department].sheets.get(part.sheetId).hidden = true;
  const deletion = {
    action: "deleteSupply", shipmentId: supply.id, name: supply.name,
    operationId: randomUUID(), explicitWriteApproval: true,
  };
  const second = supply.parts[1].department;
  const first = supply.parts[0].department;
  f.writers[second].reject = true;
  const partial = await f.service.execute(deletion);
  assert.equal(partial.status, "partial");
  assert.equal(f.writers[first].sheets.size, 0);
  assert.equal(f.writers[second].sheets.size, 1);
  assert.equal(f.store.meta("productionSupplies").length, 1);
  assert.equal(f.store.meta("retiredProductionTabs"), null);
  f.writers[second].reject = false;
  const done = await f.service.execute({ action: "resume", operationId: deletion.operationId, explicitWriteApproval: true });
  assert.equal(done.status, "verified");
  assert.equal(f.writers[first].writes, 2);
  assert.equal(f.writers[second].sheets.size, 0);
  assert.deepEqual(f.store.meta("productionSupplies"), []);
  assert.deepEqual(f.store.meta("retiredProductionTabs").sort(),
    supply.parts.map(part => `${part.department}:${part.sheetId}`).sort());
});

test("an uncertain absent create waits for Google then resumes with the identical sheet ID", async () => {
  const f = fixture(), p = payload(), preview = await f.service.preview(p);
  const realExecute = f.writers.roll.execute;
  let originalId;
  f.writers.roll.execute = async (plan) => { originalId = plan.sheetId; throw Object.assign(new Error("connection lost before acceptance"), { uncertain: true }); };
  assert.equal((await f.service.execute({ ...p, previewId: preview.id })).status, "partial");
  const input = { action: "resume", operationId: p.operationId, explicitWriteApproval: true };
  const early = f.createService();
  assert.equal((await early.execute(input)).status, "partial");
  assert.equal(f.writers.roll.writes, 0);
  f.writers.roll.execute = realExecute;
  const later = f.createService(); later.now = () => Date.now() + 181000;
  assert.equal((await later.execute(input)).status, "verified");
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
  assert.ok(f.writers.roll.sheets.has(originalId));
});

test("known rejection in second department resumes only its unsent work", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  f.writers.box.reject = true;
  assert.equal(
    (await f.service.execute({ ...p, previewId: preview.id })).status,
    "partial",
  );
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.roll.commits, 0);
  f.writers.box.reject = false;
  const restarted = f.createService();
  const result = await restarted.execute({
    action: "resume",
    operationId: p.operationId,
    explicitWriteApproval: true,
  });
  assert.equal(result.status, "verified");
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
});

test("lost accepted write is verified after restart rather than sent twice; missing proof blocks continuation", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  f.writers.box.lost = true;
  await f.service.execute({ ...p, previewId: preview.id });
  f.writers.box.unreadable = true;
  const restarted = f.createService();
  const resume = {
    action: "resume",
    operationId: p.operationId,
    explicitWriteApproval: true,
  };
  assert.equal((await restarted.execute(resume)).status, "partial");
  assert.equal(f.writers.box.writes, 1);
  f.writers.box.unreadable = false;
  const verified = await restarted.execute(resume);
  assert.equal(verified.status, "verified");
  assert.equal(f.writers.box.writes, 1);
  assert.equal(verified.steps.find((step) => step.department === "box").message, null);
  const saved = structuredClone(restarted.operations().find((operation) => operation.id === p.operationId));
  saved.steps.find((step) => step.department === "box").message = "Предыдущая сверка ещё не завершена.";
  assert.equal(restarted.publicOperation(saved).steps.find((step) => step.department === "box").message, null);
});

test("single department supply creates no empty job in the other department", async () => {
  const f = fixture(),
    p = payload();
  p.lines = [p.lines[1]];
  const preview = await f.service.preview(p);
  const result = await f.service.execute({ ...p, previewId: preview.id });
  assert.equal(result.status, "verified");
  assert.equal(f.writers.roll.writes, 0);
  assert.equal(f.writers.box.writes, 1);
  assert.equal(f.store.meta("productionSupplies")[0].parts.length, 1);
});

test("append from box targets the same common supply and keeps the other department's articles unchanged", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  await f.service.execute({ ...p, previewId: preview.id });
  const supply = f.store.meta("productionSupplies")[0],
    box = supply.parts.find((p) => p.department === "box");
  const updatedCatalog = structuredClone(catalog);
  updatedCatalog.WB.push(["BOX2", ...Array(11).fill(""), "DTF"]);
  f.service.catalog = async () => updatedCatalog;
  const append = {
    ...p,
    operationId: randomUUID(),
    action: "append",
    department: "box",
    sheetId: box.sheetId,
    lines: [{ article: "BOX2", quantity: 4 }],
  };
  const checked = await f.service.preview(append);
  const result = await f.service.execute({ ...append, previewId: checked.id });
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 2);
  assert.deepEqual([...f.writers.roll.sheets.values()][0].lines, [{ ...p.lines[0], extension: "A3" }]);
  assert.equal(f.store.meta("productionSupplies").length, 1);
  assert.equal(f.store.meta("productionSupplies")[0].id, supply.id);
});

test("the hosted catalog is the only source for append previews and confirmation", async () => {
  const f = fixture();
  const input = { ...payload(), name: "OZON Проверка (2 магазин)", lines: [{ article: "ROLL", quantity: 10 }] };
  const queries = [];
  f.service.catalog = async () => { throw new Error("legacy catalog must never be read"); };
  f.service.createCatalog = async (market, articles) => {
    queries.push([market, articles]);
    return [
      { article: "ROLL", primary: true, store: "2", machine: "2-GO", printExtension: "CBI", rollMultiplicity: "10" },
      { article: "ADD", primary: true, store: "2", machine: "DTF", printExtension: "D" },
    ].filter(entry => articles.includes(entry.article));
  };
  const original = await f.service.preview(input);
  const created = await f.service.execute({ ...input, previewId: original.id });
  assert.equal(created.status, "verified");
  const append = { ...input, operationId: randomUUID(), action: "append", department: "roll", sheetId: created.sheetId,
    lines: [{ article: "ADD", quantity: 3 }, { article: "MISSING", quantity: 4 }] };
  const preview = await f.service.preview(append);
  assert.equal(preview.lines[0].department, "box");
  assert.match(preview.lines[1].issue, /не найден.*справочнике РИТМ Сборки/);
  const result = await f.service.execute({ ...append, previewId: preview.id });
  assert.equal(result.status, "verified");
  assert.deepEqual(f.service.operations().find(op => op.id === append.operationId).steps[1].lines,
    [{ article: "ADD", quantity: 3, extension: "D", catalogMachine: "DTF", store: "2" }]);
  assert.deepEqual(queries.map(([market]) => market), ["OZON", "OZON", "OZON", "OZON"]);
});

test("a repeated article already present in another department is rejected before append", async () => {
  const f = fixture(),
    p = payload(),
    preview = await f.service.preview(p);
  await f.service.execute({ ...p, previewId: preview.id });
  const supply = f.store.meta("productionSupplies")[0];
  const append = {
    ...p,
    operationId: randomUUID(),
    action: "append",
    department: "box",
    sheetId: supply.parts.find((p) => p.department === "box").sheetId,
    lines: [p.lines[0]],
  };
  const checked = await f.service.preview(append);
  await assert.rejects(
    () => f.service.execute({ ...append, previewId: checked.id }),
    /уже есть в одном из отделов/,
  );
  assert.equal(f.writers.roll.writes, 1);
  assert.equal(f.writers.box.writes, 1);
});

test("cancel absent creation preserves audit, releases pending guard and never writes sheets", async () => {
  const f = fixture(), p = payload(), preview = await f.service.preview(p);
  f.writers.roll.execute = async () => { throw Object.assign(new Error("lost response"), { uncertain: true }); };
  await f.service.execute({ ...p, previewId: preview.id });
  const service = f.createService(); service.now = () => Date.now() + 181000;
  const input = { action: "cancelAbsentCreate", operationId: p.operationId, explicitWriteApproval: true };
  assert.equal((await service.execute(input)).status, "cancelled");
  assert.equal((await service.execute(input)).status, "cancelled");
  assert.equal(service.state().operations.some(op => op.id === p.operationId), false);
  assert.equal(service.operations().find(op => op.id === p.operationId).status, "cancelled");
  assert.equal(f.writers.roll.writes + f.writers.box.writes, 0);
});

test("cancel refuses a created department and a still running request", async () => {
  const f = fixture(), p = payload(), preview = await f.service.preview(p);
  f.writers.box.reject = true;
  await f.service.execute({ ...p, previewId: preview.id });
  const input = { action: "cancelAbsentCreate", operationId: p.operationId, explicitWriteApproval: true };
  await assert.rejects(() => f.service.execute(input), /три минуты/);
  const service = f.createService(); service.now = () => Date.now() + 181000;
  await assert.rejects(() => service.execute(input), /уже есть/);
  assert.equal(service.operations().find(op => op.id === p.operationId).status, "partial");
});
test('per-shipment urgent reminder is retained and changes require a new preview', async () => {
  const f=fixture(), input={...payload(),priority:'urgent',reminderMinutes:30};
  const preview=await f.service.preview(input);
  await assert.rejects(f.service.execute({...input,reminderMinutes:60,previewId:preview.id}),/Проверьте распределение/);
  const result=await f.service.execute({...input,previewId:preview.id});
  assert.equal(result.status,'verified');const op=f.service.operations().find(item=>item.id===input.operationId);
  assert.equal(op.reminderMinutes,30);assert.ok(Number.isFinite(Date.parse(op.createdAt)));
});
test('reminder is rejected for normal shipment and unsupported durations', async()=>{
  const f=fixture();await assert.rejects(f.service.preview({...payload(),priority:'normal',reminderMinutes:30}),/время напоминания/);
  await assert.rejects(f.service.preview({...payload(),priority:'urgent',reminderMinutes:7}),/время напоминания/);
});


test('production deadlines are included in preview identity and saved with verified supply, never to source cells', async()=>{
  const f=fixture(), dates={readyAt:'2026-11-13T18:00:00+03:00',packingAt:'2026-11-13T20:00:00+03:00',shipAt:'2026-11-14T12:00:00+03:00'},input={...payload(),planning:dates};
  const preview=await f.service.preview(input);
  await assert.rejects(()=>f.service.execute({...input,planning:{...dates,readyAt:'2026-11-13T17:00:00+03:00'},previewId:preview.id}));
  await assert.rejects(()=>f.service.execute({...input,planning:{...dates,packingAt:'2026-11-13T21:00:00+03:00'},previewId:preview.id}));
  assert.equal(f.writers.roll.writes+f.writers.box.writes,0);
  const result=await f.service.execute({...input,previewId:preview.id});
  assert.equal(result.status,'verified');
  assert.deepEqual(f.store.meta('productionSupplies')[0].planning,{readyAt:'2026-11-13T15:00:00.000Z',packingAt:'2026-11-13T17:00:00.000Z',shipAt:'2026-11-14T09:00:00.000Z'});
  assert.equal(f.store.meta('productionSupplyOperations')[0].planning.readyAt,'2026-11-13T15:00:00.000Z');
  const before=f.writers.roll.writes+f.writers.box.writes;
  await f.service.execute({...input,previewId:preview.id});assert.equal(f.writers.roll.writes+f.writers.box.writes,before);
});
test("Assembly routing applies the named shop, extension and Xerox rounding", () => {
  const lines = [{article:"A(OZ)",quantity:7},{article:"B",quantity:7},{article:"C",quantity:1}];
  const candidates = [
    {article:"A(OZ)",primary:true,store:"1",machine:"2-GO",printExtension:"CBI"},
    {article:"A(OZ)",primary:true,store:"2",machine:"XEROX",printExtension:"X"},
    {article:"B",primary:true,store:"1",machine:"XEROX",printExtension:"X",sheetsPerUnit:"1",xeroxMultiplicity:"4"},
    {article:"C",primary:true,store:"1",machine:"УФ",printExtension:""},
  ];
  const [roll, box, missing] = routeAssemblyCatalogLines(lines, candidates, "OZON Проверка (1 магазин)");
  assert.deepEqual([roll.department, roll.store, roll.extension], ["roll", "1", "CBI"]);
  assert.deepEqual(box.rounding.choices.map(choice => choice.quantity), [4,8]);
  assert.equal(missing.department,null);
  assert.match(missing.issue,/расширение/);
});

