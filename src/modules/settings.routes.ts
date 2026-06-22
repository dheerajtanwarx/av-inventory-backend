import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { SETTING_KEYS, setSetting, getDefaultGstRate } from "../lib/settings.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { audit } from "../lib/audit.js";
import { badRequest } from "../lib/errors.js";

export const settingsRouter = Router();

// Staff may read settings (e.g. POS needs the GST rate); only owner may write.
settingsRouter.use(authenticate);

/** List all settings as a flat key/value object. */
settingsRouter.get("/", async (_req, res) => {
  const rows = await prisma.setting.findMany();
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  res.json({ settings: map });
});

/** Convenience read for the current effective default GST rate. */
settingsRouter.get("/gst-rate", async (_req, res) => {
  const rate = await getDefaultGstRate();
  res.json({ defaultGstRate: rate.toString() });
});

/** Per-key validators. Unknown keys are rejected to avoid typos polluting config. */
const validators: Record<string, z.ZodTypeAny> = {
  [SETTING_KEYS.DEFAULT_GST_RATE]: z.coerce.number().min(0).max(100),
  [SETTING_KEYS.RETURNS_ENABLED]: z.enum(["true", "false"]),
  [SETTING_KEYS.BUSINESS_STATE_CODE]: z.string().regex(/^\d{2}$/, "2-digit GST state code"),
  [SETTING_KEYS.BUSINESS_GSTIN]: z.string().max(15),
};

const updateSchema = z.object({ value: z.union([z.string(), z.number()]) });

/** Update a single setting (owner only). PUT /api/settings/default_gst_rate { value: 12 } */
settingsRouter.put("/:key", ownerOnly, async (req, res) => {
  const key = req.params.key ?? "";
  const validator = validators[key];
  if (!validator) throw badRequest(`Unknown setting key: ${key}`);

  const { value } = updateSchema.parse(req.body);
  const parsed = validator.parse(value);
  const stored = String(parsed);

  await setSetting(key, stored);
  await audit({
    actorId: req.user!.sub,
    action: "SETTING_UPDATE",
    entity: "Setting",
    entityId: key,
    metadata: { value: stored },
  });

  res.json({ key, value: stored });
});
