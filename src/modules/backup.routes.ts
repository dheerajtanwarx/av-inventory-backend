import { Router } from "express";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { runBackup, lastBackupInfo } from "../lib/backup.js";
import { audit } from "../lib/audit.js";
import { AppError } from "../lib/errors.js";

/** Backup status + on-demand trigger. Owner-only (DB dumps are sensitive). */
export const backupRouter = Router();
backupRouter.use(authenticate, ownerOnly);

/** GET /api/backup — last backup time and how many dumps are retained. */
backupRouter.get("/", async (_req, res) => {
  res.json(await lastBackupInfo());
});

/** POST /api/backup/run — "Backup now". Runs pg_dump and returns the new state. */
backupRouter.post("/run", async (req, res) => {
  let file: string;
  try {
    file = await runBackup();
  } catch (err) {
    throw new AppError(500, `Backup failed: ${(err as Error).message}`);
  }
  await audit({ actorId: req.user!.sub, action: "BACKUP_RUN", entity: "Backup", entityId: file });
  res.json({ ok: true, file, ...(await lastBackupInfo()) });
});
