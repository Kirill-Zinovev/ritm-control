const ARTICLE_LETTERS = "A-ZАВЕКМНОРСТУХ";
const ARTICLE_MARK = [
  String.raw`(?:(\d{1,2})\s*\/\s*(\d{1,2})\s*-\s*)?`,
  String.raw`([${ARTICLE_LETTERS}]{2}[0-9]{4}\s*\.\s*[${ARTICLE_LETTERS}][0-9]{4})`,
  String.raw`(?:\s*-\s*([A-ZА-ЯЁ]{0,2}\s*[0-9]{1,4}(?:\s*[xх×]\s*[0-9]{1,4})?))?`,
].join("");
const EXACT_MARK = new RegExp(`^${ARTICLE_MARK}$`, "iu");
const OCR_MARK = ARTICLE_MARK.replaceAll("[0-9]{4}", "[0-9OО]{4}")
  .replace(String.raw`\s*\.\s*`, String.raw`\s*[.,:·;\-]?\s*`);
const SCANNED_MARK = new RegExp(`(?<![\\p{L}\\d.])${OCR_MARK}(?![\\p{L}\\d.])`, "giu");
const CYRILLIC_LOOKALIKES = Object.fromEntries(
  Array.from("АВЕКМНОРСТУХ", (letter, index) => [letter, "ABEKMHOPCTYX"[index]]),
);
const MIN_CONFIDENCE = 55;
const REPAIR_CONFIDENCE = 75;
const MIN_ARTICLE_SYMBOL_CONFIDENCE = 90;
const MEAN_ARTICLE_SYMBOL_CONFIDENCE = 96;
const CAMERA_FRAME_SIZE = 1100;
const WHOLE_FRAME = [0, 0, 1, 1];
const CAMERA_BAND = [0, 0.1, 1, 0.8];
const OCR_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-./xXАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЭЮЯ×";

let workerPromise;
let scanInProgress = false;
let cameraFrame = 0;
let wideFrame = 0;

function normalizeText(text) {
  return text.normalize("NFKC").replace(/[‐‑‒–—−]/g, "-").trim();
}

function latinArticle(text) {
  return text.replace(/\s/g, "").toUpperCase()
    .replace(/[АВЕКМНОРСТУХ]/g, (letter) => CYRILLIC_LOOKALIKES[letter]);
}

function readMark(matches, rawMark, normalizedArticle) {
  const [, page, pages, articleText, formatText] = matches;
  const sheetNumber = page ? Number(page) : null;
  const sheetTotal = pages ? Number(pages) : null;
  if (sheetNumber !== null && (sheetNumber === 0 || sheetNumber > sheetTotal)) return null;

  const article = normalizedArticle ?? latinArticle(articleText);
  const format = formatText
    ? formatText.replace(/\s/g, "").toUpperCase().replace(/^А(?=\d)/, "A").replace(/[XХ×]/g, "x")
    : null;
  return { article, rawMark, sheetNumber, sheetTotal, format };
}

export function parseReturnMark(text) {
  if (typeof text !== "string" || text.length > 120 || /[\r\n]/.test(text.trim())) return null;
  const matches = EXACT_MARK.exec(normalizeText(text));
  return matches ? readMark(matches, text.trim()) : null;
}

function exactArticleConfidence(words, article) {
  const symbols = (words ?? []).flatMap(word => word.symbols ?? []);
  if (!symbols.length) return null;
  const characters = symbols.map(symbol => latinArticle(symbol.text));
  if (characters.some(character => character.length !== 1)) return null;
  const text = characters.join("");
  const articleStart = text.indexOf(article);
  if (articleStart === -1 || text.indexOf(article, articleStart + 1) !== -1) return null;
  const scores = symbols.slice(articleStart, articleStart + article.length).map(symbol => symbol.confidence);
  if (!scores.every(score => score >= MIN_ARTICLE_SYMBOL_CONFIDENCE)) return null;
  const average = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  return average >= MEAN_ARTICLE_SYMBOL_CONFIDENCE ? average : null;
}

