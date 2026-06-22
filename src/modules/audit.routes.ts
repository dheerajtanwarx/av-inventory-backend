import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";

// The audit trail is owner-only (it can reveal who discounted/sold what).
export const auditRouter = Router();
auditRouter.use(authenticate, ownerOnly);

/**
 * GET /api/audit?action=&entity=&q=&limit=
 * Who-did-what trail: sales, discounts, below-cost approvals, payments,
 * purchases, production, settings changes, returns, status changes.
 */
auditRouter.get("/", async (req, res) => {
  const action = (req.query.action as string | undefined)?.trim();
  const entity = (req.query.entity as string | undefined)?.trim();
  const q = (req.query.q as string | undefined)?.trim();
  const limit = Math.min(Number(req.query.limit ?? 100) || 100, 300);

  const where = {
    AND: [
      action ? { action } : {},
      entity ? { entity } : {},
      q
        ? {
            OR: [
              { entityId: { contains: q, mode: "insensitive" as const } },
              { actor: { name: { contains: q, mode: "insensitive" as const } } },
              { actor: { email: { contains: q, mode: "insensitive" as const } } },
            ],
          }
        : {},
    ],
  };

  const [logs, actionGroups] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { actor: { select: { name: true, email: true, role: true } } },
    }),
    prisma.auditLog.groupBy({ by: ["action"], _count: true, orderBy: { action: "asc" } }),
  ]);

  res.json({
    logs: logs.map((l) => ({
      id: l.id,
      action: l.action,
      entity: l.entity,
      entityId: l.entityId,
      metadata: l.metadata,
      createdAt: l.createdAt,
      actor: l.actor ? { name: l.actor.name, role: l.actor.role } : null,
    })),
    availableActions: actionGroups.map((g) => ({ action: g.action, count: g._count })),
  });
});
