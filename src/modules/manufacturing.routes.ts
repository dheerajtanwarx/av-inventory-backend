import { Router } from "express";
import { z } from "zod";
import { Prisma, StockItemType, LedgerReason } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { postLedgerEntry } from "../lib/ledger.js";
import { checkLowStock } from "../lib/lowstock.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/errors.js";

// Manufacturing touches cost/recipe data — owner-only.
export const manufacturingRouter = Router();
manufacturingRouter.use(authenticate, ownerOnly);

const D = Prisma.Decimal;

/** GET /api/manufacturing/recipes — every variant with its recipe (one call). */
manufacturingRouter.get("/recipes", async (_req, res) => {
  const variants = await prisma.productVariant.findMany({
    where: { isActive: true },
    orderBy: { createdAt: "desc" },
    include: {
      product: { select: { name: true } },
      bom: { include: { rawMaterial: { select: { name: true, unit: true } } } },
    },
  });
  res.json({
    recipes: variants.map((v) => ({
      variantId: v.id,
      productName: v.product.name,
      sku: v.sku,
      lines: v.bom.map((b) => ({
        rawMaterialId: b.rawMaterialId,
        name: b.rawMaterial.name,
        unit: b.rawMaterial.unit,
        quantity: b.quantity.toString(),
      })),
    })),
  });
});

/** GET /api/manufacturing/variants/:id/bom — the recipe for a variant. */
manufacturingRouter.get("/variants/:id/bom", async (req, res) => {
  const variantId = req.params.id ?? "";
  const variant = await prisma.productVariant.findUnique({ where: { id: variantId } });
  if (!variant) throw notFound("Variant not found");

  const lines = await prisma.bomLine.findMany({
    where: { variantId },
    include: { rawMaterial: { select: { name: true, unit: true } } },
  });
  res.json({
    bom: lines.map((l) => ({
      rawMaterialId: l.rawMaterialId,
      name: l.rawMaterial.name,
      unit: l.rawMaterial.unit,
      quantity: l.quantity.toString(),
    })),
  });
});

const bomSchema = z.object({
  lines: z
    .array(z.object({ rawMaterialId: z.string().min(1), quantity: z.coerce.number().positive() }))
    .max(50),
});

/** PUT /api/manufacturing/variants/:id/bom — replace the whole recipe. */
manufacturingRouter.put("/variants/:id/bom", async (req, res) => {
  const variantId = req.params.id ?? "";
  const variant = await prisma.productVariant.findUnique({ where: { id: variantId } });
  if (!variant) throw notFound("Variant not found");

  const { lines } = bomSchema.parse(req.body);

  const rawIds = lines.map((l) => l.rawMaterialId);
  if (new Set(rawIds).size !== rawIds.length) throw badRequest("Duplicate raw material in recipe");
  const known = await prisma.rawMaterial.findMany({ where: { id: { in: rawIds } }, select: { id: true } });
  if (known.length !== rawIds.length) throw badRequest("Unknown raw material in recipe");

  await prisma.$transaction(async (tx) => {
    await tx.bomLine.deleteMany({ where: { variantId } });
    if (lines.length > 0) {
      await tx.bomLine.createMany({
        data: lines.map((l) => ({ variantId, rawMaterialId: l.rawMaterialId, quantity: new D(l.quantity) })),
      });
    }
    await audit(
      { actorId: req.user!.sub, action: "BOM_UPDATE", entity: "ProductVariant", entityId: variantId, metadata: { lines: lines.length } },
      tx,
    );
  });

  res.json({ ok: true, lineCount: lines.length });
});

/** GET /api/manufacturing/production — recent production runs. */
manufacturingRouter.get("/production", async (_req, res) => {
  const orders = await prisma.productionOrder.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      variant: { select: { sku: true, product: { select: { name: true } } } },
    },
  });
  res.json({
    production: orders.map((o) => ({
      id: o.id,
      productName: o.variant.product.name,
      sku: o.variant.sku,
      quantity: o.quantity.toString(),
      createdAt: o.createdAt,
    })),
  });
});

const produceSchema = z.object({
  variantId: z.string().min(1),
  quantity: z.coerce.number().positive(),
});

/**
 * POST /api/manufacturing/production — run production.
 * Consumes raw material per the BOM (PRODUCTION_CONSUME) and outputs finished
 * goods (PRODUCTION_OUTPUT) in ONE transaction. The consume entries are
 * oversell-guarded, so a run with insufficient raw material fails atomically —
 * no half-made production, no negative raw stock.
 */
manufacturingRouter.post("/production", async (req, res) => {
  const input = produceSchema.parse(req.body);

  const [variant, bom] = await Promise.all([
    prisma.productVariant.findUnique({ where: { id: input.variantId } }),
    prisma.bomLine.findMany({ where: { variantId: input.variantId } }),
  ]);
  if (!variant) throw notFound("Variant not found");
  if (bom.length === 0) throw badRequest("This product has no recipe (BOM) yet — set one before producing.");

  const qty = new D(input.quantity);

  const order = await prisma.$transaction(async (tx) => {
    const created = await tx.productionOrder.create({
      data: { variantId: input.variantId, quantity: qty },
    });

    // Consume raw materials (guarded against going below zero).
    for (const line of bom) {
      await postLedgerEntry(tx, {
        itemType: StockItemType.RAW_MATERIAL,
        itemId: line.rawMaterialId,
        quantity: line.quantity.mul(qty),
        reason: LedgerReason.PRODUCTION_CONSUME,
        refType: "ProductionOrder",
        refId: created.id,
        createdById: req.user!.sub,
      });
    }

    // Output finished goods.
    await postLedgerEntry(tx, {
      itemType: StockItemType.VARIANT,
      itemId: input.variantId,
      quantity: input.quantity,
      reason: LedgerReason.PRODUCTION_OUTPUT,
      unitCost: variant.costPrice,
      refType: "ProductionOrder",
      refId: created.id,
      createdById: req.user!.sub,
    });

    await audit(
      {
        actorId: req.user!.sub,
        action: "PRODUCTION_RUN",
        entity: "ProductionOrder",
        entityId: created.id,
        metadata: { variant: variant.sku, quantity: input.quantity, bomLines: bom.length },
      },
      tx,
    );

    return created;
  });

  // Best-effort low-stock alerts for the raw materials just consumed.
  for (const line of bom) {
    await checkLowStock(StockItemType.RAW_MATERIAL, line.rawMaterialId).catch(() => {});
  }

  res.status(201).json({ production: { id: order.id, quantity: order.quantity.toString() } });
});