function resultFromRecognition(data) {
  const lines = data.blocks?.flatMap((block) =>
    block.paragraphs.flatMap((paragraph) => paragraph.lines),
  ) ?? [];
  const recognizedLines = lines.length
    ? lines
    : (data.text || "").split("\n").map((text) => ({ text, confidence: data.confidence }));

  const candidates = new Map();
  let uncertainConfidence = null;
  for (const { text, confidence, words } of recognizedLines) {
    const line = normalizeText(text).replace(/-(?:[ \t]*-)+/g, "-");
    for (const match of line.matchAll(SCANNED_MARK)) {
      if (!Number.isFinite(confidence)) continue;
      const articleText = latinArticle(match[3]);
      const parts = /^([A-Z]{2})([0-9O]{4})([.,:·;\-]?)([A-Z])([0-9O]{4})$/.exec(articleText);
      if (!parts) continue;
      const [, prefix, leftDigits, separator, letter, rightDigits] = parts;
      const missingDot = separator !== ".";
      const zeroCount = ((leftDigits + rightDigits).match(/O/g) || []).length;
      const repaired = missingDot || zeroCount > 0;
      const repairAllowed = Boolean(match[1] && match[4]) && confidence >= REPAIR_CONFIDENCE
        && zeroCount <= 1 && !(missingDot && zeroCount);
      // The printed sheet number and format often lower the score of the whole line.
      // Only a completely matched article with individually reliable characters can bypass it.
      const articleConfidence = confidence >= MIN_CONFIDENCE ? confidence :
        (repaired ? null : exactArticleConfidence(words, articleText));
      if (articleConfidence === null || (repaired && !repairAllowed)) {
        uncertainConfidence = Math.max(uncertainConfidence ?? 0, confidence);
        continue;
      }
      const article = `${prefix}${leftDigits.replaceAll("O", "0")}.${letter}${rightDigits.replaceAll("O", "0")}`;
      const mark = readMark(match, match[0], article);
      if (!mark) continue;
      const candidate = candidates.get(mark.article);
      const score = articleConfidence + (repaired ? 0 : 10) + (mark.sheetNumber && mark.format ? 5 : 0);
      if (!candidate || score > candidate.score) {
        candidates.set(mark.article, { mark: { ...mark, confidence: articleConfidence }, score, repaired });
      }
    }
  }
  if (candidates.size > 1) return { status: "ambiguous", match: null, confidence: null, repaired: false };
  const candidate = candidates.values().next().value;
  if (candidate) return {
    status: "matched", match: candidate.mark, confidence: candidate.mark.confidence, repaired: candidate.repaired,
  };
  return {
    status: uncertainConfidence === null ? "unreadable" : "uncertain",
    match: null, confidence: uncertainConfidence, repaired: false,
  };
}

async function createLocalWorker() {
  const [engine, workerAsset, coreAsset] = await Promise.all([
    import("tesseract.js"),
    import("tesseract.js/dist/worker.min.js?url"),
    import("tesseract.js-core/tesseract-core-lstm.wasm.js?url"),
  ]);
  const worker = await engine.createWorker("eng+rus", 1, {
    workerPath: workerAsset.default,
    corePath: coreAsset.default,
    langPath: `${import.meta.env.BASE_URL}returns-ocr/tessdata-best-int-v1`,
    workerBlobURL: false,
    cacheMethod: "none",
    errorHandler: () => {},
  });
  return { worker, segmentation: engine.PSM, mode: null };
}

function getWorker() {
  workerPromise ??= createLocalWorker();
  return workerPromise;
}

function discardWorker(pending) {
  if (workerPromise !== pending) return;
  workerPromise = undefined;
  pending.then(({ worker }) => worker.terminate()).catch(() => {});
}

export async function prepareReturnScanner() {
  const pending = getWorker();
  try {
    await withinTime(pending, Date.now() + 28_000);
    if (!scanInProgress) {
      cameraFrame = 0;
      wideFrame = 0;
    }
  } catch (error) {
    discardWorker(pending);
    throw new Error("Не удалось запустить распознавание.", { cause: error });
  }
}

async function recognizeFrame(state, frame, mode, deadline) {
  if (state.mode !== mode) {
    await withinTime(state.worker.setParameters({
      tessedit_pageseg_mode: mode,
      tessedit_char_whitelist: OCR_ALPHABET,
      user_defined_dpi: "180",
    }), deadline);
    state.mode = mode;
  }
  const { data } = await withinTime(
    state.worker.recognize(frame, {}, { blocks: true, text: true }),
    deadline,
  );
  return resultFromRecognition(data);
}

