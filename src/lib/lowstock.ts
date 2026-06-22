import { StockItemType } from "@prisma/client";
import { prisma } from "./prisma.js";
import { getStock } from "./stock.js";
import { notifyOwner } from "./notify.js";

/**
 * After a stock decrease, notify the owner if an item just dropped below its
 * reorder threshold. De-duplicated: only one unread LOW_STOCK alert per item at
 * a time, so a run of sales doesn't spam the bell.
 */
export async function checkLowStock(itemType: StockItemType, itemId: string): Promise<void> {
  let name: string | null = null;
  let reorder = 0;
  let unit = "pcs";

  if (itemType === StockItemType.VARIANT) {
    const v = await prisma.productVariant.findUnique({ where: { id: itemId }, include: { product: { select: { name: true } } } });
    if (!v) return;
    name = v.product.name;
    reorder = Number(v.reorderLevel);
  } else {
    const r = await prisma.rawMaterial.findUnique({ where: { id: itemId } });
    if (!r) return;
    name = r.name;
    reorder = Number(r.reorderLevel);
    unit = r.unit;
  }
  if (reorder <= 0) return;

  const available = Number((await getStock(itemType, [itemId])).get(itemId)?.available ?? "0");
  if (available >= reorder) return;

  const existing = await prisma.notification.findFirst({
    where: { type: "LOW_STOCK", read: false, metadata: { path: ["itemId"], equals: itemId } },
  });
  if (existing) return;

  await notifyOwner({
    type: "LOW_STOCK",
    title: "Low stock",
    body: `${name} is low — ${available} ${unit} left (reorder at ${reorder}).`,
    metadata: { itemType, itemId, available, reorder },
  });
}
