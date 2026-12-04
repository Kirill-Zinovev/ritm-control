import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { arkadyCardCaption, arkadyCardContent, arkadyMessageFields, layoutNoticePresentation } from "../worker/cloud/arkadyCards.js";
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

const approvedLayout = { kind: "approved", articles: [{ article: "MT0012.A0318", extension: "D" }],
  filePath: "\\\\ZZZ\\private\\MT0012.A0318(D).cdr" };

test("the approved layout card links Roll stock and shows the article, department and stock name without a file claim", () => {
  const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["roll"], sources: [
    { kind: "stock", id: "stock-1", name: "Запасы на склад · 02.12.2026", department: "roll" },
    { kind: "supply", id: "supply-1", name: "Поставка другого участка", department: "box" },
  ] });
  const model = arkadyCardContent({ presentation });
  assert.equal(model.subject, firstArticle);
  assert.equal(model.url, "https://zzz:8673/roll?stock=1");
  assert.deepEqual(model.locations, ["Запасы · 1", "Запасы на склад · 02.12.2026"]);
  assert.deepEqual(layoutArkadyCard(model, assets).lines, [
    "RITM", "/", "Макет готов к печати", firstArticle, "Участок · Рулонная печать",
    "Откуда макет", "Запасы · 1", "Запасы на склад · 02.12.2026", "Открыть запасы · Рулонная печать ↗",
  ]);
  assert.match(arkadyCardCaption(model), /https:\/\/zzz:8673\/roll\?stock=1/u);
  assert.doesNotMatch(JSON.stringify(model), /private|\.cdr|Файл найден/u);
});

test("approved notifications use only supported workplace links and keep the native fallback readable", () => {
  const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["box", "box"], sources: [
    { kind: "supply", id: "same-id", name: "OZON Москва 1-й магазин" },
    { kind: "stock", id: "same-id", name: "Срочные на 2 этаж" },
    { kind: "stock", id: "invalid-name", name: "\\\\ZZZ\\private-prod" },
  ] });
  assert.equal(presentation.url, "https://zzz:8673/box");
  assert.deepEqual(presentation.locations, ["Поставки · 1", "OZON Москва 1-й магазин", "Запасы · 1", "Срочные на 2 этаж"]);
  const fields = arkadyMessageFields({ presentation });
  assert.equal(fields.MESSAGE, "Макет готов к печати");
  assert.equal(fields.ATTACH.BLOCKS[0].GRID[0].VALUE, firstArticle);
  assert.match(JSON.stringify(fields), /Участок · Бокс/u);
  assert.deepEqual(fields.ATTACH.BLOCKS.slice(4, 6).map(block => block.GRID.map(entry => entry.NAME)), [["Поставки · 1"], ["Запасы · 1"]]);
  assert.equal(fields.ATTACH.BLOCKS.at(-1).GRID[0].LINK, presentation.url);
  assert.doesNotMatch(JSON.stringify(fields), /private-prod|\.cdr/u);
  assert.equal(arkadyCardContent({ presentation: { ...presentation, url: "https://zzz:8673/box?article=MT0012.A0318" } }), null);
});

test("the blue origins panel keeps separate supply and stock counts, one row per source and full names", () => {
  const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["roll"], sources: [
    { kind: "supply", id: "moscow", name: "OZON Москва · Магазин 1", department: "roll" },
    { kind: "supply", id: "moscow", name: "Повтор Москвы", department: "roll" },
    { kind: "stock", id: "stock-1", name: "Запасы на склад · 04.12.2026", department: "roll" },
    { kind: "supply", id: "rostov", name: "OZON Ростов · Магазин 2", department: "roll" },
  ] });
  const result = layoutArkadyCard(arkadyCardContent({ presentation }), assets);
  assert.deepEqual(result.lines.slice(5), ["Откуда макет", "Поставки · 2", "OZON Москва · Магазин 1",
    "OZON Ростов · Магазин 2", "Запасы · 1", "Запасы на склад · 04.12.2026", "Открыть участок · Рулонная печать ↗"]);
  assert.deepEqual(result.shownRows, [2, 1]);
  assert.equal(result.hiddenRows, 0);
  assert.ok(result.commands.some(command => command.kind === "rect" && command.color === "#e9f2fe"));
  assert.equal(arkadyCardCaption(presentation), "[URL=https://zzz:8673/roll]Открыть участок · Рулонная печать ↗[/URL]");
});

test("the approved count uses source identity, with overflow names linked in a bounded caption", () => {
  const veryLongName = "Длинное название поставки ".repeat(10).trim();
  const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["roll"], sources: [
    { kind: "supply", id: "1", name: "Одинаковое название" },
    { kind: "supply", id: "2", name: "Одинаковое название" },
    { kind: "supply", id: "3", name: veryLongName },
    ...Array.from({ length: 35 }, (_, i) => ({ kind: "supply", id: `extra-${i}`, name: `Дополнительная поставка ${i} [URL]` })),
    ...Array.from({ length: 5 }, (_, i) => ({ kind: "stock", id: `stock-${i}`, name: `Склад ${i + 1}` })),
  ] });
  const model = arkadyCardContent({ presentation });
  const result = layoutArkadyCard(model, assets);
  assert.deepEqual(result.shownRows, [3, 3]);
  assert.equal(result.hiddenRows, 37);
  assert.equal(result.lines.filter(line => line === "Одинаковое название").length, 2);
  assert.ok(result.lines.includes("Поставки · 38"));
  assert.ok(result.lines.includes("Запасы · 5"));
  assert.deepEqual(result.truncatedSources, [{kind:"supply",name:veryLongName}]);
  const caption = arkadyCardCaption(model, result.truncatedSources);
  assert.ok(caption.includes(veryLongName));
  assert.match(caption, /\[URL=https:\/\/zzz:8673\/roll\]Дополнительная поставка 0\s+URL ↗\[\/URL\]/u);
  assert.ok(caption.includes("[URL=https://zzz:8673/roll?stock=1]Склад 4 ↗[/URL]"));
  assert.doesNotMatch(caption, /\[URL\]/u);
  assert.ok(Buffer.byteLength(caption) <= 3200);
  assert.match(caption, /Ещё \d+ в Печати$/u);
});

test("the card distinguishes an explicit standalone task from an unspecified source", () => {
  const variants = [
    [[], "Источник не указан"],
    [[{kind:"standalone",id:"manual",name:"Без поставки"}], "Отдельное задание"],
  ];
  for (const [sources, note] of variants) {
    const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["box"], sources });
    assert.deepEqual(presentation.sourceGroups, []);
    assert.deepEqual(presentation.locations, [note]);
    assert.equal(presentation.sourceNote, note);
    assert.ok(layoutArkadyCard(presentation, assets).lines.includes(note));
    assert.ok(arkadyMessageFields({ presentation }).ATTACH.BLOCKS.some(block => block.MESSAGE === note));
  }
});

test("a shared approved notice opens the exact article in the catalog", () => {
  const presentation = layoutNoticePresentation({ ...approvedLayout, departments: ["box", "roll"] });
  const url = new URL(presentation.url);
  assert.equal(url.pathname, "/layouts");
  assert.equal(url.searchParams.get("view"), "catalog");
  assert.equal(url.searchParams.get("article"), "MT0012.A0318");
  assert.equal(url.searchParams.get("task"), '["MT0012.A0318","D"]');
  assert.equal(presentation.description, "Участки · Бокс · Рулонная печать");
  assert.ok(arkadyCardContent({ presentation }));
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
