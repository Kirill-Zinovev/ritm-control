CREATE TABLE IF NOT EXISTS av2_ozon_external_shipments (
  id text PRIMARY KEY NOT NULL,
  store integer NOT NULL,
  destination text NOT NULL,
  status text NOT NULL CHECK(status IN ('draft','mapped')),
  revision integer NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  lines text NOT NULL,
  cartons text NOT NULL,
  extended integer NOT NULL DEFAULT 0 CHECK(extended IN (0,1))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS av2_ozon_external_shipments_date ON av2_ozon_external_shipments(updated_at,id);