async function withinTime(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Распознавание заняло слишком много времени.");
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Распознавание заняло слишком много времени.")),
          remaining,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function enhanceText(context, width, height) {
  const frame = context.getImageData(0, 0, width, height);
  const pixels = frame.data;
  const brightness = new Uint8Array(width * height);
  const histogram = new Uint32Array(256);
  for (let index = 0, pixel = 0; index < brightness.length; index += 1, pixel += 4) {
    const gray = Math.round(pixels[pixel] * 0.299 + pixels[pixel + 1] * 0.587 + pixels[pixel + 2] * 0.114);
    brightness[index] = gray;
    histogram[gray] += 1;
  }
  const cutoff = Math.floor(brightness.length * 0.01);
  let low = 0;
  let high = 255;
  for (let cumulative = histogram[low]; low < 255 && cumulative <= cutoff;) {
    low += 1;
    cumulative += histogram[low];
  }
  for (let cumulative = histogram[high]; high > 0 && cumulative <= cutoff;) {
    high -= 1;
    cumulative += histogram[high];
  }
  const contrast = 255 / Math.max(high - low, 30);
  for (let row = 2; row < height - 2; row += 1) {
    for (let col = 2; col < width - 2; col += 1) {
      const index = row * width + col;
      const gray = brightness[index];
      const around = (
        brightness[index - 2] + brightness[index + 2]
        + brightness[index - width * 2] + brightness[index + width * 2]
      ) / 4;
      const sharpened = (gray + (gray - around) * 0.65 - low) * contrast;
      const pixel = index * 4;
      pixels[pixel] = sharpened;
      pixels[pixel + 1] = sharpened;
      pixels[pixel + 2] = sharpened;
    }
  }
  context.putImageData(frame, 0, 0);
}

function prepareFrame(source, bounds, turns, maximizeDetail, limit = 1600, tilt = 0) {
  const [left, top, width, height] = bounds;
  const sourceWidth = source.width * width;
  const sourceHeight = source.height * height;
  const scale = Math.min(maximizeDetail ? 4 : 2, limit / Math.max(sourceWidth, sourceHeight));
  const drawWidth = Math.max(1, Math.round(sourceWidth * scale));
  const drawHeight = Math.max(1, Math.round(sourceHeight * scale));
  const rotated = turns % 2 !== 0;
  const angle = turns * Math.PI / 2 + tilt * Math.PI / 180;
  const padding = 12;

  const canvas = document.createElement("canvas");
  canvas.width = (tilt
    ? Math.ceil(drawWidth * Math.abs(Math.cos(angle)) + drawHeight * Math.abs(Math.sin(angle)))
    : (rotated ? drawHeight : drawWidth)) + padding * 2;
  canvas.height = (tilt
    ? Math.ceil(drawWidth * Math.abs(Math.sin(angle)) + drawHeight * Math.abs(Math.cos(angle)))
    : (rotated ? drawWidth : drawHeight)) + padding * 2;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Не удалось прочитать кадр.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.save();
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(angle);
  context.imageSmoothingQuality = "high";
  context.drawImage(
    source, source.width * left, source.height * top, sourceWidth, sourceHeight,
    -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight,
  );
  context.restore();
  if (maximizeDetail) enhanceText(context, canvas.width, canvas.height);
  return canvas;
}

function findVerticalPaperEdge(source) {
  const width = 96;
  const height = 48;
  const sample = document.createElement("canvas");
  sample.width = width;
  sample.height = height;
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const columnLight = new Float32Array(width);
  for (let row = 8; row < height - 8; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const pixel = (row * width + col) * 4;
      columnLight[col] += (data[pixel] * 0.299 + data[pixel + 1] * 0.587 + data[pixel + 2] * 0.114)
        / (height - 16);
    }
  }
  let edge = null;
  let strongestContrast = 36;
  for (let col = 7; col < width - 7; col += 1) {
    if (col >= width * 0.38 && col <= width * 0.62) continue;
    const before = (columnLight[col - 5] + columnLight[col - 4] + columnLight[col - 3]) / 3;
    const after = (columnLight[col + 3] + columnLight[col + 4] + columnLight[col + 5]) / 3;
    const turns = col > width / 2 ? 1 : -1;
    const [paper, background] = turns > 0 ? [before, after] : [after, before];
    if (paper < 148 || paper - background <= strongestContrast) continue;
    strongestContrast = paper - background;
    edge = { position: col / width, turns };
  }
  return edge;
}

