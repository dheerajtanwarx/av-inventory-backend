import dotenv from "dotenv";
dotenv.config();

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key}`);
  return v;
}

export const env = {
  databaseUrl: required("DATABASE_URL"),
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? "development",

  jwtSecret: required("JWT_SECRET"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "12h",
  bcryptRounds: Number(process.env.BCRYPT_ROUNDS ?? 12),

  businessStateCode: process.env.BUSINESS_STATE_CODE ?? "08",
  businessGstin: process.env.BUSINESS_GSTIN ?? "",
  businessName: process.env.BUSINESS_NAME ?? "AV Creation",

  reservationTtlMinutes: Number(process.env.RESERVATION_TTL_MINUTES ?? 15),

  backupDir: process.env.BACKUP_DIR ?? "./backups",
  backupRetentionDays: Number(process.env.BACKUP_RETENTION_DAYS ?? 14),
  backupEnabled: (process.env.BACKUP_ENABLED ?? "true") !== "false",
  backupIntervalHours: Number(process.env.BACKUP_INTERVAL_HOURS ?? 24),
  // When the DB runs in Docker, dump THROUGH the container so pg_dump matches
  // the server version. Set to "" to use the host's pg_dump instead.
  backupPgContainer: process.env.BACKUP_PG_CONTAINER ?? "av_inventory_db",

  invoiceDir: process.env.INVOICE_DIR ?? "./invoices",
  // Owner-uploaded assets (business logo) live here and are referenced by path
  // from the Setting store.
  uploadsDir: process.env.UPLOADS_DIR ?? "./uploads",

  // Shared secret the storefront (website) sends as `x-api-key` for the
  // server-to-server integration endpoints.
  storefrontApiKey: process.env.STOREFRONT_API_KEY ?? "",
} as const;
