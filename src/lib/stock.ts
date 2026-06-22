import { Prisma, StockItemType } from "@prisma/client";
import { prisma } from "./prisma.js";

const D = Prisma.Decimal;

export interface ItemStock {
  onHand: string;
  reserved: string;
  available: string;
}

const ZERO: ItemStock = { onHand: "0", reserved: "0", available: "0" };

/**
 * Live GLOBAL stock for a set of items (variants or raw materials), derived
 * from the StockBalance cache (itself summed from the append-only ledger).
 * One number per item — stock is not split by location.
 */
export async function getStock(
  itemType: StockItemType,
  ids: string[],
): Promise<Map<string, ItemStock>> {
  const result = new Map<string, ItemStock>();
  if (ids.length === 0) return result;
  for (const id of ids) result.set(id, ZERO);

  const balances = await prisma.stockBalance.findMany({
    where: { itemType, itemId: { in: ids } },
  });

  for (const b of balances) {
    const available = new D(b.onHand).sub(b.reserved);
    result.set(b.itemId, {
      onHand: b.onHand.toString(),
      reserved: b.reserved.toString(),
      available: available.toString(),
    });
  }
  return result;
}

/** Convenience wrapper for finished variants. */
export function getVariantStock(variantIds: string[]) {
  return getStock(StockItemType.VARIANT, variantIds);
}

/** Convenience wrapper for raw materials. */
export function getRawMaterialStock(ids: string[]) {
  return getStock(StockItemType.RAW_MATERIAL, ids);
}
