/**
 * Seed: owner + staff users, branch labels (shops + online), settings, and a
 * small sample catalog with global opening stock. Safe to re-run.
 */
import { PrismaClient, Prisma, Role, BranchType, StockItemType, LedgerReason } from "@prisma/client";
import { hashPassword } from "../src/lib/auth.js";
import { postLedgerEntry } from "../src/lib/ledger.js";
import {
  SETTING_KEYS,
  DEFAULT_GST_RATE_FALLBACK,
  DEFAULT_INVOICE_PREFIX,
  DEFAULT_INVOICE_START_NUMBER,
} from "../src/lib/settings.js";
import { env } from "../src/lib/env.js";

const prisma = new PrismaClient();

async function main() {
  const ownerPass = await hashPassword("owner123");
  const staffPass = await hashPassword("staff123");

  await prisma.user.upsert({
    where: { email: "owner@avcreation.local" },
    update: {},
    create: { name: "Owner", email: "owner@avcreation.local", passwordHash: ownerPass, role: Role.OWNER },
  });
  await prisma.user.upsert({
    where: { email: "staff@avcreation.local" },
    update: {},
    create: { name: "Shop Staff", email: "staff@avcreation.local", passwordHash: staffPass, role: Role.STAFF },
  });

  // Branches are labels only — they hold NO stock.
  const branches: Array<{ name: string; code: string; type: BranchType }> = [
    { name: "Shop-1", code: "SH1", type: BranchType.PHYSICAL },
    { name: "Shop-2", code: "SH2", type: BranchType.PHYSICAL },
    { name: "Shop-3", code: "SH3", type: BranchType.PHYSICAL },
    { name: "Online", code: "ONLINE", type: BranchType.ONLINE },
  ];
  for (const b of branches) {
    await prisma.branch.upsert({ where: { code: b.code }, update: {}, create: b });
  }

  // Owner-editable defaults. These can be changed at runtime via /api/settings
  // (the Owner-only Settings page). upsert with update:{} keeps existing values
  // on re-seed — only missing keys are created.
  const defaults: Array<{ key: string; value: string }> = [
    // Feature toggles
    { key: SETTING_KEYS.RETURNS_ENABLED, value: "false" },
    { key: SETTING_KEYS.BELOW_COST_WARNING_ENABLED, value: "true" },
    { key: SETTING_KEYS.ONLINE_ORDER_NOTIFICATION_ENABLED, value: "true" },
    // Business details
    { key: SETTING_KEYS.BUSINESS_NAME, value: env.businessName },
    { key: SETTING_KEYS.BUSINESS_ADDRESS, value: "" },
    { key: SETTING_KEYS.BUSINESS_PHONE, value: "" },
    { key: SETTING_KEYS.BUSINESS_EMAIL, value: "" },
    { key: SETTING_KEYS.BUSINESS_GSTIN, value: env.businessGstin },
    { key: SETTING_KEYS.BUSINESS_PAN, value: "" },
    { key: SETTING_KEYS.BUSINESS_STATE_CODE, value: env.businessStateCode },
    { key: SETTING_KEYS.INVOICE_FOOTER_TEXT, value: "Thank you for your business." },
    // Tax / GST
    { key: SETTING_KEYS.GST_ENABLED_SALES, value: "true" },
    { key: SETTING_KEYS.GST_ENABLED_PURCHASES, value: "true" },
    { key: SETTING_KEYS.DEFAULT_GST_RATE, value: String(DEFAULT_GST_RATE_FALLBACK) },
    { key: SETTING_KEYS.DEFAULT_HSN_CODE, value: "6204" },
    // Invoice settings
    { key: SETTING_KEYS.INVOICE_PREFIX, value: DEFAULT_INVOICE_PREFIX },
    { key: SETTING_KEYS.INVOICE_START_NUMBER, value: String(DEFAULT_INVOICE_START_NUMBER) },
    { key: SETTING_KEYS.INVOICE_SHOW_LOGO, value: "true" },
    { key: SETTING_KEYS.INVOICE_SHOW_HSN, value: "true" },
    { key: SETTING_KEYS.INVOICE_SHOW_DISCOUNT, value: "false" },
  ];
  for (const s of defaults) {
    await prisma.setting.upsert({ where: { key: s.key }, update: {}, create: s });
  }

  await seedSampleCatalog();
  await seedProcurement();
  await seedManufacturing();

  console.log("Seed complete. Logins: owner@avcreation.local / owner123, staff@avcreation.local / staff123");
}

/** Recipe + global opening raw stock so production can be demoed immediately. */
async function seedManufacturing() {
  if ((await prisma.bomLine.count()) > 0) {
    console.log("BOM already present, skipping manufacturing seed.");
    return;
  }
  const variant = await prisma.productVariant.findFirst({ where: { sku: "LEH-BRID-MAR-FS" } });
  const velvet = await prisma.rawMaterial.findFirst({ where: { name: "Velvet Fabric" } });
  const zari = await prisma.rawMaterial.findFirst({ where: { name: "Zari Thread (gold)" } });
  if (!variant || !velvet || !zari) {
    console.log("Manufacturing seed prerequisites missing, skipping.");
    return;
  }

  // Recipe: 1 bridal lehenga = 3 m velvet + 0.25 kg zari.
  await prisma.bomLine.createMany({
    data: [
      { variantId: variant.id, rawMaterialId: velvet.id, quantity: new Prisma.Decimal(3) },
      { variantId: variant.id, rawMaterialId: zari.id, quantity: new Prisma.Decimal(0.25) },
    ],
  });

  // Global opening raw stock, posted through the ledger.
  const opening: Array<{ id: string; qty: number; cost: number }> = [
    { id: velvet.id, qty: 120, cost: 450 },
    { id: zari.id, qty: 8, cost: 3200 },
  ];
  for (const o of opening) {
    await prisma.$transaction(async (tx) => {
      await postLedgerEntry(tx, {
        itemType: StockItemType.RAW_MATERIAL, itemId: o.id,
        quantity: o.qty, reason: LedgerReason.PURCHASE, unitCost: o.cost,
        refType: "Seed", note: "Opening raw stock",
      });
    });
  }
  console.log("Manufacturing seeded: 1 recipe + raw stock.");
}

