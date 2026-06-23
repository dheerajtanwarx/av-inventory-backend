import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireApiKey } from "../middleware/apiKey.js";
import { getVariantStock } from "../lib/stock.js";
import { createSale } from "../lib/sales.js";
import { reserveCart, releaseCart } from "../lib/reservations.js";
import { summarize } from "../lib/payments.js";
import { notifyOwner } from "../lib/notify.js";
import { onlineOrderNotificationEnabled } from "../lib/settings.js";
import { badRequest, notFound } from "../lib/errors.js";

/**
 * Storefront integration API for the existing website. Server-to-server; auth
 * is the shared `x-api-key`. Stock figures are the single GLOBAL pool, so the
 * website always shows the same number the shops sell from.
 */
export const storefrontRouter = Router();
storefrontRouter.use(requireApiKey);

/** GET /api/storefront/products — catalog with live stock for the website. */
storefrontRouter.get("/products", async (_req, res) => {
  const products = await prisma.product.findMany({
    where: { isActive: true },
    include: { variants: { where: { isActive: true } } },
    orderBy: { name: "asc" },
  });
  const stock = await getVariantStock(products.flatMap((p) => p.variants.map((v) => v.id)));
  res.json({
    products: products.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      hsnCode: p.hsnCode,
      variants: p.variants.map((v) => {
        const available = stock.get(v.id)?.available ?? "0";
        return {
          id: v.id,
          sku: v.sku,
          barcode: v.barcode,
          name: v.name,
          price: v.retailPrice.toString(), // website sells at retail
          available,
          inStock: Number(available) > 0,
        };
      }),
    })),
  });
});

/** GET /api/storefront/stock/:code — real-time stock for one SKU/barcode. */
storefrontRouter.get("/stock/:code", async (req, res) => {
  const code = (req.params.code ?? "").trim();
  const variant = await prisma.productVariant.findFirst({
    where: { isActive: true, OR: [{ sku: code }, { barcode: code }] },
    select: { id: true, sku: true, retailPrice: true },
  });
  if (!variant) throw notFound("No product matches that code");
  const available = (await getVariantStock([variant.id])).get(variant.id)?.available ?? "0";
  res.json({ sku: variant.sku, price: variant.retailPrice.toString(), available, inStock: Number(available) > 0 });
});

/** Resolve [{sku, quantity}] → [{variantId, quantity, retailPrice}]. */
async function resolveSkus(lines: { sku: string; quantity: number; unitPrice?: number }[]) {
  const variants = await prisma.productVariant.findMany({ where: { sku: { in: lines.map((l) => l.sku) }, isActive: true } });
  const bySku = new Map(variants.map((v) => [v.sku, v]));
  return lines.map((l) => {
    const v = bySku.get(l.sku);
    if (!v) throw badRequest(`Unknown SKU: ${l.sku}`);
    return { variantId: v.id, quantity: l.quantity, unitPrice: l.unitPrice ?? Number(v.retailPrice) };
  });
}

const reserveSchema = z.object({
  cartId: z.string().min(1),
  lines: z.array(z.object({ sku: z.string().min(1), quantity: z.coerce.number().positive() })).min(1),
});

/**
 * POST /api/storefront/reservations — hold the cart's items for a short window
 * (RESERVATION_TTL_MINUTES) so the last piece can't be bought twice while the
 * customer checks out. Idempotent per cartId. 409 if an item can't be held.
 */
storefrontRouter.post("/reservations", async (req, res) => {
  const { cartId, lines } = reserveSchema.parse(req.body);
  const resolved = await resolveSkus(lines);
  const result = await reserveCart(cartId, resolved.map((l) => ({ variantId: l.variantId, quantity: l.quantity })));
  res.status(201).json({ cartId: result.cartId, expiresAt: result.expiresAt });
});

/** DELETE /api/storefront/reservations/:cartId — release a cart's holds. */
storefrontRouter.delete("/reservations/:cartId", async (req, res) => {
  const released = await releaseCart(req.params.cartId ?? "");
  res.json({ released });
});

