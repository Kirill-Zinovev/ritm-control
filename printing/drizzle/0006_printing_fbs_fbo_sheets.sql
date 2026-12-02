CREATE TABLE printing_fbs_fbo_sheets (
  work_date TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employee_name TEXT NOT NULL,
  acrylic_fbs INTEGER NOT NULL CHECK (acrylic_fbs BETWEEN 0 AND 1000000),
  acrylic_fbo INTEGER NOT NULL CHECK (acrylic_fbo BETWEEN 0 AND 1000000),
  pet_fbs INTEGER NOT NULL CHECK (pet_fbs BETWEEN 0 AND 1000000),
  pet_fbo INTEGER NOT NULL CHECK (pet_fbo BETWEEN 0 AND 1000000),
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  PRIMARY KEY (work_date, employee_id)
) STRICT;
