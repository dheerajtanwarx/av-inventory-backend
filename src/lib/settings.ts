import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/** Known setting keys. */
export const SETTING_KEYS = {
  RETURNS_ENABLED: "returns_enabled",
  /** Business default GST rate (%) applied when a product has no override. */
  DEFAULT_GST_RATE: "default_gst_rate",
  /** GST state code the business is registered in (intra vs inter-state). */
  BUSINESS_STATE_CODE: "business_state_code",
  /** Business GSTIN printed on invoices. */
  BUSINESS_GSTIN: "business_gstin",
} as const;

/** Fallback used only if the owner has never set a GST rate. */
export const DEFAULT_GST_RATE_FALLBACK = 5;

export async function getSetting(key: string): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value ?? null;
}

export async function getBoolSetting(key: string, fallback = false): Promise<boolean> {
  const v = await getSetting(key);
  if (v == null) return fallback;
  return v === "true" || v === "1";
}

export async function getNumberSetting(key: string, fallback: number): Promise<number> {
  const v = await getSetting(key);
  if (v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export async function setSetting(key: string, value: string) {
  await prisma.setting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

/** Returns/exchanges are OFF by default until the owner switches them on. */
export function returnsEnabled() {
  return getBoolSetting(SETTING_KEYS.RETURNS_ENABLED, false);
}

/** The business-wide default GST rate (%), owner-configurable in settings. */
export async function getDefaultGstRate(): Promise<Decimal> {
  return new D(await getNumberSetting(SETTING_KEYS.DEFAULT_GST_RATE, DEFAULT_GST_RATE_FALLBACK));
}

/**
 * Resolve the GST rate for a sale line: a product's own override wins,
 * otherwise fall back to the business default from settings.
 */
export async function resolveGstRate(productOverride?: Decimal | number | string | null): Promise<Decimal> {
  if (productOverride != null && productOverride !== "") return new D(productOverride);
  return getDefaultGstRate();
}
