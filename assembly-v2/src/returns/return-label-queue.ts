
import { labelBatchLimit, labelCopyLimit } from "../../shared/labels";
import { missingLabelFields } from "../../shared/product-label-fields";
import { maxReturnQty, type ReturnSearchCard } from "../../shared/returns";

export type QueuedReturnLabel = { product: ReturnSearchCard; copies: number; id: string; selected: boolean };

function productKey({ market, store, sku, barcode }: ReturnSearchCard) {
  return JSON.stringify([market, store, sku, barcode.trim()]);
}

export function appendReturnLabels(
  current: readonly QueuedReturnLabel[],
  items: readonly { card: ReturnSearchCard; qty: number }[],
): QueuedReturnLabel[] {
  const counts = new Map<string, number>();
  for (const { product, copies } of current) {
    const key = productKey(product);
    counts.set(key, (counts.get(key) ?? 0) + copies);
  }

  const queue = [...current];
  for (const { card: product, qty: copies } of items) {
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > maxReturnQty || missingLabelFields(product, true).length) {
      throw new Error(product.sku + " · проверьте количество и данные для этикетки.");
    }
    const key = productKey(product);
    const total = (counts.get(key) ?? 0) + copies;
    if (total > maxReturnQty) throw new Error("Для одного товара в списке можно подготовить до " + maxReturnQty + " этикеток.");
    counts.set(key, total);

    const last = queue.at(-1);
    // Keep an intervening label in its place when the same product is added again.
    if (last?.selected && productKey(last.product) === key) {
      queue[queue.length - 1] = { ...last, product, copies: last.copies + copies };
    } else {
      queue.push({ id: crypto.randomUUID(), product, copies, selected: true });
    }
  }

  if (queue.length > labelBatchLimit || queue.reduce((total, row) => total + row.copies, 0) > labelCopyLimit) {
    throw new Error("В один список можно добавить до " + labelBatchLimit + " позиций и " + labelCopyLimit + " этикеток.");
  }
  return queue;
}