function inkRange(counts, total) {
  const trim = Math.floor(total * 0.015);
  let low = 0;
  let high = counts.length - 1;
  for (let count = 0; low < high && count + counts[low] <= trim; low += 1) count += counts[low];
  for (let count = 0; high > low && count + counts[high] <= trim; high -= 1) count += counts[high];
  return [low, high + 1];
}

function findLabelInkBounds(source) {
  const scale = Math.min(1, 240 / Math.max(source.width, source.height));
  const sample = document.createElement("canvas");
  sample.width = Math.max(1, Math.round(source.width * scale));
  sample.height = Math.max(1, Math.round(source.height * scale));
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const { width, height } = sample;
  context.drawImage(source, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const columns = new Uint16Array(width);
  const rows = new Uint16Array(height);
  let total = 0;
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const pixel = (row * width + col) * 4;
      const light = data[pixel] * 0.299 + data[pixel + 1] * 0.587 + data[pixel + 2] * 0.114;
      if (light >= 170) continue;
      columns[col] += 1;
      rows[row] += 1;
      total += 1;
    }
  }
  if (total < 12 || total > width * height * 0.28) return null;
  const [inkLeft, inkRight] = inkRange(columns, total);
  const [inkTop, inkBottom] = inkRange(rows, total);
  const inkHeight = inkBottom - inkTop;
  const inkWidth = inkRight - inkLeft;
  if (inkHeight < 3 || inkWidth < 24 || inkWidth < inkHeight * 2.4 || inkHeight > height * 0.72) return null;

  const padding = Math.max(5, Math.round(inkHeight * 0.46));
  const left = Math.max(0, inkLeft - padding);
  const right = Math.min(width, inkRight + padding);
  const top = Math.max(0, inkTop - padding);
  const bottom = Math.min(height, inkBottom + padding);
  return [left / width, top / height, (right - left) / width, (bottom - top) / height];
}

function cropFrameToInk(frame, limit) {
  const bounds = findLabelInkBounds(frame);
  return bounds ? prepareFrame(frame, bounds, 0, true, limit) : frame;
}

function binarizeText(frame, threshold) {
  const context = frame.getContext("2d", { willReadFrequently: true });
  if (!context) return;
  const image = context.getImageData(0, 0, frame.width, frame.height);
  const { data } = image;
  for (let pixel = 0; pixel < data.length; pixel += 4) {
    const light = data[pixel] * 0.299 + data[pixel + 1] * 0.587 + data[pixel + 2] * 0.114;
    const value = light < threshold ? 0 : 255;
    data[pixel] = value;
    data[pixel + 1] = value;
    data[pixel + 2] = value;
  }
  context.putImageData(image, 0, 0);
}

function nextCameraAttempt(wide) {
  if (wide) {
    const threshold = wideFrame % 2 === 0 ? null : 130;
    wideFrame += 1;
    return {
      attempt: "wide", bounds: WHOLE_FRAME, mode: "SPARSE_TEXT", turns: 0, detail: false, cropInk: true, limit: 1250, threshold,
    };
  }
  const profiles = [
    { attempt: "line", bounds: WHOLE_FRAME, mode: "SINGLE_LINE", turns: 0, detail: false },
    { attempt: "contrast", bounds: WHOLE_FRAME, mode: "SINGLE_LINE", turns: 0, detail: true },
    { attempt: "contrast", bounds: CAMERA_BAND, mode: "SINGLE_LINE", turns: 0, detail: true, cropInk: true, limit: 1400 },
    { attempt: "tilted", bounds: WHOLE_FRAME, mode: "SINGLE_LINE", turns: 0, detail: true, cropInk: true, tilt: -9, threshold: 105 },
    { attempt: "tilted", bounds: WHOLE_FRAME, mode: "SINGLE_LINE", turns: 0, detail: true, cropInk: true, tilt: 9, threshold: 105 },
    { attempt: "vertical", bounds: WHOLE_FRAME, mode: "SINGLE_BLOCK", turns: 1, detail: true, cropInk: true },
    { attempt: "vertical", bounds: WHOLE_FRAME, mode: "SINGLE_BLOCK", turns: -1, detail: true, cropInk: true },
  ];
  const profile = profiles[cameraFrame % profiles.length];
  cameraFrame += 1;
  return profile;
}

