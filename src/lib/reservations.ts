import { StockItemType, LedgerReason } from "@prisma/client";
import { prisma, type Tx } from "./prisma.js";
import { postLedgerEntry } from "./ledger.js";
import { env } from "./env.js";

/**
 * Online cart holds. A hold posts a RESERVATION_HOLD ledger entry which raises
 * `reserved` (lowering `available`) WITHOUT touching on-hand — so a held piece
 * stops showing as buyable elsewhere, but is only truly removed from stock when
 * the order is placed (a SALE). Holds expire after a short window and are then
 * auto-released (RESERVATION_RELEASE). The append-only ledger stays the truth.
 */

/** Release a cart's outstanding holds inside an existing transaction. */
async function releaseCartTx(tx: Tx, cartId: string): Promise<number> {
  const holds = await tx.reservation.findMany({ where: { cartId, released: false } });
  for (const h of holds) {
    await postLedgerEntry(tx, {
      itemType: StockItemType.VARIANT,
      itemId: h.variantId,
      quantity: h.quantity,
      reason: LedgerReason.RESERVATION_RELEASE,
      refType: "Reservation",
      refId: cartId,
    });
  }
  await tx.reservation.updateMany({ where: { cartId, released: false }, data: { released: true } });
  return holds.length;
}

export interface ReserveLine {
  variantId: string;
  quantity: number | string;
}

/**
 * Set a cart's holds to exactly `lines` (idempotent per cart: existing holds
 * are released first, then the current cart is re-held). Throws
 * INSUFFICIENT_STOCK if a line can't be held. Returns the expiry.
 */
export async function reserveCart(cartId: string, lines: ReserveLine[]): Promise<{ cartId: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + env.reservationTtlMinutes * 60_000);
  await prisma.$transaction(async (tx) => {
    await releaseCartTx(tx, cartId);
    for (const l of lines) {
      await postLedgerEntry(tx, {
        itemType: StockItemType.VARIANT,
        itemId: l.variantId,
        quantity: l.quantity,
        reason: LedgerReason.RESERVATION_HOLD,
        refType: "Reservation",
        refId: cartId,
      });
      await tx.reservation.create({ data: { variantId: l.variantId, quantity: String(l.quantity), cartId, expiresAt } });
    }
  });
  return { cartId, expiresAt };
}

/** Release all of a cart's holds (e.g. cart abandoned, or converting to a sale). */
export function releaseCart(cartId: string): Promise<number> {
  return prisma.$transaction((tx) => releaseCartTx(tx, cartId));
}

/**
 * Release every hold whose window has passed. Run on a timer. Each release is
 * its own transaction and re-checks the row so it can't double-release.
 */
export async function releaseExpiredReservations(): Promise<number> {
  const expired = await prisma.reservation.findMany({
    where: { released: false, expiresAt: { lt: new Date() } },
    select: { id: true },
  });
  let released = 0;
  for (const { id } of expired) {
    await prisma.$transaction(async (tx) => {
      const r = await tx.reservation.findUnique({ where: { id } });
      if (!r || r.released) return;
      await postLedgerEntry(tx, {
        itemType: StockItemType.VARIANT,
        itemId: r.variantId,
        quantity: r.quantity,
        reason: LedgerReason.RESERVATION_RELEASE,
        refType: "Reservation",
        refId: r.cartId,
      });
      await tx.reservation.update({ where: { id }, data: { released: true } });
      released += 1;
    });
  }
  return released;
}
