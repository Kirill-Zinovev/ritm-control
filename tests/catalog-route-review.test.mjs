import assert from "node:assert/strict";
import test from "node:test";
import { previewCatalogRoute } from "../worker/cloud/catalogRouteReview.mjs";

const shipmentId = "RITM-SUPPLY-759ada54-0f38-47f0-b13e-945a09dab172";
const stockId = "ritm-stock-8b034e40-9d6f-4656-8a3c-7fbead0b24b0:1";
const stockBoxId = stockId.slice(0, -1) + "2";
const rollDoc = "RITM_LOCAL_D1_ROLL_PRINTING";
const boxDoc = "RITM_LOCAL_D1_BOX_PRINTING";
const sku = "PT0003.A0007";
const shipment = {
  id: shipmentId, name: "OZON Москва (1 магазин)", catalogStores: { [sku]: "1" },
  parts: [{ department: "roll", documentId: rollDoc, sheetId: 31 }, { department: "box", documentId: boxDoc, sheetId: 32 }],
};
const supply = {
  assemblyShipmentId: shipmentId, sourceId: "roll-printing", spreadsheetId: rollDoc, sheetId: 31,
  uid: "31::original-key", rawUid: "original-key", row: 5, quantity: 105, article: sku,
  machine: "2-GO", extension: "CBI", shop: "1",
};
const stock = { rawUid: "stock-one", article: sku + "(OZ)", shop: "1", quantity: 105, machine: "2-GO", extension: "CBI" };
const stockList = { id: stockId, name: "Запасы склад · Заявка №6", department: "roll", destination: "warehouse", orders: [stock] };
const input = {
  sku, market: "OZON", store: "1",
  before: { machine: "2-GO", printExtension: "CBI" },
  after: { machine: "XEROX", printExtension: "X", sheetsPerUnit: "2", xeroxMultiplicity: "4" },
};

function fixture({ orders = [supply], lists = [stockList], printWork = false, missingAssembly = false, stockProgress = 0,
  stockArticle = stock.article, printingRoute = { machine: "2-GO", extension: "CBI" }, samples = [shipment] } = {}) {
  const calls = [];
  const options = {
    readSupplies: async () => ({ value: { supplies: orders }, localSupplies: samples }),
    readStocks: async (_store, department) => ({ lists: lists.filter(list => list.department === department) }),
    readFacts: async () => new Map([[JSON.stringify([stockId, stock.rawUid]), {
      department: "roll", rowId: "print-stock-one", article: stockArticle, plan: 105, printed: stockProgress, cut: 0, taken: 0,
    }]]),
    sendPrinting: async (_bindings, source) => {
      calls.push(source);
      return {
        article: source.kind ? stockArticle : sku, plan: source.kind ? 105 : orders[0].quantity,
        expectedRevision: 7, hasWork: printWork, ...printingRoute,
        ...(source.kind && { kind: "stock", rawUid: stock.rawUid, destination: stockList.destination, listName: stockList.name }),
      };
    },
    readProof: async (_bindings, { shipmentId, externalId }, _fetcher, { allowReady }) => {
      assert.equal(allowReady, true);
      return missingAssembly ? null : {
        supplyId: shipmentId, positionId: externalId, sku, market: "OZON", store: "1",
        plan: orders[0].quantity, active: true, ready: true, hasWork: false, packed: 0, sent: 0, cartons: [],
      };
    },
  };
  return { calls, preview: change => previewCatalogRoute({}, {}, change ?? input, options) };
}

test("lists scoped supply and stock rows with exact source revisions and Xerox rounding", async () => {
  const otherStock = { ...stock, rawUid: "stock-other", shop: "2" };
  const { preview, calls } = fixture({ lists: [{ ...stockList, orders: [stock, otherStock] }] });
  const { status, rows } = await preview();
  assert.equal(status, "ready");
  assert.deepEqual(rows.map(({ kind, from, to, lower, upper, sourceRevision, sourceRowId, targetSupplyId }) =>
    [kind, from, to, lower, upper, sourceRevision, sourceRowId, targetSupplyId]), [
    ["supply", "roll", "box", 104, 106, 7, "31::original-key:5", boxDoc + ":32"],
    ["stock", "roll", "box", 104, 106, 7, "print-stock-one", stockBoxId],
  ]);
  assert.equal(rows[1].sourceRawUid, stock.rawUid);
  assert.deepEqual(rows.map(row => [row.fromCode, row.toCode, row.quantity, row.step, row.sheetsPerUnit, row.multiplicity]),
    [["CBI", "X", 105, 2, 2, 4], ["CBI", "X", 105, 2, 2, 4]]);
  assert.deepEqual(calls, [
    { supplyId: rollDoc + ":31", rowId: "31::original-key:5" },
    { supplyId: stockId, rowId: "print-stock-one", kind: "stock" },
  ]);
  assert.deepEqual((await preview()).rows, rows);
});

