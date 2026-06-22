import { Router } from "express";
import { z } from "zod";
import QRCode from "qrcode";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly, canSeeCost } from "../middleware/auth.js";
import { getVariantStock } from "../lib/stock.js";
import { audit } from "../lib/audit.js";
import { notFound, badRequest } from "../lib/errors.js";

export const productsRouter = Router();
productsRouter.use(authenticate);

const D = Prisma.Decimal;

const variantInput = z.object({
  sku: z.string().min(1),
  name: z.string().optional(),
  attributes: z.record(z.string(), z.any()).optional(),
  costPrice: z.coerce.number().nonnegative(),
  wholesalePrice: z.coerce.number().nonnegative(),
  retailPrice: z.coerce.number().nonnegative(),
  reorderLevel: z.coerce.number().nonnegative().default(0),
  hsnCodeOverride: z.string().optional(),
});

const createProductSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  category: z.string().optional(),
  hsnCode: z.string().min(1),
  gstRate: z.coerce.number().min(0).max(100).optional(),
  variants: z.array(variantInput).min(1),
});

/** Strip cost/margin fields for staff. */
function presentVariant(v: any, seeCost: boolean) {
  const base = {
    id: v.id,
    sku: v.sku,
    barcode: v.barcode,
    name: v.name,
    attributes: v.attributes,
    retailPrice: v.retailPrice?.toString?.() ?? String(v.retailPrice),
    reorderLevel: v.reorderLevel?.toString?.() ?? String(v.reorderLevel),
  };
  if (!seeCost) return base;
  return {
    ...base,
    costPrice: v.costPrice?.toString?.() ?? String(v.costPrice),
    wholesalePrice: v.wholesalePrice?.toString?.() ?? String(v.wholesalePrice),
    margin: new D(v.retailPrice).sub(v.costPrice).toString(),
  };
}

/** GET /api/products — list with live global stock and low-stock flag. */
productsRouter.get("/", async (req, res) => {
  const seeCost = canSeeCost(req);
  const search = (req.query.search as string | undefined)?.trim();

  const products = await prisma.product.findMany({
    where: {
      isActive: true,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { category: { contains: search, mode: "insensitive" } },
              { variants: { some: { sku: { contains: search, mode: "insensitive" } } } },
            ],
          }
        : {}),
    },
    include: { variants: { where: { isActive: true } } },
    orderBy: { createdAt: "desc" },
  });

  const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
  const stockMap = await getVariantStock(variantIds);

  const data = products.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    category: p.category,
    hsnCode: p.hsnCode,
    gstRate: p.gstRate?.toString() ?? null,
    variants: p.variants.map((v) => {
      const stock = stockMap.get(v.id)!;
      const lowStock = new D(stock.available).lessThan(v.reorderLevel);
      return { ...presentVariant(v, seeCost), stock, lowStock };
    }),
  }));

  res.json({ products: data });
});

/**
 * GET /api/products/lookup/:code — resolve a scanned barcode (or typed SKU) to
 * one variant for the POS. Role-aware: staff get the reference (retail) price
 * but never cost. Scanning only LOOKS UP the product; it never locks the price.
 */
productsRouter.get("/lookup/:code", async (req, res) => {
  const seeCost = canSeeCost(req);
  const code = (req.params.code ?? "").trim();
  const variant = await prisma.productVariant.findFirst({
    where: { isActive: true, OR: [{ barcode: code }, { sku: code }] },
    include: { product: { select: { name: true, category: true } } },
  });
  if (!variant) throw notFound("No product matches that code");

  const stock = (await getVariantStock([variant.id])).get(variant.id)!;
  res.json({
    item: {
      ...presentVariant(variant, seeCost),
      productName: variant.product.name,
      category: variant.product.category,
      stock,
      lowStock: new D(stock.available).lessThan(variant.reorderLevel),
    },
  });
});

/** GET /api/products/:id */
productsRouter.get("/:id", async (req, res) => {
  const seeCost = canSeeCost(req);
  const p = await prisma.product.findUnique({
    where: { id: req.params.id ?? "" },
    include: { variants: { where: { isActive: true } } },
  });
  if (!p) throw notFound("Product not found");

  const stockMap = await getVariantStock(p.variants.map((v) => v.id));
  res.json({
    product: {
      id: p.id,
      name: p.name,
      description: p.description,
      category: p.category,
      hsnCode: p.hsnCode,
      gstRate: p.gstRate?.toString() ?? null,
      variants: p.variants.map((v) => {
        const stock = stockMap.get(v.id)!;
        return {
          ...presentVariant(v, seeCost),
          stock,
          lowStock: new D(stock.available).lessThan(v.reorderLevel),
        };
      }),
    },
  });
});

/** POST /api/products — create product + variants (owner only). */
productsRouter.post("/", ownerOnly, async (req, res) => {
  const input = createProductSchema.parse(req.body);

  const skus = input.variants.map((v) => v.sku);
  if (new Set(skus).size !== skus.length) throw badRequest("Duplicate SKU in request");

  const existing = await prisma.productVariant.findFirst({ where: { sku: { in: skus } } });
  if (existing) throw badRequest(`SKU already exists: ${existing.sku}`);

  const product = await prisma.product.create({
    data: {
      name: input.name,
      description: input.description,
      category: input.category,
      hsnCode: input.hsnCode,
      gstRate: input.gstRate != null ? new D(input.gstRate) : null,
      variants: {
        create: input.variants.map((v) => ({
          sku: v.sku,
          name: v.name,
          attributes: v.attributes as object | undefined,
          costPrice: new D(v.costPrice),
          wholesalePrice: new D(v.wholesalePrice),
          retailPrice: new D(v.retailPrice),
          reorderLevel: new D(v.reorderLevel),
          hsnCodeOverride: v.hsnCodeOverride,
        })),
      },
    },
    include: { variants: true },
  });

  await audit({
    actorId: req.user!.sub,
    action: "PRODUCT_CREATE",
    entity: "Product",
    entityId: product.id,
    metadata: { name: product.name, variantCount: product.variants.length },
  });

  res.status(201).json({ product });
});

/**
 * GET /api/products/variants/:id/barcode — PNG QR encoding the variant barcode.
 * The POS scans this to look up the variant (it never locks the selling price).
 */
productsRouter.get("/variants/:id/barcode", async (req, res) => {
  const variant = await prisma.productVariant.findUnique({ where: { id: req.params.id ?? "" } });
  if (!variant) throw notFound("Variant not found");

  const png = await QRCode.toBuffer(variant.barcode, {
    type: "png",
    width: 512,
    margin: 2,
    color: { dark: "#0c0b0e", light: "#ffffff" },
  });
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Content-Disposition", `inline; filename="${variant.sku}.png"`);
  res.send(png);
});
