import { Router } from "express";
import { z } from "zod";
import { OrderStatus, SalesChannel } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate } from "../middleware/auth.js";
import { addPayment, summarize } from "../lib/payments.js";
import { audit } from "../lib/audit.js";
import { notFound } from "../lib/errors.js";

export const ordersRouter = Router();
ordersRouter.use(authenticate);

/**
 * GET /api/orders?channel=WHOLESALE&unpaid=true
 * Lists orders with payment totals DERIVED from their payment records — handy
 * for chasing wholesale balances (fulfilled orders that still owe money).
 */
ordersRouter.get("/", async (req, res) => {
  const channel = req.query.channel as SalesChannel | undefined;
  const unpaidOnly = req.query.unpaid === "true";

  const orders = await prisma.order.findMany({
    where: channel ? { channel } : {},
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { branch: { select: { name: true } }, payments: { select: { amount: true } } },
  });

  let data = orders.map((o) => ({
    id: o.id,
    orderNumber: o.orderNumber,
    channel: o.channel,
    branch: o.branch.name,
    customerName: o.customerName,
    status: o.status, // fulfilment
    createdAt: o.createdAt,
    ...summarize(o.grandTotal, o.payments), // grandTotal, amountPaid, balance, paymentStatus
  }));
  if (unpaidOnly) data = data.filter((d) => d.paymentStatus !== "PAID");

  res.json({ orders: data });
});

/** GET /api/orders/:id — full order with its payment history + derived summary. */
ordersRouter.get("/:id", async (req, res) => {
  const o = await prisma.order.findUnique({
    where: { id: req.params.id ?? "" },
    include: {
      branch: { select: { name: true } },
      payments: { orderBy: { createdAt: "asc" } },
      invoice: { select: { id: true, invoiceNumber: true } },
      lines: { include: { variant: { select: { sku: true, product: { select: { name: true } } } } } },
    },
  });
  if (!o) throw notFound("Order not found");

  res.json({
    order: {
      id: o.id,
      orderNumber: o.orderNumber,
      channel: o.channel,
      branch: o.branch.name,
      customerName: o.customerName,
      status: o.status,
      createdAt: o.createdAt,
      invoice: o.invoice,
      ...summarize(o.grandTotal, o.payments),
      payments: o.payments.map((p) => ({
        id: p.id,
        amount: p.amount.toString(),
        method: p.method,
        reference: p.reference,
        createdAt: p.createdAt,
      })),
      lines: o.lines.map((l) => ({
        sku: l.variant.sku,
        name: l.variant.product.name,
        quantity: l.quantity.toString(),
        finalPrice: l.finalPrice.toString(),
        lineTotal: l.lineTotal.toString(),
      })),
    },
  });
});

const paySchema = z.object({
  amount: z.coerce.number().positive(),
  method: z.enum(["CASH", "UPI", "CARD", "BANK_TRANSFER"]),
  reference: z.string().optional(),
});

/** POST /api/orders/:id/payments — record an advance or later balance payment. */
ordersRouter.post("/:id/payments", async (req, res) => {
  const input = paySchema.parse(req.body);
  const summary = await addPayment(req.params.id ?? "", { ...input, receivedById: req.user!.sub });
  res.status(201).json({ payment: summary });
});

const statusSchema = z.object({ status: z.nativeEnum(OrderStatus) });

/**
 * PATCH /api/orders/:id/status — change fulfilment status. Deliberately
 * INDEPENDENT of payment: an order can be FULFILLED while still owing a balance.
 */
ordersRouter.patch("/:id/status", async (req, res) => {
  const { status } = statusSchema.parse(req.body);
  const existing = await prisma.order.findUnique({ where: { id: req.params.id ?? "" } });
  if (!existing) throw notFound("Order not found");

  const o = await prisma.order.update({ where: { id: existing.id }, data: { status } });
  await audit({ actorId: req.user!.sub, action: "ORDER_STATUS", entity: "Order", entityId: o.id, metadata: { status } });
  res.json({ order: { id: o.id, status: o.status } });
});
