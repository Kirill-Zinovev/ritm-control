// Stable link to the original receipt keeps one work record when stock is split.
export const receiptRoot = (alias = "r") => `coalesce((select json_extract(q."after",'$.rootReceiptId') from av2_quality_repairs q where q.kind='warehouse.split.receipt' and q.entity_id=${alias}.id),${alias}.id)`;
export const warehouseWorkQty = (work = "w", receipt = "r") => `coalesce((select json_extract(q."after",'$.qty') from av2_quality_repairs q where q.kind='warehouse.split.work' and q.entity_id=${work}.id),${receipt}.qty)`;

// Work receipt and stock-cut identities share the same frozen norm contract.
export const warehouseNormWorkSql = `
 select w.id,r.sku,coalesce(r.market,c.market) market,coalesce(r.store,c.store) store,
 r.employee_id,r.employee,'packing' operation,${warehouseWorkQty()} qty,w.norm,w.coefficient,w.product_type,w.created_at,
 r.id receipt_id,null task_id,'av2_warehouse_work' work_table
 from av2_warehouse_work w join av2_warehouse_receipts r on r.id=w.receipt_id
 join av2_warehouse_cartons c on c.id=r.carton_id where w.canceled_at is null
 union all
 select w.id,w.sku,w.market,w.store,w.employee_id,w.employee,w.operation,w.qty,w.norm,w.coefficient,w.product_type,w.created_at,
 null receipt_id,w.id task_id,'av2_stock_cut_work' work_table
 from av2_stock_cut_work w where w.canceled_at is null
`;
