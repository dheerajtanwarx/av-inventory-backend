import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { getRawMaterialStock } from "../lib/stock.js";
import { audit } from "../lib/audit.js";

// Reference/lookup data used to populate forms: branches + raw materials.
export const referenceRouter = Router();
referenceRouter.use(authenticate);

const D = Prisma.Decimal;

/** GET /api/branches — record-keeping labels (shops + online). No stock. */
referenceRouter.get("/branches", async (_req, res) => {
  const branches = await prisma.branch.findMany({
    where: { isActive: true },
    orderBy: { code: "asc" },
    select: { id: true, name: true, code: true, type: true },
  });
  res.json({ branches });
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
