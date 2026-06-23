import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { getRawMaterialStock } from "../lib/stock.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/errors.js";

// Reference/lookup data used to populate forms: branches + raw materials.
export const referenceRouter = Router();
referenceRouter.use(authenticate);

const D = Prisma.Decimal;

/** GET /api/branches — active record-keeping labels (shops + online). No stock. */
referenceRouter.get("/branches", async (_req, res) => {
  const branches = await prisma.branch.findMany({
    where: { isActive: true },
    orderBy: { code: "asc" },
    select: { id: true, name: true, code: true, type: true },
  });
  res.json({ branches });
});

/**
 * GET /api/branches/all — every branch incl. deactivated (owner, Settings page).
 * A branch is a LABEL ONLY; deactivating it just hides it from new orders and
 * never touches stock (stock is one global pool).
 */
referenceRouter.get("/branches/all", ownerOnly, async (_req, res) => {
  const branches = await prisma.branch.findMany({
    orderBy: [{ isActive: "desc" }, { code: "asc" }],
    select: { id: true, name: true, code: true, type: true, isActive: true, createdAt: true },
  });
  res.json({ branches });
});

const branchCreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,12}$/, "2–12 chars: A–Z, 0–9, - or _"),
  type: z.enum(["PHYSICAL", "ONLINE"]).default("PHYSICAL"),
});

/**
 * POST /api/branches (owner) — add a new shop/label. Adding a branch needs NO
 * code change: it is a row, referenced by orders for record-keeping only.
 */
referenceRouter.post("/branches", ownerOnly, async (req, res) => {
  const input = branchCreateSchema.parse(req.body);
  if (await prisma.branch.findUnique({ where: { code: input.code } })) {
    throw badRequest("A branch with that code already exists");
  }
  const branch = await prisma.branch.create({
    data: { name: input.name, code: input.code, type: input.type },
    select: { id: true, name: true, code: true, type: true, isActive: true, createdAt: true },
  });
  await audit({ actorId: req.user!.sub, action: "BRANCH_CREATE", entity: "Branch", entityId: branch.id, metadata: { code: branch.code, name: branch.name } });
  res.status(201).json({ branch });
});

const branchUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, "Nothing to update");

/** PATCH /api/branches/:id (owner) — rename or (de)activate. Code is immutable. */
referenceRouter.patch("/branches/:id", ownerOnly, async (req, res) => {
  const id = req.params.id ?? "";
  const input = branchUpdateSchema.parse(req.body);
  const target = await prisma.branch.findUnique({ where: { id } });
  if (!target) throw notFound("Branch not found");

  // Never leave zero active branches — sales need at least one label.
  if (input.isActive === false && target.isActive) {
    const activeCount = await prisma.branch.count({ where: { isActive: true } });
    if (activeCount <= 1) throw badRequest("At least one active branch is required");
  }

  const branch = await prisma.branch.update({
    where: { id },
    data: { name: input.name, isActive: input.isActive },
    select: { id: true, name: true, code: true, type: true, isActive: true, createdAt: true },
  });
  await audit({ actorId: req.user!.sub, action: "BRANCH_UPDATE", entity: "Branch", entityId: id, metadata: { name: input.name, isActive: input.isActive } });
  res.json({ branch });
});

/** GET /api/raw-materials — with live global stock. */
referenceRouter.get("/raw-materials", async (_req, res) => {
  const rawMaterials = await prisma.rawMaterial.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
  });
  const stockMap = await getRawMaterialStock(rawMaterials.map((r) => r.id));
  res.json({
    rawMaterials: rawMaterials.map((r) => {
      const available = stockMap.get(r.id)?.available ?? "0";
      return {
        id: r.id, name: r.name, unit: r.unit, hsnCode: r.hsnCode,
        reorderLevel: r.reorderLevel.toString(),
        available,
        lowStock: Number(available) < Number(r.reorderLevel),
      };
    }),
  });
});

const rawMaterialSchema = z.object({
  name: z.string().min(1),
  unit: z.string().min(1), // "meter", "kg", "piece"
  hsnCode: z.string().optional(),
  reorderLevel: z.coerce.number().nonnegative().default(0),
});

/** POST /api/raw-materials (owner) */
referenceRouter.post("/raw-materials", ownerOnly, async (req, res) => {
  const input = rawMaterialSchema.parse(req.body);
  const rm = await prisma.rawMaterial.create({
    data: {
      name: input.name,
      unit: input.unit,
      hsnCode: input.hsnCode,
      reorderLevel: new D(input.reorderLevel),
    },
  });
  await audit({
    actorId: req.user!.sub, action: "RAW_MATERIAL_CREATE",
    entity: "RawMaterial", entityId: rm.id, metadata: { name: rm.name },
  });
  res.status(201).json({ rawMaterial: { id: rm.id, name: rm.name, unit: rm.unit } });
});
