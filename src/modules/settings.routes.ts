import { Router } from "express";
import { z } from "zod";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../lib/prisma.js";
import {
  SETTING_KEYS,
  setSetting,
  getSetting,
  DEFAULT_GST_RATE_FALLBACK,
  DEFAULT_INVOICE_PREFIX,
  DEFAULT_INVOICE_START_NUMBER,
} from "../lib/settings.js";
import { INDIA_STATE_CODES, isValidStateCode } from "../lib/indiaStates.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { env } from "../lib/env.js";
import { audit } from "../lib/audit.js";
import { badRequest } from "../lib/errors.js";

export const settingsRouter = Router();

// The ENTIRE settings surface is Owner-only — enforced here on the server, not
// just hidden in the UI. Staff get 403 on every settings route; the POS never
// needs these values directly (tax is computed server-side in the sale path).
settingsRouter.use(authenticate, ownerOnly);

// ---------------------------------------------------------------------------
//  Per-key validation. Unknown keys are rejected so a typo can't pollute config.
//  Each validator parses the incoming value and returns the canonical STRING to
//  persist (the Setting store is string-typed; consumers coerce on read).
// ---------------------------------------------------------------------------

const bool = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((v) => (v === true || v === "true" || v === "1" ? "true" : "false"));

const gstinRegex = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;

const validators: Record<string, z.ZodTypeAny> = {
  // Feature toggles
  [SETTING_KEYS.RETURNS_ENABLED]: bool,
  [SETTING_KEYS.BELOW_COST_WARNING_ENABLED]: bool,
  [SETTING_KEYS.ONLINE_ORDER_NOTIFICATION_ENABLED]: bool,

  // Business details
  [SETTING_KEYS.BUSINESS_NAME]: z.string().trim().min(1).max(120),
  [SETTING_KEYS.BUSINESS_ADDRESS]: z.string().trim().max(400),
  [SETTING_KEYS.BUSINESS_PHONE]: z.string().trim().max(40),
  [SETTING_KEYS.BUSINESS_EMAIL]: z.union([z.literal(""), z.string().trim().email().max(120)]),
  [SETTING_KEYS.BUSINESS_GSTIN]: z.union([
    z.literal(""),
    z.string().trim().toUpperCase().pipe(z.string().regex(gstinRegex, "Invalid GSTIN format")),
  ]),
  [SETTING_KEYS.BUSINESS_PAN]: z.union([
    z.literal(""),
    z.string().trim().toUpperCase().pipe(z.string().regex(panRegex, "Invalid PAN format")),
  ]),
  [SETTING_KEYS.BUSINESS_STATE_CODE]: z
    .string()
    .trim()
    .refine(isValidStateCode, "Not a valid Indian GST state code"),
  [SETTING_KEYS.INVOICE_FOOTER_TEXT]: z.string().trim().max(600),

  // Tax / GST
  [SETTING_KEYS.GST_ENABLED_SALES]: bool,
  [SETTING_KEYS.GST_ENABLED_PURCHASES]: bool,
  [SETTING_KEYS.DEFAULT_GST_RATE]: z.coerce.number().min(0).max(100).transform((n) => String(n)),
  [SETTING_KEYS.DEFAULT_HSN_CODE]: z.string().trim().max(12),

  // Invoice settings
  [SETTING_KEYS.INVOICE_PREFIX]: z.string().trim().max(40),
  [SETTING_KEYS.INVOICE_START_NUMBER]: z.coerce.number().int().min(1).max(9_999_999).transform((n) => String(n)),
  [SETTING_KEYS.INVOICE_SHOW_LOGO]: bool,
  [SETTING_KEYS.INVOICE_SHOW_HSN]: bool,
  [SETTING_KEYS.INVOICE_SHOW_DISCOUNT]: bool,
};

// Effective defaults so the GET response always carries a usable value even
// before the owner has saved anything.
const DEFAULTS: Record<string, string> = {
  [SETTING_KEYS.RETURNS_ENABLED]: "false",
  [SETTING_KEYS.BELOW_COST_WARNING_ENABLED]: "true",
  [SETTING_KEYS.ONLINE_ORDER_NOTIFICATION_ENABLED]: "true",
  [SETTING_KEYS.BUSINESS_NAME]: env.businessName,
  [SETTING_KEYS.BUSINESS_ADDRESS]: "",
  [SETTING_KEYS.BUSINESS_PHONE]: "",
  [SETTING_KEYS.BUSINESS_EMAIL]: "",
  [SETTING_KEYS.BUSINESS_GSTIN]: env.businessGstin,
  [SETTING_KEYS.BUSINESS_PAN]: "",
  [SETTING_KEYS.BUSINESS_STATE_CODE]: env.businessStateCode,
  [SETTING_KEYS.INVOICE_FOOTER_TEXT]: "",
  [SETTING_KEYS.GST_ENABLED_SALES]: "true",
  [SETTING_KEYS.GST_ENABLED_PURCHASES]: "true",
  [SETTING_KEYS.DEFAULT_GST_RATE]: String(DEFAULT_GST_RATE_FALLBACK),
  [SETTING_KEYS.DEFAULT_HSN_CODE]: "",
  [SETTING_KEYS.INVOICE_PREFIX]: DEFAULT_INVOICE_PREFIX,
  [SETTING_KEYS.INVOICE_START_NUMBER]: String(DEFAULT_INVOICE_START_NUMBER),
  [SETTING_KEYS.INVOICE_SHOW_LOGO]: "true",
  [SETTING_KEYS.INVOICE_SHOW_HSN]: "true",
  [SETTING_KEYS.INVOICE_SHOW_DISCOUNT]: "false",
};

