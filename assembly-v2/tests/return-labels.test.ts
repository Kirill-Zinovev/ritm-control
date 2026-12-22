import assert from "node:assert/strict";
import test from "node:test";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import type { LabelProduct } from "../shared/product-label-fields";
import { buildReturnLabelsPdf } from "../src/exports/return-labels";

const wb: LabelProduct = { market: "WB", sku: "TEST.A1234", name: "Набор WB", barcode: "2044882135692", store: "1", packaging: "" };
const ozon: LabelProduct = { market: "OZON", sku: "TEST.A5678", name: "Набор Ozon", barcode: "OZN6055940879", store: "2", packaging: "" };

test("PDF возвратов сохраняет размер, порядок и число этикеток и использует одно изображение на позицию", async (t) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNTcAAAAASUVORK5CYII=", "base64");
  const rendered: { width: number; height: number; text: string[] }[] = [];
  const noop = () => {};
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement(tag: string) {
      assert.equal(tag, "canvas");
      const text: string[] = [];
      const context = {
        save: noop, restore: noop, fillRect: noop, clearRect: noop, translate: noop, drawImage: noop,
        measureText: (value: string) => ({ width: value.length * 15 }),
        fillText: (value: string) => text.push(value),
      };
      return {
        width: 0, height: 0, getContext: () => context,
        toBlob(callback: (blob: Blob) => void) {
          rendered.push({ width: this.width, height: this.height, text });
          callback(new Blob([png], { type: "image/png" }));
        },
      };
    },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const pdf = await PDFDocument.load(await buildReturnLabelsPdf([{ product: wb, copies: 2 }, { product: ozon, copies: 1 }]));
  assert.equal(pdf.getPageCount(), 3);
  assert.equal(rendered.length, 2);
  for (const [index, product] of [wb, ozon].entries()) {
    assert.equal(rendered[index].width, 696);
    assert.equal(rendered[index].height, 480);
    assert.ok(rendered[index].text.includes(product.name));
    assert.ok(rendered[index].text.includes(product.barcode));
  }
  const imageRefs = pdf.getPages().map((page) => {
    assert.ok(Math.abs(page.getWidth() * 25.4 / 72 - 58) < 0.0001);
    assert.ok(Math.abs(page.getHeight() * 25.4 / 72 - 40) < 0.0001);
    const images = page.node.Resources()?.lookup(PDFName.XObject, PDFDict).values();
    assert.equal(images?.length, 1);
    return images[0].toString();
  });
  assert.equal(imageRefs[0], imageRefs[1]);
  assert.notEqual(imageRefs[1], imageRefs[2]);
});

test("PDF возвратов проверяет выбор и количество до подготовки файла", async () => {
  const row = { product: wb, copies: 1 };
  await assert.rejects(buildReturnLabelsPdf([]), /Выберите товары/);
  await assert.rejects(buildReturnLabelsPdf(Array.from({ length: 151 }, () => row)), /150 позиций/);
  await assert.rejects(buildReturnLabelsPdf([{ ...row, copies: 1.5 }]), /TEST\.A1234/);
  await assert.rejects(buildReturnLabelsPdf([{ ...row, copies: 1000 }]), /TEST\.A1234/);
  await assert.rejects(buildReturnLabelsPdf([{ ...row, copies: 999 }, { ...row, copies: 2 }]), /1000 этикеток/);
  await assert.rejects(buildReturnLabelsPdf([{ product: { ...wb, barcode: "" }, copies: 1 }]), /TEST\.A1234.*штрихкод/);
});
