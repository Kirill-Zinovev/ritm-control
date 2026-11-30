import { projectLocalPrintingProgress } from "./local-printing-progress.mjs";

const bridge = "https://ritm-print-state.internal";
const validRevision = /^\d+:\d+$/;

export async function localPrintingRevision(service) {
  if (service == null) return null;
  try {
    const result = await service.fetch(bridge + "/revision");
    if (result.ok) {
      const { revision } = await result.json();
      if (validRevision.test(revision)) return revision;
    }
  } catch {
    // Polling is retried when the local Printing process becomes available.
  }
  return null;
}

export async function readLocalPrintingState(snapshot, service) {
  let positions = [];
  let state = "unavailable";
  if (service) {
    try {
      const response = await service.fetch(bridge + "/positions");
      if (response.ok) {
        const result = await response.json();
        if (Array.isArray(result.positions) && result.positions.length <= 25_000) {
          positions = result.positions;
          state = "ready";
        }
      }
    } catch {
      // Unknown work remains unknown until the persisted positions can be read.
    }
  }
  const result = projectLocalPrintingProgress(snapshot, positions);
  return { ...result, localPrinting: { ...result.localPrinting, state } };
}
