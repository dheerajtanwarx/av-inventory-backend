import { Router } from "express";
import { z } from "zod";
import { Prisma, StockItemType, LedgerReason } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { postLedgerEntry } from "../lib/ledger.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/errors.js";

// Purchases carry cost prices, so the whole module is owner-only.
export const purchasesRouter = Router();
purchasesRouter.use(authenticate, ownerOnly);

const D = Prisma.Decimal;

const lineSchema = z
  .object({
    itemType: z.nativeEnum(StockItemType),
    variantId: z.string().optional(),
    rawMaterialId: z.string().optional(),
    quantity: z.coerce.number().positive(),
    unitCost: z.coerce.number().nonnegative(),
  })
  .refine((l) => (l.itemType === "VARIANT" ? !!l.variantId : !!l.rawMaterialId), {
    message: "VARIANT lines need variantId; RAW_MATERIAL lines need rawMaterialId",
  });

const createPurchaseSchema = z.object({
  supplierId: z.string().min(1),
  invoiceNo: z.string().optional(),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1),
});

/** GET /api/purchases — recent purchases with supplier + line count. */
purchasesRouter.get("/", async (_req, res) => {
  const purchases = await prisma.purchase.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      supplier: { select: { name: true } },
      _count: { select: { lines: true } },
    },
  });
  res.json({
    purchases: purchases.map((p) => ({
      id: p.id,
      supplierName: p.supplier.name,
      invoiceNo: p.invoiceNo,
      lineCount: p._count.lines,
      totalCost: p.totalCost.toString(),
      createdAt: p.createdAt,
    })),
  });
});

/**
 * POST /api/purchases — record a purchase and bring its stock IN.
 * Everything (purchase header, lines, ledger entries, audit) happens in ONE
 * transaction, so stock-in is atomic with the document that justifies it.
 */
purchasesRouter.post("/", async (req, res) => {
  const input = createPurchaseSchema.parse(req.body);

  const supplier = await prisma.supplier.findUnique({ where: { id: input.supplierId } });
  if (!supplier) throw notFound("Supplier not found");

  // Validate every referenced item exists before touching stock.
  const variantIds = input.lines.filter((l) => l.itemType === "VARIANT").map((l) => l.variantId!);
  const rawIds = input.lines.filter((l) => l.itemType === "RAW_MATERIAL").map((l) => l.rawMaterialId!);
  const [variants, raws] = await Promise.all([
    prisma.productVariant.findMany({ where: { id: { in: variantIds } }, select: { id: true } }),
    prisma.rawMaterial.findMany({ where: { id: { in: rawIds } }, select: { id: true } }),
  ]);
  const knownVariants = new Set(variants.map((v) => v.id));
  const knownRaws = new Set(raws.map((r) => r.id));
  for (const l of input.lines) {
    if (l.itemType === "VARIANT" && !knownVariants.has(l.variantId!)) throw badRequest(`Unknown variant: ${l.variantId}`);
    if (l.itemType === "RAW_MATERIAL" && !knownRaws.has(l.rawMaterialId!)) throw badRequest(`Unknown raw material: ${l.rawMaterialId}`);
  }

  const totalCost = input.lines.reduce((sum, l) => sum.add(new D(l.quantity).mul(l.unitCost)), new D(0));

  const purchase = await prisma.$transaction(async (tx) => {
    const created = await tx.purchase.create({
      data: {
        supplierId: input.supplierId,
        invoiceNo: input.invoiceNo,
        notes: input.notes,
        totalCost,
        lines: {
          create: input.lines.map((l) => ({
            itemType: l.itemType,
            variantId: l.itemType === "VARIANT" ? l.variantId : null,
            rawMaterialId: l.itemType === "RAW_MATERIAL" ? l.rawMaterialId : null,
            quantity: new D(l.quantity),
            unitCost: new D(l.unitCost),
          })),
        },
      },
    });

    // Bring stock IN through the ledger (the only legal way stock changes).
    for (const l of input.lines) {
      await postLedgerEntry(tx, {
        itemType: l.itemType,
        itemId: l.itemType === "VARIANT" ? l.variantId! : l.rawMaterialId!,
        quantity: l.quantity,
        reason: LedgerReason.PURCHASE,
        unitCost: l.unitCost,
        refType: "Purchase",
        refId: created.id,
        createdById: req.user!.sub,
      });
    }

    await audit(
      {
        actorId: req.user!.sub,
        action: "PURCHASE_CREATE",
        entity: "Purchase",
        entityId: created.id,
        metadata: { supplier: supplier.name, lines: input.lines.length, totalCost: totalCost.toString() },
      },
      tx,
    );

    return created;
  });

  res.status(201).json({ purchase: { id: purchase.id, totalCost: purchase.totalCost.toString() } });
});