/** Validate one key/value, returning the canonical string to store. */
function normalize(key: string, value: unknown): string {
  const validator = validators[key];
  if (!validator) throw badRequest(`Unknown setting key: ${key}`);
  const parsed = validator.safeParse(value);
  if (!parsed.success) {
    throw badRequest(`Invalid value for ${key}: ${parsed.error.issues[0]?.message ?? "validation failed"}`);
  }
  return String(parsed.data);
}

// ---------------------------------------------------------------------------
//  Reads
// ---------------------------------------------------------------------------

/** GET /api/settings — every setting, merged over defaults, plus dropdown meta. */
settingsRouter.get("/", async (_req, res) => {
  const rows = await prisma.setting.findMany();
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const settings: Record<string, string> = { ...DEFAULTS };
  for (const [k, v] of Object.entries(stored)) settings[k] = v;
  res.json({
    settings,
    meta: {
      stateCodes: INDIA_STATE_CODES,
      gstRateOptions: [0, 5, 12, 18, 28],
      hasLogo: Boolean(settings[SETTING_KEYS.BUSINESS_LOGO_PATH]),
    },
  });
});

/** GET /api/settings/logo — serve the stored business logo image. */
settingsRouter.get("/logo", async (_req, res) => {
  const p = await getSetting(SETTING_KEYS.BUSINESS_LOGO_PATH);
  if (!p) throw badRequest("No logo uploaded");
  const buf = await readFile(p).catch(() => null);
  if (!buf) throw badRequest("Logo file missing");
  const ext = path.extname(p).toLowerCase();
  const type = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "no-store");
  res.send(buf);
});

// ---------------------------------------------------------------------------
//  Writes
//  NOTE: the specific /logo routes are registered BEFORE the catch-all /:key
//  so that "logo" is never mistaken for a setting key.
// ---------------------------------------------------------------------------

const bulkSchema = z.object({ settings: z.record(z.string(), z.unknown()) });

/** PUT /api/settings — bulk update. All values validated before any is written. */
settingsRouter.put("/", async (req, res) => {
  const { settings } = bulkSchema.parse(req.body);
  const entries = Object.entries(settings);
  if (entries.length === 0) throw badRequest("No settings provided");

  // Validate the whole batch first so a single bad value rejects the lot.
  const normalized = entries.map(([key, value]) => [key, normalize(key, value)] as const);

  await prisma.$transaction(
    normalized.map(([key, value]) =>
      prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } }),
    ),
  );
  await audit({
    actorId: req.user!.sub,
    action: "SETTING_UPDATE",
    entity: "Setting",
    entityId: "bulk",
    metadata: { keys: normalized.map(([k]) => k) },
  });
  res.json({ settings: Object.fromEntries(normalized) });
});

// ---------------------------------------------------------------------------
//  Logo upload (base64 → file on disk; path stored in settings)
// ---------------------------------------------------------------------------

const logoSchema = z.object({
  // data URL: "data:image/png;base64,...." — PNG/JPEG/WEBP only.
  dataUrl: z.string().regex(/^data:image\/(png|jpe?g|webp);base64,/, "Expected a PNG/JPEG/WEBP data URL"),
});

const MAX_LOGO_BYTES = 1_000_000; // 1 MB

/** PUT /api/settings/logo — upload/replace the business logo. */
settingsRouter.put("/logo", async (req, res) => {
  const { dataUrl } = logoSchema.parse(req.body);
  const [meta, b64] = dataUrl.split(",", 2);
  const mime = meta!.slice(5, meta!.indexOf(";"));
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const buffer = Buffer.from(b64!, "base64");
  if (buffer.byteLength > MAX_LOGO_BYTES) throw badRequest("Logo must be 1 MB or smaller");

  await mkdir(env.uploadsDir, { recursive: true });
  const filePath = path.join(env.uploadsDir, `business-logo.${ext}`);
  await writeFile(filePath, buffer);

  await setSetting(SETTING_KEYS.BUSINESS_LOGO_PATH, filePath);
  await audit({
    actorId: req.user!.sub,
    action: "SETTING_UPDATE",
    entity: "Setting",
    entityId: SETTING_KEYS.BUSINESS_LOGO_PATH,
    metadata: { bytes: buffer.byteLength, mime },
  });
  res.json({ ok: true, path: filePath });
});

/** DELETE /api/settings/logo — clear the logo (the file is left on disk). */
settingsRouter.delete("/logo", async (req, res) => {
  await setSetting(SETTING_KEYS.BUSINESS_LOGO_PATH, "");
  await audit({
    actorId: req.user!.sub,
    action: "SETTING_UPDATE",
    entity: "Setting",
    entityId: SETTING_KEYS.BUSINESS_LOGO_PATH,
    metadata: { cleared: true },
  });
  res.json({ ok: true });
});

const singleSchema = z.object({ value: z.unknown() });

/** PUT /api/settings/:key — update one setting (catch-all; registered last). */
settingsRouter.put("/:key", async (req, res) => {
  const key = req.params.key ?? "";
  const { value } = singleSchema.parse(req.body);
  const stored = normalize(key, value);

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
