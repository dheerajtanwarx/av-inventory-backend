import PDFDocument from "pdfkit";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "./prisma.js";
import { summarize } from "./payments.js";
import { env } from "./env.js";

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

/** Render an invoice to a PDF Buffer. Pure rendering — no DB writes. */
export function renderInvoicePdf(inv: InvoiceForPdf): Promise<Buffer> {
  const o = inv.order;
  const doc = new PDFDocument({ size: "A4", margin: 48 });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));

  // Header
  doc.fontSize(18).fillColor("#111").text(env.businessName);
  doc.fontSize(9).fillColor("#666");
  if (inv.sellerGstin) doc.text(`GSTIN: ${inv.sellerGstin}`);
  doc.moveDown(0.5);
  doc.fontSize(14).fillColor("#111").text("Tax Invoice");
  doc.fontSize(9).fillColor("#444");
  doc.text(`Invoice: ${inv.invoiceNumber}`);
  doc.text(`Order: ${o.orderNumber}`);
  doc.text(`Date: ${inv.createdAt.toLocaleString("en-IN")}`);
  doc.text(`Branch: ${o.branch.name}`); // which shop the sale went from (label only)
  if (o.customerName) doc.text(`Customer: ${o.customerName}`);
  doc.text(`GST: ${inv.gstTreatment === "INTRA_STATE" ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}`);
  doc.moveDown(1);

  // Line items
  const top = doc.y;
  const cols = { item: 48, hsn: 250, qty: 305, rate: 350, tax: 430, amt: 500 };
  doc.fontSize(9).fillColor("#000");
  doc.text("Item", cols.item, top);
  doc.text("HSN", cols.hsn, top);
  doc.text("Qty", cols.qty, top);
  doc.text("Rate", cols.rate, top);
  doc.text("GST", cols.tax, top);
  doc.text("Amount", cols.amt, top);
  doc.moveTo(48, top + 14).lineTo(547, top + 14).strokeColor("#ccc").stroke();

  let y = top + 22;
  for (const l of o.lines) {
    doc.fillColor("#222").fontSize(9);
    doc.text(`${l.variant.product.name} (${l.variant.sku})`, cols.item, y, { width: 195 });
    doc.text(l.hsnCode, cols.hsn, y);
    doc.text(l.quantity.toString(), cols.qty, y);
    doc.text(rs(l.finalPrice), cols.rate, y);
    doc.text(`${l.taxRate}%`, cols.tax, y);
    doc.text(rs(l.lineTotal), cols.amt, y);
    y += 20;
  }
  doc.moveTo(48, y).lineTo(547, y).strokeColor("#ccc").stroke();
  y += 10;

  const totalLine = (label: string, val: string, bold = false) => {
    doc.fontSize(bold ? 11 : 9).fillColor(bold ? "#000" : "#444");
    doc.text(label, 360, y);
    doc.text(val, cols.amt, y);
    y += bold ? 20 : 16;
  };
  totalLine("Taxable value", rs(inv.taxableValue));
  if (inv.gstTreatment === "INTRA_STATE") {
    totalLine("CGST", rs(inv.cgstTotal));
    totalLine("SGST", rs(inv.sgstTotal));
  } else {
    totalLine("IGST", rs(inv.igstTotal));
  }
  totalLine("Grand total", rs(inv.grandTotal), true);

  y += 6;
  doc.fontSize(9).fillColor("#444");
  const pay = summarize(inv.grandTotal, o.payments); // derived, not stored
  const method = o.payments[0]?.method;
  doc.text(`Payment: ${pay.paymentStatus}${method ? ` (${method})` : ""} - paid ${rs(pay.amountPaid)} of ${rs(inv.grandTotal)}`, 48, y);
  if (Number(pay.balance) > 0) doc.fillColor("#a00").text(`Balance due: ${rs(pay.balance)}`, 48, y + 14);

  doc.end();
  return new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
}

/**
 * Render the PDF and persist it to disk, recording pdfPath on the invoice.
 * Called AFTER the sale transaction commits — never inside it.
 */
export async function renderAndStoreInvoicePdf(invoiceId: string): Promise<string | null> {
  const inv = await loadInvoiceForPdf(invoiceId);
  if (!inv) return null;
  const buffer = await renderInvoicePdf(inv);
  await mkdir(env.invoiceDir, { recursive: true });
  const filePath = path.join(env.invoiceDir, `${inv.invoiceNumber}.pdf`);
  await writeFile(filePath, buffer);
  await prisma.invoice.update({ where: { id: invoiceId }, data: { pdfPath: filePath } });
  return filePath;
}
