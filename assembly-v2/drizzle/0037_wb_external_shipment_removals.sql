CREATE TABLE IF NOT EXISTS av2_wb_external_shipment_removals (
  shipment_id text primary key not null,
  shipment_revision integer not null,
  removed_at text not null,
  removed_by text not null
);
