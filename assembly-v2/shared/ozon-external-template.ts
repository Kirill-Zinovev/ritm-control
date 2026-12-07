import type { WbExternalCarton } from "./wb-external-shipment";

export const ozonExternalTemplateLimit = 10_000_000;
export const ozonExternalTemplateType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export function ozonTemplateCartonScope(cartons: readonly WbExternalCarton[]) {
  return JSON.stringify(cartons.map(({ code, codeKind }) => JSON.stringify([codeKind ?? "barcode", code])).sort());
}