/** Sample suppliers + raw materials so the Purchases form has options. */
async function seedProcurement() {
  if ((await prisma.supplier.count()) === 0) {
    await prisma.supplier.createMany({
      data: [
        { name: "Surat Silk Mills", phone: "+91 98250 11111", gstin: "24ABCDE1234F1Z5", stateCode: "24", address: "Ring Road, Surat" },
        { name: "Jaipur Zari House", phone: "+91 99280 22222", gstin: "08FGHIJ5678K2Z1", stateCode: "08", address: "Johari Bazaar, Jaipur" },
        { name: "Readymade Bazaar (Delhi)", phone: "+91 99100 33333", stateCode: "07", address: "Chandni Chowk, Delhi" },
      ],
    });
  }
  if ((await prisma.rawMaterial.count()) === 0) {
    await prisma.rawMaterial.createMany({
      data: [
        { name: "Georgette Fabric", unit: "meter", hsnCode: "5407", reorderLevel: new Prisma.Decimal(50) },
        { name: "Velvet Fabric", unit: "meter", hsnCode: "5801", reorderLevel: new Prisma.Decimal(30) },
        { name: "Zari Thread (gold)", unit: "kg", hsnCode: "5605", reorderLevel: new Prisma.Decimal(5) },
        { name: "Sewing Thread", unit: "kg", hsnCode: "5401", reorderLevel: new Prisma.Decimal(3) },
      ],
    });
  }
}

/**
 * Sample catalog with GLOBAL opening stock posted through the ledger, so the
 * admin product/stock screen has live data. Idempotent: skips if any product exists.
 */
async function seedSampleCatalog() {
  if ((await prisma.product.count()) > 0) {
    console.log("Sample catalog already present, skipping.");
    return;
  }

  type V = { sku: string; name: string; cost: number; wholesale: number; retail: number; reorder: number; openingQty: number };
  const catalog: Array<{ name: string; category: string; hsn: string; gstRate?: number; variants: V[] }> = [
    {
      name: "Bridal Lehenga — Maroon Velvet", category: "Bridal Lehenga", hsn: "6204", gstRate: 12,
      variants: [{ sku: "LEH-BRID-MAR-FS", name: "Free size", cost: 8500, wholesale: 12000, retail: 18999, reorder: 3, openingQty: 16 }],
    },
    {
      name: "Party Lehenga — Teal Georgette", category: "Party Lehenga", hsn: "6204",
      variants: [{ sku: "LEH-PRTY-TEAL-FS", name: "Free size", cost: 3200, wholesale: 4800, retail: 7499, reorder: 5, openingQty: 11 }],
    },
    {
      name: "Cotton Lugdi — Indigo Block Print", category: "Lugdi", hsn: "6211", gstRate: 5,
      variants: [{ sku: "LUG-COT-IND-FS", name: "Free size", cost: 650, wholesale: 950, retail: 1499, reorder: 10, openingQty: 46 }],
    },
    {
      name: "Festive Lugdi — Mustard Bandhani", category: "Lugdi", hsn: "6211", gstRate: 5,
      variants: [{ sku: "LUG-FEST-MUS-FS", name: "Free size", cost: 900, wholesale: 1350, retail: 2199, reorder: 8, openingQty: 6 }],
    },
  ];

  for (const p of catalog) {
    const product = await prisma.product.create({
      data: {
        name: p.name, category: p.category, hsnCode: p.hsn,
        gstRate: p.gstRate != null ? new Prisma.Decimal(p.gstRate) : null,
        variants: {
          create: p.variants.map((v) => ({
            sku: v.sku, name: v.name,
            costPrice: new Prisma.Decimal(v.cost),
            wholesalePrice: new Prisma.Decimal(v.wholesale),
            retailPrice: new Prisma.Decimal(v.retail),
            reorderLevel: new Prisma.Decimal(v.reorder),
          })),
        },
      },
      include: { variants: true },
    });

    // Post one GLOBAL opening-stock ledger entry per variant.
    for (let i = 0; i < product.variants.length; i++) {
      const variant = product.variants[i]!;
      const v = p.variants[i]!;
      if (v.openingQty <= 0) continue;
      await prisma.$transaction(async (tx) => {
        await postLedgerEntry(tx, {
          itemType: StockItemType.VARIANT, itemId: variant.id,
          quantity: v.openingQty, reason: LedgerReason.PURCHASE, unitCost: v.cost,
          refType: "Seed", note: "Opening stock",
        });
      });
    }
  }
  console.log(`Sample catalog seeded: ${catalog.length} products.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
