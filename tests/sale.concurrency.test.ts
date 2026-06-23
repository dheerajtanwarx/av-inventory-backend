import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { unlink } from "node:fs/promises";
import { Prisma, StockItemType, LedgerReason } from "@prisma/client";
import { prisma } from "../src/lib/prisma.js";
import { postLedgerEntry } from "../src/lib/ledger.js";
import { createSale } from "../src/lib/sales.js";
import { AppError } from "../src/lib/errors.js";

const D = Prisma.Decimal;

const STARTING_STOCK = 5;
const PARALLEL_BUYERS = 20;

let branchId: string;
let productId: string;
let variantId: string;
const createdOrderIds: string[] = [];

beforeAll(async () => {
  // A branch (label) to attach the orders to.
  const branch =
    (await prisma.branch.findFirst({ where: { isActive: true } })) ??
    (await prisma.branch.create({ data: { name: "Test Shop", code: `TST-${Date.now()}`, type: "PHYSICAL" } }));
  branchId = branch.id;

  // A fresh product + variant unique to this run.
  const sku = `CONC-TEST-${Date.now()}`;
  const product = await prisma.product.create({
    data: {
      name: "Concurrency Test Lehenga",
      hsnCode: "6204",
      variants: {
        create: { sku, costPrice: new D(500), wholesalePrice: new D(800), retailPrice: new D(1200), reorderLevel: new D(0) },
      },
    },
    include: { variants: true },
  });
  productId = product.id;
  variantId = product.variants[0]!.id;

  // Opening stock of exactly 5, posted through the ledger.
  await prisma.$transaction(async (tx) => {
    await postLedgerEntry(tx, {
      itemType: StockItemType.VARIANT,
      itemId: variantId,
      quantity: STARTING_STOCK,
      reason: LedgerReason.PURCHASE,
      unitCost: 500,
      refType: "Test",
      note: "Opening stock for concurrency test",
    });
  });
});

afterAll(async () => {
  // Tidy up everything this test created so it can be re-run.
  if (createdOrderIds.length) {
    const invs = await prisma.invoice.findMany({ where: { orderId: { in: createdOrderIds } }, select: { pdfPath: true } });
    for (const i of invs) if (i.pdfPath) await unlink(i.pdfPath).catch(() => {});
    await prisma.invoice.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.orderLine.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
    await prisma.auditLog.deleteMany({ where: { entity: "Order", entityId: { in: createdOrderIds } } });
  }
  if (variantId) {
    await prisma.stockLedger.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
    await prisma.stockBalance.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
    await prisma.productVariant.deleteMany({ where: { id: variantId } });
  }
  if (productId) await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.$disconnect();
});

describe("createSale concurrency", () => {
  it(
    "lets exactly 5 of 20 parallel buyers win the last 5 pieces; stock never goes negative",
    async () => {
      // Fire 20 "buy 1" sales for the SAME variant, all at once.
      const attempts = Array.from({ length: PARALLEL_BUYERS }, () =>
        createSale({
          branchId,
          lines: [{ variantId, quantity: 1, unitPrice: 1200 }],
        }),
      );
      const results = await Promise.allSettled(attempts);

      const succeeded = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ orderId: string }>[];
      const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];

      for (const s of succeeded) createdOrderIds.push(s.value.orderId);

      const finalBalance = await prisma.stockBalance.findUnique({
        where: { itemType_itemId: { itemType: StockItemType.VARIANT, itemId: variantId } },
      });
      // eslint-disable-next-line no-console
      console.log(
        `\n  ── Concurrency result ──────────────────────────────\n` +
          `   started with stock : ${STARTING_STOCK}\n` +
          `   parallel buyers    : ${PARALLEL_BUYERS} (each buying 1)\n` +
          `   succeeded          : ${succeeded.length}\n` +
          `   failed (out of stock): ${failed.length}\n` +
          `   final stock        : ${Number(finalBalance!.onHand)} (never negative)\n` +
          `  ─────────────────────────────────────────────────────\n`,
      );

      // Exactly the 5 available pieces sell; the other 15 fail.
      expect(succeeded.length).toBe(STARTING_STOCK);
      expect(failed.length).toBe(PARALLEL_BUYERS - STARTING_STOCK);

      // Every failure is a clean "out of stock" rejection — nothing else.
      for (const f of failed) {
        expect(f.reason).toBeInstanceOf(AppError);
        expect((f.reason as AppError).code).toBe("INSUFFICIENT_STOCK");
        expect((f.reason as AppError).statusCode).toBe(409);
      }

      // Final stock is exactly 0 — and never went negative.
      const balance = await prisma.stockBalance.findUnique({
        where: { itemType_itemId: { itemType: StockItemType.VARIANT, itemId: variantId } },
      });
      expect(Number(balance!.onHand)).toBe(0);
      expect(Number(balance!.reserved)).toBe(0);
      expect(Number(balance!.onHand) - Number(balance!.reserved)).toBe(0);
      expect(Number(balance!.onHand)).toBeGreaterThanOrEqual(0);

      // Ledger truth: +5 opening, -1 × 5 sales = 0. Exactly 5 SALE rows exist.
      const ledger = await prisma.stockLedger.findMany({
        where: { itemType: StockItemType.VARIANT, itemId: variantId },
      });
      const sum = ledger.reduce((acc, e) => acc + Number(e.quantityDelta), 0);
      expect(sum).toBe(0);
      expect(ledger.filter((e) => e.reason === LedgerReason.SALE).length).toBe(STARTING_STOCK);

      // And exactly 5 orders were persisted (the 15 losers rolled back fully).
      const persistedOrders = await prisma.order.count({ where: { id: { in: createdOrderIds } } });
      expect(persistedOrders).toBe(STARTING_STOCK);

      // Invoice numbers: 5 distinct, well-formed, no collision under concurrency.
      // Format is the owner-configured prefix + financial year + "/" + sequence
      // (default prefix "INV-"), e.g. "INV-2026-27/000046".
      const invoices = await prisma.invoice.findMany({ where: { orderId: { in: createdOrderIds } }, select: { invoiceNumber: true } });
      const numbers = invoices.map((i) => i.invoiceNumber);
      expect(numbers.length).toBe(STARTING_STOCK);
      expect(new Set(numbers).size).toBe(STARTING_STOCK); // all unique
      for (const n of numbers) expect(n).toMatch(/^INV-\d{4}-\d{2}\/\d{6}$/);
    },
    30000,
  );
});
