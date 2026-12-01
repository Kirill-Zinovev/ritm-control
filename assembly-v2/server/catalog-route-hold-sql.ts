// The (kind,entity_id) index serves the exact position prefix and the
// terminal audit lookup. A retired row remains unavailable to later imports.
export function activeCatalogRouteHold(positionId: string): string {
  return `select hold."after" from av2_quality_repairs hold
    where hold.kind='catalog.route.hold'
      and hold.entity_id>=${positionId}||':' and hold.entity_id<${positionId}||';'
      and not exists(select 1 from av2_quality_repairs terminal
        where terminal.kind in ('catalog.route.release','catalog.route.retire') and terminal.entity_id=hold.entity_id)
    limit 1`;
}

export function retiredCatalogRoute(positionId: string): string {
  return `exists(select 1 from av2_quality_repairs retired
    where retired.kind='catalog.route.retire'
      and retired.entity_id>=${positionId}||':' and retired.entity_id<${positionId}||';')`;
}

export function catalogRouteUnavailable(positionId: string): string {
  return `(exists(${activeCatalogRouteHold(positionId)}) or ${retiredCatalogRoute(positionId)})`;
}
