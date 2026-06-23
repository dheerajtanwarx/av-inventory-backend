import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { env } from "./env.js";

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/**
 * Known setting keys. The Setting table is a flat key/value store; every value
 * is persisted as a String and coerced to its real type at the read boundary
 * (Decimal for rates, boolean for toggles, int for counters). Centralising the
 * keys here keeps the owner Settings page, the seed and the consumers in sync.
 */
export const SETTING_KEYS = {
  // --- Feature toggles -----------------------------------------------------
  RETURNS_ENABLED: "returns_enabled",
  BELOW_COST_WARNING_ENABLED: "below_cost_warning_enabled",
  ONLINE_ORDER_NOTIFICATION_ENABLED: "online_order_notification_enabled",

  // --- Business details (printed on invoices) ------------------------------
  BUSINESS_NAME: "business_name",
  BUSINESS_ADDRESS: "business_address",
  BUSINESS_PHONE: "business_phone",
  BUSINESS_EMAIL: "business_email",
  BUSINESS_GSTIN: "business_gstin",
  BUSINESS_PAN: "business_pan",
  /** GST state code the business is registered in (intra vs inter-state). */
  BUSINESS_STATE_CODE: "business_state_code",
  /** Disk path of the uploaded logo, shown on invoice PDFs. */
  BUSINESS_LOGO_PATH: "business_logo_path",
  /** Free text printed at the bottom of every invoice. */
  INVOICE_FOOTER_TEXT: "invoice_footer_text",

  // --- Tax / GST -----------------------------------------------------------
  GST_ENABLED_SALES: "gst_enabled_sales",
  GST_ENABLED_PURCHASES: "gst_enabled_purchases",
  /** Business default GST rate (%) applied when a product has no override. */
  DEFAULT_GST_RATE: "default_gst_rate",
  /** Default HSN code suggested for new products. */
  DEFAULT_HSN_CODE: "default_hsn_code",

  // --- Invoice settings ----------------------------------------------------
  /** Static prefix; the financial year + sequence are appended automatically. */
  INVOICE_PREFIX: "invoice_prefix",
  /** First sequence number used for each financial year's first invoice. */
  INVOICE_START_NUMBER: "invoice_start_number",
  INVOICE_SHOW_LOGO: "invoice_show_logo",
  INVOICE_SHOW_HSN: "invoice_show_hsn",
  INVOICE_SHOW_DISCOUNT: "invoice_show_discount",
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

/** Fallback used only if the owner has never set a GST rate. */
export const DEFAULT_GST_RATE_FALLBACK = 5;
/** Default invoice prefix until the owner changes it. */
export const DEFAULT_INVOICE_PREFIX = "INV-";
/** Default first sequence number for a financial year. */
export const DEFAULT_INVOICE_START_NUMBER = 1;

// ---------------------------------------------------------------------------
//  Primitive accessors
// ---------------------------------------------------------------------------

export async function getSetting(key: string): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value ?? null;
}

