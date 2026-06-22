import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.js";
import { createSale, quoteSale } from "../lib/sales.js";

// Minimal sale endpoint. Staff and owner can both record sales (billing).
export const salesRouter = Router();
salesRouter.use(authenticate);

const saleSchema = z.object({
  branchId: z.string().min(1),
  channel: z.enum(["ONLINE", "POS", "WHOLESALE"]).optional(),
  customerName: z.string().optional(),
  customerPhone: z.string().optional(),
  customerStateCode: z.string().regex(/^\d{2}$/).optional(),
  idempotencyKey: z.string().min(1).optional(),
  syncedOffline: z.boolean().optional(),
  payment: z
    .object({
      method: z.enum(["CASH", "UPI", "CARD", "BANK_TRANSFER"]),
      amount: z.coerce.number().nonnegative().optional(),
      reference: z.string().optional(),
    })
    .optional(),
  lines: z
    .array(
      z.object({
        variantId: z.string().min(1),
        quantity: z.coerce.number().positive(),
        unitPrice: z.coerce.number().nonnegative(),
      }),
    )
    .min(1),
});

/** POST /api/sales — create a sale (single atomic, oversell-safe transaction). */
salesRouter.post("/", async (req, res) => {
  const input = saleSchema.parse(req.body);
  const sale = await createSale({ ...input, createdById: req.user!.sub });
  res.status(201).json({ sale });
});

const quoteSchema = z.object({
  lines: z
    .array(z.object({ variantId: z.string().min(1), unitPrice: z.coerce.number().nonnegative() }))
    .min(1),
});

/**
 * POST /api/sales/quote — pre-sale price check. Returns the reference price,
 * discount, and a below-cost soft-warning boolean per line. Cost price is
 * computed server-side and NEVER returned, so this is safe for Staff clients.
 */
salesRouter.post("/quote", async (req, res) => {
  const { lines } = quoteSchema.parse(req.body);
  const quote = await quoteSale(lines);
  res.json({ quote });
});
