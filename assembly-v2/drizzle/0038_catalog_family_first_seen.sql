-- A null first-seen date denotes an article known before tracking started.
-- Keep this registry independent of replaceable imports and managed card edits.
CREATE TABLE av2_catalog_family_seen (
  base_sku text primary key not null,
  first_seen_at text
);
--> statement-breakpoint
CREATE INDEX av2_catalog_family_seen_at ON av2_catalog_family_seen(first_seen_at);
--> statement-breakpoint
-- Baseline existing and historical published cards, including retired managed
-- identities. A staging import has not introduced its products yet.
INSERT OR IGNORE INTO av2_catalog_family_seen(base_sku,first_seen_at)
SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
  THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END, NULL
FROM (
  SELECT e.market,upper(trim(e.sku)) sku FROM av2_catalog_entries e
  JOIN av2_catalog_imports i ON i.id=e.import_id
  WHERE i.state<>'staging' OR i.id=(SELECT active_catalog_id FROM av2_meta WHERE id=1)
  UNION ALL
  SELECT market,upper(trim(sku)) FROM av2_catalog_products
  UNION ALL
  SELECT r.market,upper(trim(r.sku)) FROM av2_catalog_references r
  JOIN av2_catalog_imports i ON i.id=r.import_id
  WHERE i.state<>'staging' OR i.id=(SELECT active_catalog_id FROM av2_meta WHERE id=1)
) WHERE length(sku)>0;
--> statement-breakpoint
-- Managed creations are transactional with the catalog save. The explicit
-- UPSERT conflict clause is needed inside triggers on existing UPSERT writers.
-- also covers auto-created marketplace counterparts and older worker writers.
CREATE TRIGGER av2_catalog_family_seen_product_insert AFTER INSERT ON av2_catalog_products
WHEN length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Record the moment of activation, not the staging upload time. This also
-- works for activation performed by a previously loaded worker version.
CREATE TRIGGER av2_catalog_family_seen_activate_insert AFTER INSERT ON av2_meta
WHEN NEW.id=1 AND NEW.active_catalog_id IS NOT NULL
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT market,upper(trim(sku)) sku FROM av2_catalog_entries WHERE import_id=NEW.active_catalog_id)
  WHERE length(sku)>0 ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER av2_catalog_family_seen_activate_update AFTER UPDATE OF active_catalog_id ON av2_meta
WHEN NEW.id=1 AND NEW.active_catalog_id IS NOT NULL AND NEW.active_catalog_id IS NOT OLD.active_catalog_id
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT market,upper(trim(sku)) sku FROM av2_catalog_entries WHERE import_id=NEW.active_catalog_id)
  WHERE length(sku)>0 ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Direct additions to the already active import (including maintenance tools)
-- are also actual catalog introductions. Normal staging uploads are excluded.
CREATE TRIGGER av2_catalog_family_seen_entry_insert AFTER INSERT ON av2_catalog_entries
WHEN NEW.import_id=(SELECT active_catalog_id FROM av2_meta WHERE id=1) AND length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- A quality reference represents a restored or inferred identity, not a new
-- product. Do not mask an already known first-seen date.
CREATE TRIGGER av2_catalog_family_seen_reference_insert AFTER INSERT ON av2_catalog_references
WHEN length(trim(NEW.sku))>0
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT CASE WHEN NEW.market='OZON' AND substr(sku,-4)='(OZ)' AND length(rtrim(substr(sku,1,length(sku)-4)))>0
    THEN rtrim(substr(sku,1,length(sku)-4)) ELSE sku END,NULL
  FROM (SELECT upper(trim(NEW.sku)) sku) WHERE 1
  ON CONFLICT(base_sku) DO NOTHING;
END;
--> statement-breakpoint
-- Existing rename/correction workflow creates a new managed identity and then
-- appends the previous/next snapshots. Inherit the earliest known date in the
-- same command, even when an older worker is running during rollback.
CREATE TRIGGER av2_catalog_family_seen_identity_correction AFTER INSERT ON av2_quality_repairs
WHEN NEW.kind='catalog.edit' AND json_type(NEW."before",'$.sku')='text' AND json_type(NEW."after",'$.sku')='text'
BEGIN
  INSERT INTO av2_catalog_family_seen(base_sku,first_seen_at)
  SELECT new_base,seen.first_seen_at FROM (
    SELECT CASE WHEN old_market='OZON' AND substr(old_sku,-4)='(OZ)' AND length(rtrim(substr(old_sku,1,length(old_sku)-4)))>0
      THEN rtrim(substr(old_sku,1,length(old_sku)-4)) ELSE old_sku END old_base,
      CASE WHEN new_market='OZON' AND substr(new_sku,-4)='(OZ)' AND length(rtrim(substr(new_sku,1,length(new_sku)-4)))>0
      THEN rtrim(substr(new_sku,1,length(new_sku)-4)) ELSE new_sku END new_base
    FROM (
      SELECT upper(trim(json_extract(NEW."before",'$.sku'))) old_sku,json_extract(NEW."before",'$.market') old_market,
        upper(trim(json_extract(NEW."after",'$.sku'))) new_sku,json_extract(NEW."after",'$.market') new_market
    )
  ) identities LEFT JOIN av2_catalog_family_seen seen ON seen.base_sku=identities.old_base
  WHERE length(old_base)>0 AND length(new_base)>0 AND old_base<>new_base
  ON CONFLICT(base_sku) DO UPDATE SET first_seen_at=CASE
    WHEN first_seen_at IS NULL OR excluded.first_seen_at IS NULL THEN NULL
    ELSE min(first_seen_at,excluded.first_seen_at) END;
END;