/** Read several settings at once as a flat map (one query). */
export async function getSettings(keys: string[]): Promise<Record<string, string>> {
  const rows = await prisma.setting.findMany({ where: { key: { in: keys } } });
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function getStringSetting(key: string, fallback = ""): Promise<string> {
  return (await getSetting(key)) ?? fallback;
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

/** Money/rate fields are read back as Decimal — never as a lossy float. */
export async function getDecimalSetting(key: string, fallback: Decimal | number | string): Promise<Decimal> {
  const v = await getSetting(key);
  if (v == null || v === "") return new D(fallback);
  try {
    return new D(v);
  } catch {
    return new D(fallback);
  }
}

export async function setSetting(key: string, value: string) {
  await prisma.setting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

// ---------------------------------------------------------------------------
//  Feature toggles
// ---------------------------------------------------------------------------

/** Returns/exchanges are OFF by default until the owner switches them on. */
export function returnsEnabled() {
  return getBoolSetting(SETTING_KEYS.RETURNS_ENABLED, false);
}

/** Below-cost soft warning is ON by default; the owner can silence it. */
export function belowCostWarningEnabled() {
  return getBoolSetting(SETTING_KEYS.BELOW_COST_WARNING_ENABLED, true);
}

/** Owner notification when an online order arrives (ON by default). */
export function onlineOrderNotificationEnabled() {
  return getBoolSetting(SETTING_KEYS.ONLINE_ORDER_NOTIFICATION_ENABLED, true);
}

// ---------------------------------------------------------------------------
//  Tax / GST
// ---------------------------------------------------------------------------

/** The business-wide default GST rate (%), owner-configurable in settings. */
export async function getDefaultGstRate(): Promise<Decimal> {
  return getDecimalSetting(SETTING_KEYS.DEFAULT_GST_RATE, DEFAULT_GST_RATE_FALLBACK);
}

/** GST is applied to SALES by default; owner can switch to non-GST billing. */
export function gstEnabledForSales() {
  return getBoolSetting(SETTING_KEYS.GST_ENABLED_SALES, true);
}

/** GST tracking for PURCHASES toggle (forward-looking; see purchases module). */
export function gstEnabledForPurchases() {
  return getBoolSetting(SETTING_KEYS.GST_ENABLED_PURCHASES, true);
}

/**
 * Resolve the GST rate for a sale line: a product's own override wins,
 * otherwise fall back to the business default from settings.
 */
export async function resolveGstRate(productOverride?: Decimal | number | string | null): Promise<Decimal> {
  if (productOverride != null && productOverride !== "") return new D(productOverride);
  return getDefaultGstRate();
}

/**
 * Everything the sale path needs to compute GST, read once before the tx.
 * `businessStateCode` drives the CGST+SGST (intra) vs IGST (inter) decision by
 * comparing it to the buyer's state. `gstEnabled=false` => zero-tax Bill of Supply.
 */
export interface GstContext {
  businessStateCode: string;
  sellerGstin: string | null;
  defaultRate: Decimal;
  gstEnabled: boolean;
}

export async function getGstContext(): Promise<GstContext> {
  const map = await getSettings([
    SETTING_KEYS.BUSINESS_STATE_CODE,
    SETTING_KEYS.BUSINESS_GSTIN,
    SETTING_KEYS.DEFAULT_GST_RATE,
    SETTING_KEYS.GST_ENABLED_SALES,
  ]);
  const enabledRaw = map[SETTING_KEYS.GST_ENABLED_SALES];
  return {
    businessStateCode: (map[SETTING_KEYS.BUSINESS_STATE_CODE] || env.businessStateCode).trim(),
    sellerGstin: map[SETTING_KEYS.BUSINESS_GSTIN] || null,
    defaultRate: map[SETTING_KEYS.DEFAULT_GST_RATE]
      ? new D(map[SETTING_KEYS.DEFAULT_GST_RATE]!)
      : new D(DEFAULT_GST_RATE_FALLBACK),
    gstEnabled: enabledRaw == null ? true : enabledRaw === "true" || enabledRaw === "1",
  };
}

// ---------------------------------------------------------------------------
//  Invoice configuration
// ---------------------------------------------------------------------------

export interface InvoiceConfig {
  prefix: string;
  startNumber: number;
  showLogo: boolean;
  showHsn: boolean;
  showDiscount: boolean;
}

export async function getInvoiceConfig(): Promise<InvoiceConfig> {
  const map = await getSettings([
    SETTING_KEYS.INVOICE_PREFIX,
    SETTING_KEYS.INVOICE_START_NUMBER,
    SETTING_KEYS.INVOICE_SHOW_LOGO,
    SETTING_KEYS.INVOICE_SHOW_HSN,
    SETTING_KEYS.INVOICE_SHOW_DISCOUNT,
  ]);
  const bool = (v: string | undefined, dflt: boolean) => (v == null ? dflt : v === "true" || v === "1");
  const start = Number(map[SETTING_KEYS.INVOICE_START_NUMBER]);
  return {
    prefix: map[SETTING_KEYS.INVOICE_PREFIX] ?? DEFAULT_INVOICE_PREFIX,
    startNumber: Number.isFinite(start) && start > 0 ? Math.floor(start) : DEFAULT_INVOICE_START_NUMBER,
    showLogo: bool(map[SETTING_KEYS.INVOICE_SHOW_LOGO], true),
    showHsn: bool(map[SETTING_KEYS.INVOICE_SHOW_HSN], true),
    showDiscount: bool(map[SETTING_KEYS.INVOICE_SHOW_DISCOUNT], false),
  };
}

// ---------------------------------------------------------------------------
//  Business profile (printed on invoices)
// ---------------------------------------------------------------------------

export interface BusinessProfile {
  name: string;
  address: string;
  phone: string;
  email: string;
  gstin: string;
  pan: string;
  stateCode: string;
  logoPath: string | null;
  footerText: string;
}

export async function getBusinessProfile(): Promise<BusinessProfile> {
  const map = await getSettings([
    SETTING_KEYS.BUSINESS_NAME,
    SETTING_KEYS.BUSINESS_ADDRESS,
    SETTING_KEYS.BUSINESS_PHONE,
    SETTING_KEYS.BUSINESS_EMAIL,
    SETTING_KEYS.BUSINESS_GSTIN,
    SETTING_KEYS.BUSINESS_PAN,
    SETTING_KEYS.BUSINESS_STATE_CODE,
    SETTING_KEYS.BUSINESS_LOGO_PATH,
    SETTING_KEYS.INVOICE_FOOTER_TEXT,
  ]);
  return {
    name: map[SETTING_KEYS.BUSINESS_NAME] || env.businessName,
    address: map[SETTING_KEYS.BUSINESS_ADDRESS] || "",
    phone: map[SETTING_KEYS.BUSINESS_PHONE] || "",
    email: map[SETTING_KEYS.BUSINESS_EMAIL] || "",
    gstin: map[SETTING_KEYS.BUSINESS_GSTIN] || env.businessGstin || "",
    pan: map[SETTING_KEYS.BUSINESS_PAN] || "",
    stateCode: map[SETTING_KEYS.BUSINESS_STATE_CODE] || env.businessStateCode,
    logoPath: map[SETTING_KEYS.BUSINESS_LOGO_PATH] || null,
    footerText: map[SETTING_KEYS.INVOICE_FOOTER_TEXT] || "",
  };
}
