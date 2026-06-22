import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { unlink } from "node:fs/promises";
import { Prisma, StockItemType, LedgerReason, OrderStatus } from "@prisma/client";
import { prisma } from "../src/lib/prisma.js";
import { postLedgerEntry } from "../src/lib/ledger.js";
import { createSale } from "../src/lib/sales.js";
import { addPayment, getPaymentSummary } from "../src/lib/payments.js";

const D = Prisma.Decimal;

let branchId: string;
let productId: string;
let variantId: string;
let orderId: string;

beforeAll(async () => {
  const branch =
    (await prisma.branch.findFirst({ where: { isActive: true } })) ??
    (await prisma.branch.create({ data: { name: "Test", code: `TST-${Date.now()}`, type: "PHYSICAL" } }));
  branchId = branch.id;

  const product = await prisma.product.create({
    data: {
      name: "Wholesale Test Lehenga",
      hsnCode: "6204",
      gstRate: new D(0), // keep totals round for the assertions
      variants: { create: { sku: `WH-TEST-${Date.now()}`, costPrice: new D(2000), wholesalePrice: new D(3000), retailPrice: new D(4000), reorderLevel: new D(0) } },
    },
    include: { variants: true },
  });
  productId = product.id;
  variantId = product.variants[0]!.id;

  await prisma.$transaction((tx) =>
    postLedgerEntry(tx, { itemType: StockItemType.VARIANT, itemId: variantId, quantity: 500, reason: LedgerReason.PURCHASE, unitCost: 2000, refType: "Test" }),
  );
});

afterAll(async () => {
  const inv = await prisma.invoice.findFirst({ where: { orderId }, select: { pdfPath: true } });
  if (inv?.pdfPath) await unlink(inv.pdfPath).catch(() => {});
  await prisma.invoice.deleteMany({ where: { orderId } });
  await prisma.payment.deleteMany({ where: { orderId } });
  await prisma.orderLine.deleteMany({ where: { orderId } });
  await prisma.auditLog.deleteMany({ where: { entity: "Order", entityId: orderId } });
  await prisma.order.deleteMany({ where: { id: orderId } });
  await prisma.stockLedger.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
  await prisma.stockBalance.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
  await prisma.productVariant.deleteMany({ where: { id: variantId } });
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.$disconnect();
});

describe("wholesale payment tracking (derived from records)", () => {
  it("advance → partial; deliver while owing; balance payment → paid; all derived", async () => {
    // Wholesale order: 100 units @ 3000 = 300,000. Pay 100,000 advance.
    const sale = await createSale({
      branchId,
      channel: "WHOLESALE",
      customerName: "Sharma Retailers",
      lines: [{ variantId, quantity: 100, unitPrice: 3000 }],
      payment: { method: "BANK_TRANSFER", amount: 100_000 },
    });
    orderId = sale.orderId;

    expect(sale.grandTotal).toBe("300000");
    expect(sale.amountPaid).toBe("100000");
    expect(sale.balance).toBe("200000");
    expect(sale.paymentStatus).toBe("PARTIAL");

    // Deliver the goods (fulfilment) while the balance is still pending.
    await prisma.order.update({ where: { id: orderId }, data: { status: OrderStatus.FULFILLED } });
    let summary = await getPaymentSummary(orderId);
    const delivered = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(delivered.status).toBe("FULFILLED");      // fulfilment changed
    expect(summary.paymentStatus).toBe("PARTIAL");   // payment status independent
    expect(summary.balance).toBe("200000");

    // A later part payment.
    summary = await addPayment(orderId, { amount: 120_000, method: "UPI" });
    expect(summary.amountPaid).toBe("220000");
    expect(summary.balance).toBe("80000");
    expect(summary.paymentStatus).toBe("PARTIAL");

    // Final balance payment clears it.
    summary = await addPayment(orderId, { amount: 80_000, method: "CASH" });
    expect(summary.amountPaid).toBe("300000");
    expect(summary.balance).toBe("0");
    expect(summary.paymentStatus).toBe("PAID");

    // Overpayment is rejected.
    await expect(addPayment(orderId, { amount: 1, method: "CASH" })).rejects.toThrow();

    // Truth check: 3 payment ROWS exist; total is their SUM (nothing overwritten).
    const payments = await prisma.payment.findMany({ where: { orderId } });
    expect(payments.length).toBe(3);
    const sum = payments.reduce((s, p) => s + Number(p.amount), 0);
    expect(sum).toBe(300000);

    // Order still has no stored amountPaid/paymentStatus column — fulfilment only.
    const raw = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(raw).not.toHaveProperty("amountPaid");
    expect(raw).not.toHaveProperty("paymentStatus");
    expect(raw.status).toBe("FULFILLED");
  }, 30000);
});
