import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { unlink } from "node:fs/promises";
import { Prisma, StockItemType, LedgerReason } from "@prisma/client";
import { prisma } from "../src/lib/prisma.js";
import { postLedgerEntry } from "../src/lib/ledger.js";
import { createSale, quoteSale } from "../src/lib/sales.js";

const D = Prisma.Decimal;

const COST = 500;
const RETAIL = 1200; // reference / suggested price

let branchId: string;
let ownerId: string;
let productId: string;
let variantId: string;
const orderIds: string[] = [];

beforeAll(async () => {
  const branch =
    (await prisma.branch.findFirst({ where: { isActive: true } })) ??
    (await prisma.branch.create({ data: { name: "Test Shop", code: `TST-${Date.now()}`, type: "PHYSICAL" } }));
  branchId = branch.id;

  const owner = await prisma.user.findFirst({ where: { role: "OWNER" } });
  ownerId = owner!.id;

  const product = await prisma.product.create({
    data: {
      name: "Pricing Test Lehenga",
      hsnCode: "6204",
      variants: {
        create: { sku: `PRICE-TEST-${Date.now()}`, costPrice: new D(COST), wholesalePrice: new D(800), retailPrice: new D(RETAIL), reorderLevel: new D(0) },
      },
    },
    include: { variants: true },
  });
  productId = product.id;
  variantId = product.variants[0]!.id;

  await prisma.$transaction((tx) =>
    postLedgerEntry(tx, { itemType: StockItemType.VARIANT, itemId: variantId, quantity: 50, reason: LedgerReason.PURCHASE, unitCost: COST, refType: "Test" }),
  );
});

afterAll(async () => {
  const invs = await prisma.invoice.findMany({ where: { orderId: { in: orderIds } }, select: { pdfPath: true } });
  for (const i of invs) if (i.pdfPath) await unlink(i.pdfPath).catch(() => {});
  await prisma.invoice.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.payment.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.orderLine.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.auditLog.deleteMany({ where: { entity: "Order", entityId: { in: orderIds } } });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.stockLedger.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
  await prisma.stockBalance.deleteMany({ where: { itemType: StockItemType.VARIANT, itemId: variantId } });
  await prisma.productVariant.deleteMany({ where: { id: variantId } });
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.$disconnect();
});

describe("point-of-sale pricing", () => {
  it("quote returns reference/discount/belowCost but NEVER the cost price", async () => {
    const quote = await quoteSale([
      { variantId, unitPrice: 1000 }, // below reference, above cost
      { variantId, unitPrice: 400 }, //  below cost (soft warning)
    ]);

    expect(quote[0]).toMatchObject({ referencePrice: "1200", finalPrice: "1000", discountAmount: "200", discountApplied: true, belowCost: false });
    expect(quote[1]).toMatchObject({ finalPrice: "400", belowCost: true });

    // No cost field leaks. (Lowercase "cost" catches costPrice/costPriceSnapshot;
    // "belowCost" has a capital C so it isn't a false match.)
    const serialized = JSON.stringify(quote);
    expect(serialized).not.toContain("cost");
    expect(Object.keys(quote[0]!)).not.toContain("costPrice");
    expect(Object.keys(quote[0]!)).not.toContain("costPriceSnapshot");
  });

  it("snapshots reference price, records discount + approver, flags below-cost; result has no cost", async () => {
    // Sell 1 unit at ₹400 — below the ₹1200 reference AND below ₹500 cost.
    const sale = await createSale({
      branchId,
      createdById: ownerId,
      lines: [{ variantId, quantity: 1, unitPrice: 400 }],
    });
    orderIds.push(sale.orderId);

    // Result is safe for any role: belowCost boolean present, cost absent.
    expect(sale.anyBelowCost).toBe(true);
    expect(sale.lines[0]).toMatchObject({ referencePrice: "1200", finalPrice: "400", discountAmount: "800", belowCost: true });
    const saleJson = JSON.stringify(sale);
    expect(saleJson).not.toContain("costPrice");
    expect(saleJson).not.toContain("costPriceSnapshot");
    expect(sale.lines.every((l) => !Object.keys(l).includes("costPrice"))).toBe(true);

    // The order line persisted the snapshot + the approver.
    const line = await prisma.orderLine.findFirstOrThrow({ where: { orderId: sale.orderId } });
    expect(Number(line.referencePrice)).toBe(1200);
    expect(Number(line.finalPrice)).toBe(400);
    expect(Number(line.discountAmount)).toBe(800);
    expect(line.belowCost).toBe(true);
    expect(line.discountApprovedById).toBe(ownerId); // who approved the discount

    // Audit trail: the sale + a dedicated below-cost record, both attributed.
    const audits = await prisma.auditLog.findMany({ where: { entity: "Order", entityId: sale.orderId } });
    const actions = audits.map((a) => a.action);
    expect(actions).toContain("SALE_CREATE");
    expect(actions).toContain("SALE_BELOW_COST");
    expect(audits.find((a) => a.action === "SALE_CREATE")!.actorId).toBe(ownerId);

    // Now change the list price — the snapshot on the past sale must NOT move.
    await prisma.productVariant.update({ where: { id: variantId }, data: { retailPrice: new D(9999) } });
    const lineAfter = await prisma.orderLine.findUniqueOrThrow({ where: { id: line.id } });
    expect(Number(lineAfter.referencePrice)).toBe(1200); // still the price at sale time
  });
});
