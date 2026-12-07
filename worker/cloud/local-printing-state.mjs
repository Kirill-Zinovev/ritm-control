import { projectLocalPrintingProgress } from "./local-printing-progress.mjs";

const bridge = "https://ritm-print-state.internal";
const validRevision = /^\d+:\d+$/;
const availablePositions = rows => Array.isArray(rows) && rows.length <= 25_000;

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

export async function readLocalPrintingState(snapshot, service, { includeRevision = false } = {}) {
  const project = (positions, state, revision) => {
    const result = projectLocalPrintingProgress(snapshot, positions, { allowArchiveHolds: includeRevision && revision !== null });
    return { ...result, localPrinting: { ...result.localPrinting, state, ...(includeRevision && { revision }) } };
  };
  if (includeRevision && service) {
    try {
      const response = await service.fetch(bridge + "/snapshot");
      if (response.ok) {
        const { positions, revision } = await response.json();
        return availablePositions(positions)
          ? project(positions, "ready", validRevision.test(revision) ? revision : null)
          : project([], "unavailable", null);
      }
      if (response.status !== 404) return project([], "unavailable", null);
    } catch { return project([], "unavailable", null); }
  }

  // The baseline office bridge does not support the atomic route.
  let positions = [];
  let state = "unavailable";
  const before = includeRevision ? await localPrintingRevision(service) : null;
  if (service) {
    try {
      const response = await service.fetch(bridge + "/positions");
      if (response.ok) {
        const result = await response.json();
        if (availablePositions(result.positions)) {
          positions = result.positions;
          state = "ready";
        }
      }
    } catch {
      // Unknown work remains unknown until the persisted positions can be read.
    }
  }
  // The positions and revision are served separately. If a write overlaps the
  // read, the client can use the rows but must verify again against the probe.
  const after = includeRevision && state === "ready" ? await localPrintingRevision(service) : null;
  const revision = before === after ? after : null;
  return project(positions, state, revision);
}
