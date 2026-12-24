-- Slim transactional projection for grouped search. Original JSON stays authoritative.
CREATE TABLE av2_search (
 src text not null, source_id text not null, import_id text, entry_id text not null,
 market text, store text, base_sku text, search text, machine text,
 retired integer, barcode, wb_id, barcodes text, aliases text,
 primary key(src,source_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX av2_search_scope ON av2_search(src,import_id,entry_id);
--> statement-breakpoint
INSERT INTO av2_search SELECT 'e',e.id,e.import_id,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),NULL FROM av2_catalog_entries e;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_insert AFTER INSERT ON av2_catalog_entries
BEGIN
  INSERT INTO av2_search VALUES('e',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_update AFTER UPDATE ON av2_catalog_entries
BEGIN
  DELETE FROM av2_search WHERE src='e' AND source_id=OLD.id;
  INSERT INTO av2_search VALUES('e',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_entries_delete AFTER DELETE ON av2_catalog_entries
BEGIN
  DELETE FROM av2_search WHERE src='e' AND source_id=OLD.id;
END;
--> statement-breakpoint
INSERT INTO av2_search SELECT 'r',e.id,e.import_id,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),json_extract(e.data,'$.aliases') FROM av2_catalog_references e;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_insert AFTER INSERT ON av2_catalog_references
BEGIN
  INSERT INTO av2_search VALUES('r',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),json_extract(NEW.data,'$.aliases'));
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_update AFTER UPDATE ON av2_catalog_references
BEGIN
  DELETE FROM av2_search WHERE src='r' AND source_id=OLD.id;
  INSERT INTO av2_search VALUES('r',NEW.id,NEW.import_id,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),json_extract(NEW.data,'$.aliases'));
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_references_delete AFTER DELETE ON av2_catalog_references
BEGIN
  DELETE FROM av2_search WHERE src='r' AND source_id=OLD.id;
END;
--> statement-breakpoint
INSERT INTO av2_search SELECT 'p',e.entry_id,NULL,e.entry_id,e.market,e.store,
  CASE WHEN e.market='OZON' AND substr(upper(trim(e.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)))>0 THEN rtrim(substr(upper(trim(e.sku)),1,length(upper(trim(e.sku)))-4)) ELSE upper(trim(e.sku)) END,
  e.search,e.machine,json_extract(e.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(e.data,'$.barcode'),json_extract(e.data,'$.wbExport.id'),json_extract(e.data,'$.wbExport.barcodes'),NULL FROM av2_catalog_products e;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_insert AFTER INSERT ON av2_catalog_products
BEGIN
  INSERT INTO av2_search VALUES('p',NEW.entry_id,NULL,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_update AFTER UPDATE ON av2_catalog_products
BEGIN
  DELETE FROM av2_search WHERE src='p' AND source_id=OLD.entry_id;
  INSERT INTO av2_search VALUES('p',NEW.entry_id,NULL,NEW.entry_id,NEW.market,NEW.store,
  CASE WHEN NEW.market='OZON' AND substr(upper(trim(NEW.sku)),-4)='(OZ)' AND length(rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)))>0 THEN rtrim(substr(upper(trim(NEW.sku)),1,length(upper(trim(NEW.sku)))-4)) ELSE upper(trim(NEW.sku)) END,
  NEW.search,NEW.machine,json_extract(NEW.data,'$.retiredIdentity') IS NOT NULL,
  json_extract(NEW.data,'$.barcode'),json_extract(NEW.data,'$.wbExport.id'),json_extract(NEW.data,'$.wbExport.barcodes'),NULL);
END;
--> statement-breakpoint
CREATE TRIGGER av2_search_products_delete AFTER DELETE ON av2_catalog_products
BEGIN
  DELETE FROM av2_search WHERE src='p' AND source_id=OLD.entry_id;
END;
