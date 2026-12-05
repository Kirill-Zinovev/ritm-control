CREATE TABLE IF NOT EXISTS printing_reviewer_pin (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  salt TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS printing_reviewer_setup (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS printing_reviewer_sessions (
  token_hash TEXT PRIMARY KEY,
  department TEXT NOT NULL CHECK (department IN ('box', 'roll', 'cutter')),
  expires_at INTEGER NOT NULL
) STRICT;
