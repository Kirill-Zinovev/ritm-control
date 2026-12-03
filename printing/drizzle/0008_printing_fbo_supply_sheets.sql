ALTER TABLE printing_fbs_fbo_sheets ADD COLUMN fbo_allocations TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(fbo_allocations) AND json_type(fbo_allocations) = 'array');
--> statement-breakpoint
CREATE TABLE printing_fbo_supply_plans (
  supply_id TEXT NOT NULL REFERENCES printing_supplies(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  acrylic INTEGER NOT NULL CHECK (acrylic BETWEEN 0 AND 1000000),
  pet INTEGER NOT NULL CHECK (pet BETWEEN 0 AND 1000000),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (supply_id, revision)
) STRICT;
--> statement-breakpoint
CREATE TABLE printing_fbo_article_materials (
  supply_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  material TEXT NOT NULL CHECK (material IN ('acrylic','pet')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (supply_id,row_id),
  FOREIGN KEY (supply_id,row_id) REFERENCES printing_positions(supply_id,row_id) ON DELETE CASCADE
) STRICT;
