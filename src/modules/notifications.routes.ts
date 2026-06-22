import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";

// Owner-facing notification feed (online orders, etc.).
export const notificationsRouter = Router();
notificationsRouter.use(authenticate, ownerOnly);

/** GET /api/notifications — recent notifications + unread count. */
notificationsRouter.get("/", async (_req, res) => {
  const [items, unread] = await Promise.all([
    prisma.notification.findMany({ orderBy: { createdAt: "desc" }, take: 30 }),
    prisma.notification.count({ where: { read: false } }),
  ]);
  res.json({ unread, notifications: items });
});

/** POST /api/notifications/:id/read */
notificationsRouter.post("/:id/read", async (req, res) => {
  await prisma.notification.updateMany({ where: { id: req.params.id ?? "" }, data: { read: true } });
  res.json({ ok: true });
});

/** POST /api/notifications/read-all */
notificationsRouter.post("/read-all", async (_req, res) => {
  await prisma.notification.updateMany({ where: { read: false }, data: { read: true } });
  res.json({ ok: true });
});
