import PDFDocument from "pdfkit";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "./prisma.js";
import { summarize } from "./payments.js";
import { env } from "./env.js";
import { getBusinessProfile, getInvoiceConfig, type BusinessProfile, type InvoiceConfig } from "./settings.js";

const rs = (v: { toString(): string }) => `Rs. ${Number(v.toString()).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function loadInvoiceForPdf(id: string) {
  return prisma.invoice.findUnique({
    where: { id },
    include: {
      order: {
        include: {
          branch: { select: { name: true, code: true } },
          payments: true,
          lines: { include: { variant: { include: { product: { select: { name: true } } } } } },
        },
      },
    },
  });
}

type InvoiceForPdf = NonNullable<Awaited<ReturnType<typeof loadInvoiceForPdf>>>;

/** Read the logo file if a path is set and the file is readable; else null. */
async function loadLogo(logoPath: string | null): Promise<Buffer | null> {
  if (!logoPath) return null;
  return readFile(logoPath).catch(() => null);
}

/**
 * Render an invoice to a PDF Buffer. Pure rendering — no DB writes. The business
 * header, logo, footer and column visibility all come from owner settings, so a
 * change on the Settings page reflects on the very next rendered invoice.
 */
export function renderInvoicePdf(
  inv: InvoiceForPdf,
  business: BusinessProfile,
  cfg: InvoiceConfig,
  logo: Buffer | null,
): Buffer | Promise<Buffer> {
  const o = inv.order;
  const MARGIN = 40;
  const LEFT = MARGIN;
  const RIGHT = 555; // A4 width 595 − 40 margin
  const CONTENT_W = RIGHT - LEFT;
  const doc = new PDFDocument({ size: "A4", margin: MARGIN });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));

  // --- Header: logo + identity on the left, invoice meta on the right ------
  // doc.image() does NOT advance doc.y, so each block tracks its own bottom and
  // the body starts below the lowest of them — no overlap.
  const headTop = 44;
  let logoBottom = headTop;
  let identityX = LEFT;
  if (cfg.showLogo && logo) {
    try {
      const size = 54;
      doc.image(logo, LEFT, headTop, { fit: [size, size] });
      identityX = LEFT + size + 12;
      logoBottom = headTop + size;
    } catch {
      /* unreadable/invalid image — fall back to text-only header */
    }
  }

  const identityW = 300;
  doc.font("Helvetica-Bold").fontSize(15).fillColor("#111").text(business.name, identityX, headTop, { width: identityW });
  doc.font("Helvetica").fontSize(8.5).fillColor("#555");
  if (business.address) doc.text(business.address, identityX, doc.y + 1, { width: identityW });
  const contact = [business.phone, business.email].filter(Boolean).join("  ·  ");
  if (contact) doc.text(contact, identityX, doc.y + 1, { width: identityW });
  if (inv.sellerGstin) doc.text(`GSTIN: ${inv.sellerGstin}`, identityX, doc.y + 1, { width: identityW });
  if (business.pan) doc.text(`PAN: ${business.pan}`, identityX, doc.y + 1, { width: identityW });
  const identityBottom = doc.y;

  // Right-aligned meta block (drawn independently of the left block).
  const metaX = 320;
  const metaW = RIGHT - metaX;
  doc.font("Helvetica-Bold").fontSize(15).fillColor("#111")
    .text(inv.gstApplicable ? "TAX INVOICE" : "BILL OF SUPPLY", metaX, headTop, { width: metaW, align: "right" });
  doc.font("Helvetica").fontSize(8.5).fillColor("#444");
  const metaLines = [
    `Invoice: ${inv.invoiceNumber}`,
    `Order: ${o.orderNumber}`,
    `Date: ${inv.createdAt.toLocaleString("en-IN")}`,
    `Branch: ${o.branch.name}`, // which shop the sale went from (label only)
    o.customerName ? `Customer: ${o.customerName}` : null,
    inv.gstApplicable ? `GST: ${inv.gstTreatment === "INTRA_STATE" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}` : null,
  ].filter((s): s is string => Boolean(s));
  let metaY = doc.y + 2;
  for (const line of metaLines) {
    doc.text(line, metaX, metaY, { width: metaW, align: "right" });
    metaY = doc.y;
  }

  // Body starts below the tallest header element, with a separating rule.
  const headerBottom = Math.max(logoBottom, identityBottom, metaY);
  doc.moveTo(LEFT, headerBottom + 10).lineTo(RIGHT, headerBottom + 10).strokeColor("#ddd").lineWidth(0.8).stroke();

  // --- Line-item table -----------------------------------------------------
  // Columns are built from the enabled toggles; fixed widths for the numeric
  // columns guarantee amounts never wrap, and Item takes the remaining width.
  type Line = InvoiceForPdf["order"]["lines"][number];
  interface Col { label: string; w: number; align: "left" | "right"; value: (l: Line) => string }
  const fixed: Col[] = [];
  if (cfg.showHsn) fixed.push({ label: "HSN", w: 48, align: "left", value: (l) => l.hsnCode });
  fixed.push({ label: "Qty", w: 34, align: "right", value: (l) => l.quantity.toString() });
  fixed.push({ label: "Rate", w: 74, align: "right", value: (l) => rs(l.finalPrice) });
  if (cfg.showDiscount) fixed.push({ label: "Disc", w: 64, align: "right", value: (l) => rs(l.discountAmount) });
  if (inv.gstApplicable) fixed.push({ label: "GST", w: 42, align: "right", value: (l) => `${l.taxRate}%` });
  fixed.push({ label: "Amount", w: 86, align: "right", value: (l) => rs(l.lineTotal) });
  const fixedW = fixed.reduce((s, c) => s + c.w, 0);
  const itemCol: Col = { label: "Item", w: CONTENT_W - fixedW, align: "left", value: (l) => `${l.variant.product.name} (${l.variant.sku})` };
  const allCols = [itemCol, ...fixed];

  const drawRow = (y: number, get: (c: Col) => string, opts: { bold?: boolean }) => {
    doc.font(opts.bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5);
    let x = LEFT;
    for (const c of allCols) {
      doc.text(get(c), x, y, { width: c.w, align: c.align });
      x += c.w;
    }
  };

  let y = headerBottom + 22;
  doc.fillColor("#333");
  drawRow(y, (c) => c.label, { bold: true });
  y += 16;
  doc.moveTo(LEFT, y - 3).lineTo(RIGHT, y - 3).strokeColor("#ddd").lineWidth(0.7).stroke();

  doc.fillColor("#222");
  for (const l of o.lines) {
    doc.font("Helvetica").fontSize(8.5);
    const itemText = itemCol.value(l);
    const rowH = Math.max(doc.heightOfString(itemText, { width: itemCol.w }), 11);
    drawRow(y, (c) => c.value(l), {});
    y += rowH + 7;
  }
  doc.moveTo(LEFT, y - 2).lineTo(RIGHT, y - 2).strokeColor("#ddd").lineWidth(0.7).stroke();
  y += 10;

  // --- Totals (right-aligned block) ---------------------------------------
  const totLabelX = 350;
  const totLabelW = 120;
  const totValX = 471;
  const totValW = RIGHT - totValX;
  const totalLine = (label: string, val: string, bold = false) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 10.5 : 9).fillColor(bold ? "#000" : "#444");
    doc.text(label, totLabelX, y, { width: totLabelW, align: "left" });
    doc.text(val, totValX, y, { width: totValW, align: "right" });
    y += bold ? 20 : 15;
  };
  totalLine("Taxable value", rs(inv.taxableValue));
  if (inv.gstApplicable) {
    if (inv.gstTreatment === "INTRA_STATE") {
      totalLine("CGST", rs(inv.cgstTotal));
      totalLine("SGST", rs(inv.sgstTotal));
    } else {
      totalLine("IGST", rs(inv.igstTotal));
    }
  }
  doc.moveTo(totLabelX, y - 2).lineTo(RIGHT, y - 2).strokeColor("#ddd").lineWidth(0.7).stroke();
  y += 4;
  totalLine("Grand total", rs(inv.grandTotal), true);

  // --- Payment summary -----------------------------------------------------
  y += 8;
  doc.font("Helvetica").fontSize(8.5).fillColor("#444");
  const pay = summarize(inv.grandTotal, o.payments); // derived, not stored
  const method = o.payments[0]?.method;
  doc.text(`Payment: ${pay.paymentStatus}${method ? ` (${method})` : ""} — paid ${rs(pay.amountPaid)} of ${rs(inv.grandTotal)}`, LEFT, y, { width: CONTENT_W });
  if (Number(pay.balance) > 0) {
    doc.fillColor("#a00").text(`Balance due: ${rs(pay.balance)}`, LEFT, doc.y + 2, { width: CONTENT_W });
  }

  // Owner-configurable footer / terms text, pinned near the bottom of the page.
  // Position is measured from the footer height so it always sits inside the
  // bottom margin — writing past the margin would auto-add a blank second page.
  if (business.footerText) {
    doc.font("Helvetica").fontSize(8);
    const fh = doc.heightOfString(business.footerText, { width: CONTENT_W, align: "center" });
    const footerY = Math.max(y + 24, doc.page.height - MARGIN - fh - 2);
    doc.moveTo(LEFT, footerY - 8).lineTo(RIGHT, footerY - 8).strokeColor("#eee").lineWidth(0.7).stroke();
    doc.fillColor("#777").text(business.footerText, LEFT, footerY, { width: CONTENT_W, align: "center" });
  }

  doc.end();
  return new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
}

/** Load the owner-configured business profile, invoice config and logo together. */
async function loadInvoiceRenderContext() {
  const [business, cfg] = await Promise.all([getBusinessProfile(), getInvoiceConfig()]);
  const logo = cfg.showLogo ? await loadLogo(business.logoPath) : null;
  return { business, cfg, logo };
}

/** Convenience: render straight from an invoice id (used by on-demand download). */
export async function renderInvoicePdfById(inv: InvoiceForPdf): Promise<Buffer> {
  const { business, cfg, logo } = await loadInvoiceRenderContext();
  return renderInvoicePdf(inv, business, cfg, logo);
}

/**
 * Render the PDF and persist it to disk, recording pdfPath on the invoice.
 * Called AFTER the sale transaction commits — never inside it.
 */
export async function renderAndStoreInvoicePdf(invoiceId: string): Promise<string | null> {
  const inv = await loadInvoiceForPdf(invoiceId);
  if (!inv) return null;
  const { business, cfg, logo } = await loadInvoiceRenderContext();
  const buffer = await renderInvoicePdf(inv, business, cfg, logo);
  await mkdir(env.invoiceDir, { recursive: true });
  const filePath = path.join(env.invoiceDir, `${inv.invoiceNumber.replace(/[\\/]/g, "_")}.pdf`);
  await writeFile(filePath, buffer);
  await prisma.invoice.update({ where: { id: invoiceId }, data: { pdfPath: filePath } });
  return filePath;
}