export async function scanReturnFrame(imageCanvas, { wide = false, onObservation } = {}) {
  if (!imageCanvas?.width || !imageCanvas?.height || scanInProgress) return null;
  scanInProgress = true;
  const pending = getWorker();
  try {
    const state = await withinTime(pending, Date.now() + 28_000);
    const profile = nextCameraAttempt(wide);
    const limit = profile.limit ?? CAMERA_FRAME_SIZE;
    const prepared = prepareFrame(
      imageCanvas, profile.bounds, profile.turns, profile.detail, limit, profile.tilt,
    );
    const frame = profile.cropInk ? cropFrameToInk(prepared, limit) : prepared;
    if (profile.threshold && (profile.detail || frame !== prepared)) binarizeText(frame, profile.threshold);
    const result = await recognizeFrame(state, frame, state.segmentation[profile.mode], Date.now() + 8_000);
    const { status, confidence, repaired } = result;
    onObservation?.({ status, attempt: profile.attempt, confidence, repaired });
    if (result.match) cameraFrame = 0;
    return result.match;
  } catch (error) {
    discardWorker(pending);
    throw new Error("Распознавание остановилось. Можно переснять или ввести артикул вручную.", { cause: error });
  } finally {
    scanInProgress = false;
  }
}

export async function recognizeReturnMark(imageCanvas, { onProgress, cropped = false } = {}) {
  if (!imageCanvas?.width || !imageCanvas?.height) throw new Error("Кадр пустой.");
  if (scanInProgress) throw new Error("Дождитесь окончания распознавания.");
  scanInProgress = true;
  const deadline = Date.now() + 28_000;
  const pending = getWorker();

  try {
    onProgress?.(0.05);
    const state = await withinTime(pending, deadline);
    const { segmentation } = state;
    const edge = !cropped && imageCanvas.width >= imageCanvas.height
      ? findVerticalPaperEdge(imageCanvas)
      : null;
    const edgeAttempts = [];
    if (edge) {
      const left = edge.turns > 0 ? edge.position - 0.087 : edge.position - 0.012;
      const strip = [left, 0, 0.099, 1];
      const center = [left, 0.18, 0.099, 0.64];
      edgeAttempts.push(
        [center, edge.turns, segmentation.SINGLE_LINE, false],
        [center, edge.turns, segmentation.SINGLE_LINE, true],
        [strip, edge.turns, segmentation.SPARSE_TEXT, true],
      );
    }
    const attempts = cropped
      ? [
          [WHOLE_FRAME, 0, segmentation.SINGLE_LINE, true],
          [WHOLE_FRAME, 0, segmentation.SINGLE_LINE, false],
          [WHOLE_FRAME, 0, segmentation.SINGLE_LINE, false, true],
          [[0, 0, 1, 0.42], 0, segmentation.SINGLE_LINE, true, true],
          [[0, 0.58, 1, 0.42], 0, segmentation.SINGLE_LINE, true, true],
          [WHOLE_FRAME, 0, segmentation.SPARSE_TEXT, true],
          [WHOLE_FRAME, 1, segmentation.SPARSE_TEXT, true, true],
          [WHOLE_FRAME, -1, segmentation.SPARSE_TEXT, true, true],
        ]
      : [
          ...edgeAttempts,
          [WHOLE_FRAME, 0, segmentation.SPARSE_TEXT, false],
          [[0.66, 0, 0.34, 1], 1, segmentation.SPARSE_TEXT, false],
          [[0, 0, 0.34, 1], -1, segmentation.SPARSE_TEXT, false],
          [WHOLE_FRAME, 2, segmentation.SPARSE_TEXT, false],
        ];

    for (const [index, [bounds, turns, mode, detail, cropInk]] of attempts.entries()) {
      onProgress?.(0.22 + (index / attempts.length) * 0.7);
      const prepared = prepareFrame(imageCanvas, bounds, turns, detail);
      const frame = cropInk ? cropFrameToInk(prepared, 1350) : prepared;
      const result = await recognizeFrame(state, frame, mode, deadline);
      if (result.status === "ambiguous" || result.match) {
        onProgress?.(1);
        return result.match;
      }
    }

    onProgress?.(1);
    return null;
  } catch (error) {
    discardWorker(pending);
    throw new Error("Не удалось распознать кадр. Попробуйте ещё раз или введите артикул вручную.", { cause: error });
  } finally {
    scanInProgress = false;
  }
}
