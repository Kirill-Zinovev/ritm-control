const maxJobs = 100;
const allowedOutcomes = new Set(["updated", "started", "blocked"]);

export function createLocalCatalogGeometryReport(deadline = Date.now() + 2_500) {
  const jobs = new Map();
  let complete = true;
  return {
    hasTime() {
      if (Date.now() < deadline) return true;
      complete = false;
      return false;
    },
    partial() { complete = false; },
    add(kind, { supplyId, rowId, title, department, article }, outcome, reason) {
      if (!["supply", "stock"].includes(kind) || !["box", "roll"].includes(department) ||
          ![supplyId, rowId, title].every(value => typeof value === "string" && value.trim()) ||
          !allowedOutcomes.has(outcome)) {
        complete = false;
        return;
      }
      const key = JSON.stringify([kind, supplyId, rowId]);
      jobs.set(key, { kind, supplyId, rowId, title, department, outcome,
        ...(typeof article === "string" && article.trim() && { article }), ...(reason && { reason }) });
    },
    finish() {
      const totals = { updated: 0, started: 0, blocked: 0 };
      for (const { outcome } of jobs.values()) totals[outcome]++;
      return { jobs: [...jobs.values()].slice(0, maxJobs), ...totals, ...(!complete && { complete: false }) };
    },
  };
}

export function reportGeometryReceipt(report, kind, row, status) {
  if (!report) return;
  if (status === "applied" || status === "already-applied") report.add(kind, row, "updated");
  else if (status === "source-work-exists") report.add(kind, row, "started", "work-exists");
  else {
    const reason = status === "geometry-plan-incompatible" ? "plan-incompatible"
      : status === "counterpart-article-exists" || status === "counterpart-ambiguous" ? "duplicate"
        : status === "source-changed" ? "source-changed" : "position-unconfirmed";
    report.add(kind, row, "blocked", reason);
  }
}
