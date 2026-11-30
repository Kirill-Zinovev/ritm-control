ALTER TABLE printing_supplies ADD COLUMN kind TEXT NOT NULL DEFAULT 'supply' CHECK(kind IN ('supply','stock'));
--> statement-breakpoint
ALTER TABLE printing_supplies ADD COLUMN stock_destination TEXT CHECK(stock_destination IN ('warehouse','urgent'));
--> statement-breakpoint
ALTER TABLE printing_supplies ADD COLUMN stock_source_revision INTEGER NOT NULL DEFAULT 0 CHECK(stock_source_revision >= 0);
--> statement-breakpoint
ALTER TABLE printing_positions ADD COLUMN stock_archived INTEGER NOT NULL DEFAULT 0 CHECK(stock_archived IN (0,1));
