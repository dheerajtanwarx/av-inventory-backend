import { Router } from "express";
import { Prisma, StockItemType, OrderStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { getVariantStock, getRawMaterialStock } from "../lib/stock.js";

const D = Prisma.Decimal;

// Reports are owner-facing (sales totals, reorder planning).
export const reportsRouter = Router();
reportsRouter.use(authenticate, ownerOnly);

/**
 * GET /api/reports/low-stock — everything at/below its reorder threshold,
 * for finished variants and raw materials. This is the reorder alert list.
 */
reportsRouter.get("/low-stock", async (_req, res) => {
  const [variants, rawMaterials] = await Promise.all([
    prisma.productVariant.findMany({ where: { isActive: true }, include: { product: { select: { name: true } } } }),
    prisma.rawMaterial.findMany({ where: { isActive: true } }),
  ]);

  const vStock = await getVariantStock(variants.map((v) => v.id));
  const rStock = await getRawMaterialStock(rawMaterials.map((r) => r.id));

  const lowVariants = variants
    .map((v) => ({
      id: v.id, sku: v.sku, name: v.product.name,
      available: vStock.get(v.id)?.available ?? "0",
      reorderLevel: v.reorderLevel.toString(),
    }))
    .filter((v) => new D(v.available).lessThan(v.reorderLevel));

  const lowRaw = rawMaterials
    .map((r) => ({
      id: r.id, name: r.name, unit: r.unit,
      available: rStock.get(r.id)?.available ?? "0",
      reorderLevel: r.reorderLevel.toString(),
    }))
    .filter((r) => new D(r.available).lessThan(r.reorderLevel));

  res.json({ count: lowVariants.length + lowRaw.length, variants: lowVariants, rawMaterials: lowRaw });
});

/**
 * GET /api/reports/end-of-day?date=YYYY-MM-DD (default today)
 * Total sales, total discount given (vs reference price), and the payment-
 * method breakdown (cash vs UPI/card) for that day.
 */
reportsRouter.get("/end-of-day", async (req, res) => {
  const dateStr = (req.query.date as string | undefined) ?? new Date().toISOString().slice(0, 10);
  const start = new Date(`${dateStr}T00:00:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  if (Number.isNaN(start.getTime())) {
    res.status(400).json({ error: "Invalid date (use YYYY-MM-DD)" });
    return;
  }

  const orderWhere = { createdAt: { gte: start, lt: end }, status: { not: OrderStatus.CANCELLED } };
  const [orders, byChannel, payments] = await Promise.all([
    prisma.order.aggregate({ where: orderWhere, _count: true, _sum: { grandTotal: true, discountTotal: true, taxTotal: true, subtotal: true } }),
    prisma.order.groupBy({ by: ["channel"], where: orderWhere, _count: true, _sum: { grandTotal: true } }),
    prisma.payment.groupBy({ by: ["method"], where: { createdAt: { gte: start, lt: end } }, _sum: { amount: true } }),
  ]);

  const paymentBreakdown: Record<string, string> = { CASH: "0", UPI: "0", CARD: "0", BANK_TRANSFER: "0" };
  let collected = new D(0);
  for (const p of payments) {
    const amt = p._sum.amount ?? new D(0);
    paymentBreakdown[p.method] = amt.toString();
    collected = collected.add(amt);
  }

  res.json({
    date: dateStr,
    orderCount: orders._count,
    totalSales: (orders._sum.grandTotal ?? new D(0)).toString(),
    netSalesExGst: (orders._sum.subtotal ?? new D(0)).toString(),
    gstCollected: (orders._sum.taxTotal ?? new D(0)).toString(),
    totalDiscountGiven: (orders._sum.discountTotal ?? new D(0)).toString(),
    paymentsCollected: collected.toString(),
    paymentBreakdown, // cash vs UPI vs card vs bank transfer
    byChannel: byChannel.map((c) => ({ channel: c.channel, orders: c._count, sales: (c._sum.grandTotal ?? new D(0)).toString() })),
  });
});
