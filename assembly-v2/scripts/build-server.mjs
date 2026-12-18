import { build } from "esbuild";
import { cp, mkdir, readFile } from "node:fs/promises";

async function wbReturnReference(path) {
  if (!path) return {};
  const { format, cards } = JSON.parse(await readFile(path, "utf8"));
  if (format !== 1 || !Array.isArray(cards) || !cards.length || cards.length > 60_000)
    throw new Error("Invalid WB cards export for Returns.");
  const index = new Map();
  for (const { wbId, store, sku, barcodes } of cards) {
    if (typeof wbId !== "string" || !/^[1-9]\d{2,19}$/.test(wbId) || index.has(wbId) ||
        !["1", "2"].includes(store) || typeof sku !== "string" || !/^[\p{L}\d._()/-]{1,150}$/u.test(sku) ||
        !Array.isArray(barcodes) || !barcodes.length || barcodes.length > 100 ||
        barcodes.some((barcode) => typeof barcode !== "string" || !/^\d{6,30}$/.test(barcode))) {
      throw new Error("Invalid WB card identity for Returns.");
    }
    index.set(wbId, { entryId: JSON.stringify(["WB", store, sku]), barcodes });
  }
  console.log(`WB code reference for Returns: ${index.size} cards`);
  return Object.fromEntries(index);
}

await mkdir("dist/server", { recursive: true });
await build({
  entryPoints: ["server/worker.ts"],
  outfile: "dist/server/index.js",
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  minify: true,
  define: {
    __AV2_WB_RETURN_REFERENCE__: JSON.stringify(await wbReturnReference(process.env.RITM_WB_RETURN_REFERENCE)),
  },
});
await mkdir("dist/.openai", { recursive: true });
await cp(".openai/hosting.json", "dist/.openai/hosting.json");
