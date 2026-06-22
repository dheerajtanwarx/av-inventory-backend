import { Prisma, StockItemType, LedgerReason } from "@prisma/client";
import type { Tx } from "./prisma.js";
import { insufficientStock } from "./errors.js";

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/**
 * Reservation reasons move the `reserved` column (which lowers availability
 * without changing physical on-hand). Everything else moves `onHand`.
 */
const RESERVATION_REASONS = new Set<LedgerReason>([
  LedgerReason.RESERVATION_HOLD,
  LedgerReason.RESERVATION_RELEASE,
]);

/** Outbound reasons that must never drive available stock below zero. */
const HARD_OUT_REASONS = new Set<LedgerReason>([
  LedgerReason.SALE,
  LedgerReason.PRODUCTION_CONSUME,
  LedgerReason.RESERVATION_HOLD,
]);

/** Sign each reason applies to its target column, given a positive quantity. */
function signFor(reason: LedgerReason): 1 | -1 {
  switch (reason) {
    case LedgerReason.PURCHASE:
    case LedgerReason.PRODUCTION_OUTPUT:
    case LedgerReason.RETURN_IN:
    case LedgerReason.RESERVATION_HOLD:
      return 1;
    case LedgerReason.PRODUCTION_CONSUME:
    case LedgerReason.SALE:
    case LedgerReason.RESERVATION_RELEASE:
      return -1;
    case LedgerReason.ADJUSTMENT:
      return 1; // ADJUSTMENT passes a signed quantity itself (see postLedgerEntry)
    default:
      return 1;
  }
}

export interface LedgerInput {
  itemType: StockItemType;
  itemId: string;
  /** Positive magnitude of the movement (except ADJUSTMENT, which is signed). */
  quantity: Decimal | number | string;
  reason: LedgerReason;
  refType?: string;
  refId?: string;
  unitCost?: Decimal | number | string;
  note?: string;
  createdById?: string;
}

/**
 * The ONLY way stock ever changes. Must be called inside a prisma transaction.
 *
 *  1. Locks the balance row (SELECT … FOR UPDATE) so concurrent sales of the
 *     last piece can't both succeed.
 *  2. Rejects movements that would push `available` (onHand - reserved) < 0
 *     for hard outbound reasons.
 *  3. Appends an immutable StockLedger row and updates the derived
 *     StockBalance cache in the SAME transaction.
 */
export async function postLedgerEntry(tx: Tx, input: LedgerInput) {
  const { itemType, itemId, reason } = input;
  const qty = new D(input.quantity);
  const isReservation = RESERVATION_REASONS.has(reason);

  // Signed delta. ADJUSTMENT is passed already-signed; others derive sign.
  const signed =
    reason === LedgerReason.ADJUSTMENT ? qty : qty.abs().mul(signFor(reason));

  // 1. Ensure the (global) balance row exists, then lock it.
  await tx.$executeRaw`
    INSERT INTO "StockBalance" ("id","itemType","itemId","onHand","reserved","updatedAt")
    VALUES (gen_random_uuid()::text, ${itemType}::"StockItemType", ${itemId}, 0, 0, now())
    ON CONFLICT ("itemType","itemId") DO NOTHING
  `;
  const locked = await tx.$queryRaw<
    Array<{ onHand: Decimal; reserved: Decimal }>
  >`
    SELECT "onHand", "reserved" FROM "StockBalance"
    WHERE "itemType" = ${itemType}::"StockItemType" AND "itemId" = ${itemId}
    FOR UPDATE
  `;
  const current = locked[0] ?? { onHand: new D(0), reserved: new D(0) };

  // 2. Compute the resulting balance and guard against oversell.
  const nextOnHand = isReservation ? new D(current.onHand) : new D(current.onHand).add(signed);
  const nextReserved = isReservation ? new D(current.reserved).add(signed) : new D(current.reserved);
  const available = nextOnHand.sub(nextReserved);

  if (HARD_OUT_REASONS.has(reason) && available.lessThan(0)) {
    throw insufficientStock(
      `Not enough stock: available would be ${available.toFixed(3)} (item ${itemId}).`,
    );
  }

  // 3a. Append the immutable ledger row.
  const entry = await tx.stockLedger.create({
    data: {
      itemType,
      itemId,
      quantityDelta: signed,
      reason,
      refType: input.refType,
      refId: input.refId,
      unitCost: input.unitCost != null ? new D(input.unitCost) : undefined,
      note: input.note,
      createdById: input.createdById,
    },
  });

  // 3b. Update the derived cache (same transaction).
  await tx.stockBalance.update({
    where: { itemType_itemId: { itemType, itemId } },
    data: { onHand: nextOnHand, reserved: nextReserved },
  });

  return entry;
}

/** Available = onHand - reserved, read from the global cache. */
export async function getAvailable(
  tx: Tx,
  itemType: StockItemType,
  itemId: string,
): Promise<Decimal> {
  const bal = await tx.stockBalance.findUnique({
    where: { itemType_itemId: { itemType, itemId } },
  });
  if (!bal) return new D(0);
  return new D(bal.onHand).sub(bal.reserved);
}

/**
 * Rebuild the entire StockBalance cache from the ledger. Proves the cache is
 * never the source of truth — call after a restore, or in tests as an invariant.
 */
export async function rebuildBalances(tx: Tx) {
  await tx.$executeRaw`DELETE FROM "StockBalance"`;
  await tx.$executeRaw`
    INSERT INTO "StockBalance" ("id","itemType","itemId","onHand","reserved","updatedAt")
    SELECT
      gen_random_uuid()::text,
      l."itemType",
      l."itemId",
      COALESCE(SUM(CASE WHEN l."reason" NOT IN ('RESERVATION_HOLD','RESERVATION_RELEASE') THEN l."quantityDelta" ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN l."reason" IN ('RESERVATION_HOLD','RESERVATION_RELEASE') THEN l."quantityDelta" ELSE 0 END), 0),
      now()
    FROM "StockLedger" l
    GROUP BY l."itemType", l."itemId"
  `;
}