test("same-department changes show the current plan when already compatible", async () => {
  const { preview } = fixture({ lists: [], orders: [{ ...supply, quantity: 105 }] });
  const { rows: [row] } = await preview({ ...input, after: { machine: "УФ", printExtension: "D", rollMultiplicity: "15" } });
  assert.deepEqual([row.from, row.to, row.fromCode, row.toCode, row.targetSupplyId, row.step, row.lower, row.upper],
    ["roll", "roll", "CBI", "D", rollDoc + ":31", 15, undefined, undefined]);
});

test("reapplying a saved route verifies the actual legacy route and exposes a quantity-only option", async () => {
  const saved = { machine: "2-GO", printExtension: "CBI", rollMultiplicity: "6" };
  const reapply = { ...input, before: saved, after: saved, reapply: true };
  const old = { ...supply, sourceId: "box-printing", spreadsheetId: boxDoc, sheetId: 32, uid: "32::original-key",
    quantity: 10, machine: "XEROX", extension: "X" };
  const { preview } = fixture({ orders: [old], printingRoute: { machine: "XEROX", extension: "X" } });
  assert.deepEqual((await preview({ ...reapply, reapply: undefined })).rows, []);
  const { rows } = await preview(reapply);
  assert.deepEqual(rows.map(({ kind, fromMachine, fromCode, toCode, step, lower, upper, sourceRevision, blocked }) =>
    [kind, fromMachine, fromCode, toCode, step, lower, upper, sourceRevision, blocked]), [
    ["supply", "XEROX", "X", "CBI", 6, 6, 12, 7, undefined],
    ["stock", "2-GO", "CBI", "CBI", undefined, undefined, undefined, undefined, "source_route_changed"],
  ]);
  const unchanged = await fixture().preview(reapply);
  assert.deepEqual(unchanged.rows.map(({ fromMachine, fromCode, toCode, sourceRevision }) =>
    [fromMachine, fromCode, toCode, sourceRevision]), [["2-GO", "CBI", "CBI", 7], ["2-GO", "CBI", "CBI", 7]]);
  const unconfirmed = await fixture({ orders: [old], lists: [] }).preview(reapply);
  assert.equal(unconfirmed.rows[0].blocked, "source_route_changed");
  const noTarget = await fixture({ orders: [old], lists: [], samples: [{ ...shipment, parts: [shipment.parts[1]] }] }).preview(reapply);
  assert.equal(noTarget.rows[0].blocked, "target_list_unconfirmed");
});

test("blocks started, unconfirmed and duplicate rows without exposing rounding actions", async () => {
  const started = fixture({ printWork: true, stockProgress: 1 });
  assert.deepEqual((await started.preview()).rows.map(row => [row.blocked, row.lower]), [
    ["printing_started", undefined], ["printing_started", undefined],
  ]);
  const noAssembly = fixture({ missingAssembly: true, lists: [] });
  assert.equal((await noAssembly.preview()).rows[0].blocked, "assembly_unconfirmed_or_started");
  const target = { ...stockList, id: stockBoxId, department: "box" };
  const conflict = fixture({ lists: [stockList, target] });
  assert.equal((await conflict.preview()).rows.find(row => row.sourceSupplyId === stockId).blocked, "target_position_conflict");
});

test("preserves the article row when the only smaller multiple would be zero", async () => {
  const { preview } = fixture({ lists: [], orders: [{ ...supply, quantity: 1 }] });
  const { rows: [row] } = await preview();
  assert.equal(row.lower, undefined);
  assert.equal(row.upper, 2);
});

test("missing Xerox data permits an unchanged supply move only, with work checks", async () => {
  const request = { ...input, after: { ...input.after, sheetsPerUnit: "", xeroxMultiplicity: "" } };
  const { rows } = await fixture().preview(request);
  assert.equal(rows[0].blocked, undefined);
  assert.equal(rows[0].step, undefined);
  assert.equal(rows[1].blocked, "target_multiplicity_missing");
  assert.equal((await fixture({ printWork: true }).preview(request)).rows[0].blocked, "printing_started");
});

test("WB stock is reviewed only for its own marketplace and store", async () => {
  const { preview } = fixture({orders:[], stockArticle:sku, lists:[{...stockList,orders:[{...stock,article:sku,catalogMarket:"WB"}]}]});
  assert.equal((await preview()).rows.length,0);
  assert.equal((await preview({...input,market:"WB",store:"2"})).rows.length,0);
  const {rows} = await preview({...input,market:"WB"});
  assert.equal(rows.length,1);
  assert.equal(rows[0].blocked,undefined);
});
