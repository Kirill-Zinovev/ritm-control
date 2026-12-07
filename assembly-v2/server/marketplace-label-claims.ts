import type { Market } from "../shared/model";
import type { SqlStore } from "./database";

export const externalShipmentTables = {
  WB: "av2_wb_external_shipments",
  OZON: "av2_ozon_external_shipments",
} as const;

export async function hasExternalShipmentTable(store: SqlStore, market: Market) {
  const [row] = await store.all<{ name: string }>(
    "select name from sqlite_schema where type='table' and name=?", [externalShipmentTables[market]],
  );
  return Boolean(row);
}

// The two parameters are the candidate labels and the ID of the shipment being edited.
export function marketplaceLabelClaim(market: Market, source: "internal" | "external", includeExternal: boolean) {
  const excludeDispatch = source === "internal" ? "and labels.dispatch_id<>?" : "";
  const regularLabels = market === "WB" ? `
    select code.value code,json_extract(labels.payload,'$.printCodes[' || code.key || ']') qr
    from av2_exports labels join json_each(labels.payload,'$.codes') code
    where labels.kind='wb-labels' ${excludeDispatch}` : `
    select code.value code,null qr from av2_exports labels
    join av2_dispatches dispatch on dispatch.id=labels.dispatch_id and dispatch.market='OZON' and dispatch.state<>'canceled'
    join json_each(labels.payload,'$.codes') code
    where labels.kind='ozon-labels' ${excludeDispatch}
    ${source === "internal" ? `and labels.rowid=(select max(prior.rowid) from av2_exports prior
      where prior.dispatch_id=labels.dispatch_id and prior.kind='ozon-labels')` : ""}`;
  // Only actual Ozon label barcodes reserve a value across preparations. Cargo
  // IDs from the seller template are local to the individual preparation.
  const externalLabels = includeExternal ? `
    union all
    select json_extract(carton.value,'$.code') code,json_extract(carton.value,'$.printCode') qr
    from ${externalShipmentTables[market]} shipment join json_each(shipment.cartons) carton
    where shipment.status='mapped' and json_array_length(carton.value,'$.items')>0
      ${source === "external" ? "and shipment.id<>?" : ""}
      ${market === "OZON" ? "and coalesce(json_extract(carton.value,'$.codeKind'),'barcode')='barcode'" : ""}` : "";
  return `with candidate as (
    select upper(json_extract(value,'$.code')) code,json_extract(value,'$.printCode') qr from json_each(?)
  ), claimed as (
    ${regularLabels}
    ${externalLabels}
  ) select claimed.code from claimed join candidate wanted
    on upper(claimed.code)=wanted.code${market === "WB" ? " or claimed.qr=wanted.qr" : ""} limit 1`;
}
