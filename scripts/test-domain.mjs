import ts from "typescript";
import { copyFileSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

mkdirSync(".checks/shared", { recursive: true });
copyFileSync("shared/productionPlanning.js", ".checks/shared/productionPlanning.mjs");
mkdirSync(".checks/src", { recursive: true });
copyFileSync("src/cityAtlasData.json", ".checks/src/cityAtlasData.json");

for (const file of [
  "src/productionForecastModel",
  "src/productionForecastData",
  "src/productionRateEstimate",
  "src/productionProcessFacts",
  "src/supplyCalendarAxis",
  "src/globalCalendar",
  "src/dailySupplyIndex",
  "tests/production-process.test",
  "tests/production-rate-estimate.test",
  "tests/production-forecast.test",
  "tests/global-calendar.test",
  "tests/daily-supply-calendar.test",
  "src/model",
  "src/demo",
  "src/importer",
  "src/csv",
  "src/supplySpreadsheet",
  "src/liveSupplyProgress",
  "src/liveSupplyMarketplace",
  "src/supplyPriority",
  "src/supplyLockState",
  "src/supplyDirectionData",
  "src/cityAtlas",
  "src/productionData",
  "src/dispatchControlData",
  "src/machineWorkloadData",
  "src/arkadyAssistantData",
  "src/arkadyAttentionData",
  "src/arkadySupplySummaryData",
  "src/assemblyCoefficient",
  "tests/domain.test",
  "tests/supply-workflow.test",
  "tests/live-supply-progress.test",
  "tests/live-supply-marketplace.test",
  "tests/supply-lock-state.test",
  "tests/supply-directions.test",
  "tests/city-atlas.test",
  "tests/assembly-coefficient.test",
  "tests/production-data.test",
  "tests/dispatch-control-data.test",
  "tests/machine-workload-data.test",
  "tests/arkady-assistant-data.test",
  "tests/arkady-attention-data.test",
  "tests/arkady-supply-summary.test",
]) {
  mkdirSync(".checks/" + file.slice(0, file.lastIndexOf("/")), {
    recursive: true,
  });
  const source = readFileSync(file + ".ts", "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  writeFileSync(
    ".checks/" + file + ".mjs",
    result.replace(
      /from (["'])(\.[^"']+)\1/g,
      (match, quote, path) => path.endsWith(".json") ? match : `from ${quote}${path}.mjs${quote}`,
    ),
  );
}
const result = spawnSync(
  process.execPath,
  [
    "--test",
    ".checks/tests/production-forecast.test.mjs",
    ".checks/tests/global-calendar.test.mjs",
    ".checks/tests/daily-supply-calendar.test.mjs",
    ".checks/tests/production-rate-estimate.test.mjs",
    ".checks/tests/production-process.test.mjs",
    ".checks/tests/domain.test.mjs",
    ".checks/tests/supply-workflow.test.mjs",
    ".checks/tests/live-supply-progress.test.mjs",
    ".checks/tests/live-supply-marketplace.test.mjs",
    ".checks/tests/supply-lock-state.test.mjs",
    ".checks/tests/supply-directions.test.mjs",
    ".checks/tests/city-atlas.test.mjs",
    ".checks/tests/assembly-coefficient.test.mjs",
    ".checks/tests/production-data.test.mjs",
    ".checks/tests/dispatch-control-data.test.mjs",
    ".checks/tests/machine-workload-data.test.mjs",
    ".checks/tests/arkady-assistant-data.test.mjs",
    ".checks/tests/arkady-attention-data.test.mjs",
    ".checks/tests/arkady-supply-summary.test.mjs",
  ],
  {
    stdio: "inherit",
  },
);
process.exitCode = result.status ?? 1;