const placeOrderSchema = z.object({
  idempotencyKey: z.string().min(1).optional(),
  cartId: z.string().min(1).optional(),
  customer: z.object({
    name: z.string().min(1),
    phone: z.string().optional(),
    stateCode: z.string().regex(/^\d{2}$/).optional(),
  }),
  // unitPrice optional — server falls back to the variant's retail price.
  lines: z.array(z.object({ sku: z.string().min(1), quantity: z.coerce.number().positive(), unitPrice: z.coerce.number().nonnegative().optional() })).min(1),
  payment: z.object({ method: z.enum(["CASH", "UPI", "CARD", "BANK_TRANSFER"]), amount: z.coerce.number().nonnegative().optional(), reference: z.string().optional() }).optional(),
});

function orderResponse(o: { id: string; orderNumber: string; grandTotal: { toString(): string }; invoice: { invoiceNumber: string } | null; payments: { amount: unknown }[] }) {
  const pay = summarize(o.grandTotal.toString(), o.payments as { amount: string }[]);
  return {
    orderId: o.id,
    orderNumber: o.orderNumber,
    invoiceNumber: o.invoice?.invoiceNumber ?? null,
    grandTotal: pay.grandTotal,
    amountPaid: pay.amountPaid,
    balance: pay.balance,
    paymentStatus: pay.paymentStatus,
  };
}

/**
 * POST /api/storefront/orders — place an online order.
 * Reuses the SAME core sale path (createSale), so the per-variant lock and the
 * never-go-below-zero guarantee apply to online orders exactly as to shop sales.
 * Option A: stock is decremented IMMEDIATELY (no hold), and the owner is
 * notified. Idempotent on `idempotencyKey` so a website retry can't double-order.
 */
storefrontRouter.post("/orders", async (req, res) => {
  const input = placeOrderSchema.parse(req.body);

  // Idempotent replay: same key returns the original order, no second decrement.
  if (input.idempotencyKey) {
    const existing = await prisma.order.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { invoice: { select: { invoiceNumber: true } }, payments: { select: { amount: true } } },
    });
    if (existing) return res.status(200).json({ order: orderResponse(existing), idempotentReplay: true });
  }

  const online = await prisma.branch.findUnique({ where: { code: "ONLINE" } });
  if (!online) throw notFound("Online branch is not configured");

  // Resolve SKUs → variants; default each price to retail when not supplied.
  const skus = input.lines.map((l) => l.sku);
  const lines = await resolveSkus(input.lines);

  // If this cart had holds, release them first so they don't double-count
  // against availability when the SALE decrements on-hand.
  if (input.cartId) await releaseCart(input.cartId);

  const sale = await createSale({
    branchId: online.id,
    channel: "ONLINE",
    customerName: input.customer.name,
    customerPhone: input.customer.phone,
    customerStateCode: input.customer.stateCode,
    idempotencyKey: input.idempotencyKey,
    payment: input.payment,
    lines,
  });

  // Fire owner notification (outside the stock transaction — sale is committed),
  // unless the owner has switched online-order notifications off in settings.
  if (await onlineOrderNotificationEnabled()) {
    const itemCount = lines.reduce((s, l) => s + Number(l.quantity), 0);
    await notifyOwner({
      type: "ONLINE_ORDER",
      title: "New online order",
      body: `${input.customer.name} ordered ${itemCount} item(s) online — ₹${sale.grandTotal} (${sale.orderNumber}).`,
      metadata: { orderId: sale.orderId, orderNumber: sale.orderNumber, grandTotal: sale.grandTotal, skus },
    }).catch((e) => console.error("notifyOwner failed:", e));
  }

  res.status(201).json({
    order: {
      orderId: sale.orderId,
      orderNumber: sale.orderNumber,
      invoiceNumber: sale.invoiceNumber,
      grandTotal: sale.grandTotal,
      amountPaid: sale.amountPaid,
      balance: sale.balance,
      paymentStatus: sale.paymentStatus,
    },
  });
});
