DROP TRIGGER av2_allocation_merge_split;
--> statement-breakpoint
CREATE TRIGGER av2_allocation_merge_split BEFORE INSERT ON av2_allocations
WHEN EXISTS(SELECT 1 FROM av2_carton_merge_splits WHERE id=NEW.id AND legacy=0)
BEGIN
  SELECT RAISE(ABORT,'ASSEMBLY_INVALID_ALLOCATION') WHERE NOT EXISTS (
    SELECT 1 FROM av2_carton_merge_splits split
    JOIN av2_allocations parent ON parent.id=split.parent_id
    JOIN av2_cartons source ON source.id=parent.carton_id
    JOIN av2_cartons target ON target.id=NEW.carton_id
    JOIN av2_carton_city_scopes source_scope ON source_scope.id=source.id
    JOIN av2_carton_city_scopes target_scope ON target_scope.id=target.id
    WHERE split.id=NEW.id AND split.legacy=0
      AND split.source_carton_id=source.id AND split.target_carton_id=target.id
      AND source.id<>target.id AND source.state='open' AND target.state='open'
      AND source.dispatch_id IS NULL AND target.dispatch_id IS NULL
      AND source.market=target.market AND source.store=target.store
      AND source.store GLOB '[1-9]*' AND source.store NOT GLOB '*[^0-9]*'
      AND (source.destination=target.destination OR
        (source_scope.city_key IS NOT NULL AND source_scope.city_key=target_scope.city_key) OR
        EXISTS(SELECT 1 FROM av2_quality_repairs r WHERE r.kind='carton.merge.split' AND r.entity_id=NEW.id
          AND json_extract(r.evidence,'$.crossCluster')=1))
      AND parent.removed_at IS NULL AND NEW.removed_at IS NULL
      AND parent.position_id=NEW.position_id AND parent.units_per_box=NEW.units_per_box
      AND parent.created_at=NEW.created_at AND parent.actor=NEW.actor
      AND parent.qty=split.previous_qty AND NEW.qty=split.qty AND NEW.qty>0 AND NEW.qty<parent.qty
  );
  UPDATE av2_allocations SET qty=qty-NEW.qty
  WHERE id=(SELECT parent_id FROM av2_carton_merge_splits WHERE id=NEW.id AND legacy=0);
END;
