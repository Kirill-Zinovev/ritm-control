import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CatalogListItem } from "../shared/catalog";
import { emptyCatalogProduct } from "../shared/catalog-editor";
import { catalogGroupedItem } from "../shared/catalog-family";

test("catalog table and tiles show a shared shop once and retain each marketplace label", async () => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../src/CatalogResults.tsx", import.meta.url))],
    platform: "node", format: "cjs", bundle: true, write: false,
    jsx: "automatic", external: ["react", "react-dom", "react/jsx-runtime"],
    loader: { ".css": "empty" },
  });
  const evaluated = { exports: {} as typeof import("../src/CatalogResults") };
  new Function("require", "module", "exports", bundled.outputFiles[0].text)(
    createRequire(import.meta.url), evaluated, evaluated.exports,
  );
  const { CatalogResults } = evaluated.exports;
  const member = (market: CatalogListItem["market"], store: string, hasLabel: boolean): CatalogListItem => {
    const sku = market === "WB" ? "PT0001.A0279" : "PT0001.A0279(OZ)";
    return {
      ...emptyCatalogProduct(), sku, market, store, id: JSON.stringify([market, store, sku]),
      importId: "catalog", name: "Наклейки", hasLabel,
    };
  };
  for (const layout of ["table", "tiles"] as const) {
    const render = (wbStore: string, ozonStore: string, isNew = false) => {
      const item = catalogGroupedItem("PT0001.A0279", [member("WB", wbStore, true), member("OZON", ozonStore, false)]);
      item.family = { ...item.family, isNew, firstSeenAt: isNew ? "2026-12-24T11:00:00.000Z" : null };
      const markup = renderToStaticMarkup(createElement(CatalogResults, {
        items: [item], layout, onReview: () => undefined,
      }));
      assert.match(markup, /market-pill wb">WB</u);
      assert.match(markup, /market-pill ozon">OZON</u);
      assert.equal((markup.match(/class="catalog-label-state"/gu) ?? []).length, 2);
      assert.match(markup, /aria-label="Этикетка есть"/u);
      assert.match(markup, /aria-label="Без этикетки"/u);
      return { markup, text: markup.replace(/<[^>]*>/gu, "") };
    };
    const shared = render("1", "1");
    assert.equal((shared.text.match(/Магазин 1/gu) ?? []).length, 1, layout);
    assert.doesNotMatch(shared.markup, /class="[^"]*catalog-family-shop-warning/u);
    assert.doesNotMatch(shared.markup, /class="catalog-new-badge"/u);
    const fresh = render("1", "1", true);
    assert.equal((fresh.markup.match(/class="catalog-new-badge"/gu) ?? []).length, 1, layout);
    assert.match(fresh.markup, /Новый товар, добавлен за последние 7 дней/u);

    const mismatch = render("1", "2");
    assert.match(mismatch.text, /Магазины 1, 2/u);
    assert.equal((mismatch.markup.match(/class="[^"]*catalog-family-shop-warning"/gu) ?? []).length, 1);
    assert.match(mismatch.markup, /WB · PT0001\.A0279: Магазин 1; OZON · PT0001\.A0279\(OZ\): Магазин 2/u);

    const partial = render("1", "");
    assert.equal((partial.text.match(/Магазин 1/gu) ?? []).length, 1);
    assert.match(partial.text, /Не у всех указан/u);
    assert.match(partial.markup, /OZON · PT0001\.A0279\(OZ\): магазин не указан/u);

    const missing = render("", "");
    assert.equal((missing.text.match(/Магазин не определён/gu) ?? []).length, 1);
    assert.equal((missing.markup.match(/class="[^"]*catalog-family-shop-warning"/gu) ?? []).length, 1);
  }
});
