ALTER TABLE printing_fbs_fbo_sheets ADD COLUMN fbo_allocation_mode TEXT NOT NULL DEFAULT 'manual' CHECK (fbo_allocation_mode IN ('manual', 'auto'));
