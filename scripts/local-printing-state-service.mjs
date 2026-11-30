const bridge = "https://ritm-print-state.internal";
const maxPositions = 25_000;

export function localPrintingStateService(getDatabase) {
  return async request => {
    const url = new URL(request.url);
    if (url.origin !== bridge || url.search || request.method !== "GET" ||
        !["/positions", "/revision"].includes(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    const db = await getDatabase();
    if ((await db.prepare("SELECT ready FROM printing_import WHERE singleton=1").first())?.ready !== 1)
      return new Response(null, { status: 503 });
    if (url.pathname === "/revision") {
      const counts = await db.prepare(
        "SELECT COUNT(*) AS positions, COALESCE(SUM(revision),0) AS revisions FROM printing_positions",
      ).first();
      return Response.json({ revision: `${counts.positions}:${counts.revisions}` });
    }
    const { results } = await db.prepare(`
      SELECT s.department, p.supply_id AS supplyId, p.row_id AS rowId,
        json_extract(p.payload,'$.rawUid') AS rawUid,
        json_extract(p.payload,'$.article') AS article,
        json_extract(p.payload,'$.taken') AS taken,
        p.plan, p.printed, p.cut, p.cut_available AS cutAvailable
      FROM printing_positions p JOIN printing_supplies s ON s.id=p.supply_id
      ORDER BY p.supply_id, p.row_id LIMIT ?
    `).bind(maxPositions + 1).all();
    if (results.length > maxPositions) return new Response(null, { status: 503 });
    return Response.json({ positions: results });
  };
}
