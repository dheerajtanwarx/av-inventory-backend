import { Router } from "express";
import { z } from "zod";
import { Prisma, StockItemType, LedgerReason, ReturnStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { postLedgerEntry } from "../lib/ledger.js";
import { returnsEnabled } from "../lib/settings.js";
import { audit } from "../lib/audit.js";
import { AppError, badRequest, notFound } from "../lib/errors.js";

const D = Prisma.Decimal;

export const returnsRouter = Router();
returnsRouter.use(authenticate, ownerOnly);

/**
 * Returns/exchanges are FULLY BUILT but gated by the `returns_enabled` setting,
 * which ships OFF. Flip it on via PUT /api/settings/returns_enabled {value:"true"}
 * — no rebuild needed. While off, every endpoint here responds 403.
 */
returnsRouter.use(async (_req, _res, next) => {
  if (!(await returnsEnabled())) {
    throw new AppError(403, "Returns are turned off. Enable 'returns_enabled' in Settings to use this feature.", "RETURNS_DISABLED");
  }
  next();
});

/** GET /api/returns — list. */
returnsRouter.get("/", async (_req, res) => {
  const returns = await prisma.return.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { order: { select: { orderNumber: true } }, lines: true },
  });
  res.json({ returns });
});

const createReturnSchema = z.object({
  orderId: z.string().min(1),
  reason: z.string().optional(),
  refundAmount: z.coerce.number().nonnegative().default(0),
  lines: z.array(z.object({ variantId: z.string().min(1), quantity: z.coerce.number().positive(), restock: z.boolean().default(true) })).min(1),
});

/**
 * POST /api/returns — record a return/exchange. Restocked lines add stock back
 * via a RETURN_IN ledger entry (the only legal way stock changes).
 */
returnsRouter.post("/", async (req, res) => {
  const input = createReturnSchema.parse(req.body);
  const order = await prisma.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw notFound("Order not found");

  const variants = await prisma.productVariant.findMany({ where: { id: { in: input.lines.map((l) => l.variantId) } }, select: { id: true } });
  const known = new Set(variants.map((v) => v.id));
  for (const l of input.lines) if (!known.has(l.variantId)) throw badRequest(`Unknown variant: ${l.variantId}`);

  const created = await prisma.$transaction(async (tx) => {
    const ret = await tx.return.create({
      data: {
        orderId: input.orderId,
        status: ReturnStatus.COMPLETED,
        reason: input.reason,
        refundAmount: new D(input.refundAmount),
        lines: { create: input.lines.map((l) => ({ variantId: l.variantId, quantity: new D(l.quantity), restock: l.restock })) },
      },
    });
    for (const l of input.lines) {
      if (!l.restock) continue;
      await postLedgerEntry(tx, {
        itemType: StockItemType.VARIANT,
        itemId: l.variantId,
        quantity: l.quantity,
        reason: LedgerReason.RETURN_IN,
        refType: "Return",
        refId: ret.id,
        createdById: req.user!.sub,
      });
    }
    await audit({ actorId: req.user!.sub, action: "RETURN_CREATE", entity: "Return", entityId: ret.id, metadata: { orderId: input.orderId, lines: input.lines.length, refund: input.refundAmount } }, tx);
    return ret;
  });

  res.status(201).json({ return: { id: created.id } });
});
