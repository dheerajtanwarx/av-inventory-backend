import "express-async-errors";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { authRouter } from "./modules/auth.routes.js";
import { settingsRouter } from "./modules/settings.routes.js";
import { usersRouter } from "./modules/users.routes.js";
import { backupRouter } from "./modules/backup.routes.js";
import { productsRouter } from "./modules/products.routes.js";
import { referenceRouter } from "./modules/reference.routes.js";
import { suppliersRouter } from "./modules/suppliers.routes.js";
import { purchasesRouter } from "./modules/purchases.routes.js";
import { manufacturingRouter } from "./modules/manufacturing.routes.js";
import { salesRouter } from "./modules/sales.routes.js";
import { ordersRouter } from "./modules/orders.routes.js";
import { invoicesRouter } from "./modules/invoices.routes.js";
import { storefrontRouter } from "./modules/storefront.routes.js";
import { notificationsRouter } from "./modules/notifications.routes.js";
import { reportsRouter } from "./modules/reports.routes.js";
import { dashboardRouter } from "./modules/dashboard.routes.js";
import { returnsRouter } from "./modules/returns.routes.js";
import { auditRouter } from "./modules/audit.routes.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";

export function createApp() {
  const app = express();

  // Trust the first proxy hop (Next.js rewrite / reverse proxy) so the real
  // client IP from X-Forwarded-For is used for rate limiting, not the proxy's.
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  app.get("/health", (_req, res) => res.json({ status: "ok", ts: Date.now() }));

  // Capability routers are mounted here as each vertical slice is built:
  //   /api/products, /api/purchases, /api/production, /api/orders,
  //   /api/invoices, /api/transfers, /api/reports, /api/returns
  app.use("/api/auth", authRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/backup", backupRouter);
  app.use("/api/products", productsRouter);
  app.use("/api/suppliers", suppliersRouter);
  app.use("/api/purchases", purchasesRouter);
  app.use("/api/manufacturing", manufacturingRouter);
  app.use("/api/sales", salesRouter);
  app.use("/api/orders", ordersRouter);
  app.use("/api/invoices", invoicesRouter);
  app.use("/api/notifications", notificationsRouter);
  app.use("/api/reports", reportsRouter);
  app.use("/api/dashboard", dashboardRouter);
  app.use("/api/returns", returnsRouter);
  app.use("/api/audit", auditRouter);
  app.use("/api/storefront", storefrontRouter); // website integration (x-api-key)
  // referenceRouter is mounted at the broad "/api" prefix and runs `authenticate`,
  // so it MUST come last — otherwise its auth would intercept the specific
  // routers above (e.g. the api-key-authed /api/storefront/*).
  app.use("/api", referenceRouter); // /api/branches, /api/raw-materials

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
