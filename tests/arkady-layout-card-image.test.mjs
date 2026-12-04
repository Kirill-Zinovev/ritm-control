import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { layoutArkadyCard, loadArkadyRenderAssets } from "../worker/cloud/arkadyCardImage.js";

const assets = await loadArkadyRenderAssets({
  async fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(await readFile(new URL("../public" + path, import.meta.url)));
  },
});
const firstArticle = "MT0012.A0318(D)";

test("the Arkady designer card keeps the original title and caps the visible list", () => {
  const articles = [firstArticle, ...Array.from({ length: 19 }, (_, i) => `DM0001.A${1000 + i}(CBI)`)];
  const result = layoutArkadyCard({
    type: "layout",
    kind: "request",
    heading: "Нужны макеты",
    subject: "OZON Москва",
    description: "Кирилл, подготовь макеты для поставки.",
    articles,
    articleCount: articles.length,
    linkLabel: "Открыть задачи",
  }, assets);
  assert.deepEqual(result.lines, [
    "RITM", "/", "Нужны макеты", "20 артикулов", "OZON Москва",
    "Кирилл, подготовь макеты для поставки.", ...articles.slice(0, 8),
    "Ещё 12 артикулов в списке задач", "Открыть задачи ↗",
  ]);
  assert.deepEqual(result.shownRows, [8]);
  assert.equal(result.hiddenRows, 12);
  assert.equal(result.commands[0].color, "#152b3e");
  assert.ok(result.height <= 2000);
});

test("the Arkady reviewer card reserves the green file status for a verified basename", () => {
  const model = {
    type: "layout",
    kind: "review",
    heading: "Макет на проверке",
    subject: firstArticle,
    description: "Кирилл передал макет на проверку.",
    linkLabel: "Открыть проверку",
  };
  const verified = layoutArkadyCard({ ...model, fileName: firstArticle + ".cdr" }, assets);
  assert.deepEqual(verified.lines.slice(-3), [firstArticle + ".cdr", "Файл найден", "Открыть проверку ↗"]);
  assert.ok(verified.commands.some(command => command.name === "document"));
  const noFile = layoutArkadyCard(model, assets);
  assert.ok(!noFile.lines.includes("Файл найден"));
  assert.ok(!noFile.commands.some(command => command.name === "file-verified"));
});

test("long layout card fields stay inside the image with a visible truncation mark", () => {
  const value = "АРТИКУЛ".repeat(34);
  const articles = Array(30).fill(value);
  const result = layoutArkadyCard({
    type: "layout",
    kind: "request",
    heading: "Нужны макеты",
    subject: value,
    description: value,
    articles,
    articleCount: articles.length,
    linkLabel: "Открыть задачи",
  }, assets);
  assert.ok(result.height <= 2000);
  assert.ok(result.lines.some(line => line.endsWith("…")));
  assert.equal(result.lines.at(-1), "Открыть задачи ↗");
  for (const command of result.commands.filter(command => command.kind === "text")) {
    const font = assets.fonts[command.style];
    const width = Array.from(command.value).reduce((sum, char) => sum + font.glyphs[char].advance, 0);
    assert.ok(command.x + width <= result.width);
    assert.ok(command.y + font.size <= result.height);
  }
});
