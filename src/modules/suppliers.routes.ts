import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { audit } from "../lib/audit.js";

export const suppliersRouter = Router();
suppliersRouter.use(authenticate);

/** GET /api/suppliers */
suppliersRouter.get("/", async (_req, res) => {
  const suppliers = await prisma.supplier.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true, phone: true, gstin: true, stateCode: true },
  });
  res.json({ suppliers });
});

const supplierSchema = z.object({
  name: z.string().min(1),
  phone: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  gstin: z.string().max(15).optional(),
  stateCode: z.string().regex(/^\d{2}$/, "2-digit GST state code").optional(),
  address: z.string().optional(),
});

/** POST /api/suppliers (owner) */
suppliersRouter.post("/", ownerOnly, async (req, res) => {
  const input = supplierSchema.parse(req.body);
  const supplier = await prisma.supplier.create({
    data: {
      name: input.name,
      phone: input.phone,
      email: input.email || undefined,
      gstin: input.gstin,
      stateCode: input.stateCode,
      address: input.address,
    },
  });
  await audit({
    actorId: req.user!.sub, action: "SUPPLIER_CREATE",
    entity: "Supplier", entityId: supplier.id, metadata: { name: supplier.name },
  });
  res.status(201).json({ supplier: { id: supplier.id, name: supplier.name } });
});
