import { CloudError } from './access.js';
import { readAssemblyDispatchReport } from './assemblyDispatchReport.js';
import { localProductionBaseline, localProductionReport, readLocalProductionReportRevision } from './localProductionReport.js';

// The local deployment provides only a verifier. No browser session is accepted.
const unavailable = () => new CloudError('planner_work_unavailable', 'Не удалось подтвердить текущую работу по поставкам Ozon.', 503);

export async function authorizePlannerWork(request, expected = '') {
  const forbidden = () => new CloudError('planner_work_forbidden', 'Служебный доступ планировщика не подтверждён.', 403);
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') || '')?.[1];
  if (!/^[a-f0-9]{64}$/.test(expected) || request.method !== 'GET' ||
      new URL(request.url).search || !token) throw forbidden();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  const actual = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  let different = 0;
  for (let index = 0; index < expected.length; index++) different |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  if (different) throw forbidden();
}

export async function readPlannerWork(bindings, store, fetcher) {
  const { buildDispatchPositions, dispatchSupplyIds, plannerExportRows } = await import('../../src/dispatchControlData.ts');
  const report = await localProductionReport(bindings, store, await localProductionBaseline(bindings, store),
    { fetcher, includeRevision: true });
  if (!report.ok || report.schemaVersion !== 2 || report.stale || report.refreshFailed || report.refreshInProgress ||
      !report.productionRevision || !Array.isArray(report.supplies) || !Array.isArray(report.sheets)) throw unavailable();
  const positions = buildDispatchPositions(report).filter(row => row.market === 'OZON' &&
    /^ozon\b/i.test(row.supplyName.trim()));
  const ids = dispatchSupplyIds(positions);
  const facts = [];
  let revision, checkedAt;
  for (let offset = 0; offset < ids.length; offset += 100) {
    const result = await readAssemblyDispatchReport({ supplyIds: ids.slice(offset, offset + 100) }, bindings, { fetcher });
    if (revision !== undefined && revision !== result.revision) throw unavailable();
    revision = result.revision;
    if (!checkedAt || result.checkedAt < checkedAt) checkedAt = result.checkedAt;
    facts.push(...result.rows);
  }
  if (report.productionRevision !== await readLocalProductionReportRevision(bindings, store)) throw unavailable();
  const rows = plannerExportRows(positions, facts);
  return { ok: true, schemaVersion: 1, checkedAt: checkedAt ?? new Date().toISOString(), rows };
}
