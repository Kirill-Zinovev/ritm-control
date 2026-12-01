import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

let server, SupplyRoutingReview;
before(async () => {
  server = await createServer({ configFile: false, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    esbuild: { jsx: "automatic" }, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ SupplyRoutingReview } = await server.ssrLoadModule("/src/SupplyRoutingReview.tsx"));
});
after(async () => { await server?.close(); });

const row = { quantity: 6, plannedQuantity: 6, machine: "2-GO", department: "roll", issue: null,
  rounding: { choices: [{ direction: "down", quantity: 5 }, { direction: "up", quantity: 10 }] } };
const selected = Array.from({ length: 4 }, (_, index) => ({
  ...row, article: "SELECTED-" + index, plannedQuantity: 5, roundingDirection: "down",
}));
const skipped = { ...row, article: "SKIPPED", department: null, rounding: undefined };
const lines = [...selected, skipped, { ...row, article: "HIDDEN-1" }, { ...row, article: "HIDDEN-2" }];

function render(filter, values = lines) {
  return renderToStaticMarkup(createElement(SupplyRoutingReview, {
    name: "OZON Москва", lines: values, filter, disabled: false, checking: false,
    onFilterChange() {}, onChoose() {}, onRecheck() {},
  }));
}

test("the collapsed review exposes the count of hidden rounding choices", () => {
  const html = render("all");
  assert.match(html, /Нужно округлить <span>2<\/span>/u);
  assert.match(html, /Показать все позиции/u);
  assert.match(html, /SELECTED-0/u);
  assert.doesNotMatch(html, /HIDDEN-[12]/u);
});

test("the rounding filter displays all unresolved choices regardless of position", () => {
  const html = render("rounding");
  for (const article of ["HIDDEN-1", "HIDDEN-2"]) {
    assert.match(html, new RegExp(`Вниз до 5 шт\\. для ${article}`, "u"));
    assert.match(html, new RegExp(`Вверх до 10 шт\\. для ${article}`, "u"));
  }
  assert.doesNotMatch(html, /SELECTED-0|Показать все позиции/u);
  assert.doesNotMatch(render("all", lines.map(line => line.rounding ? {
    ...line, plannedQuantity: 5, roundingDirection: "down",
  } : line)), /Нужно округлить|Итог уточнится после округления/u);
});
