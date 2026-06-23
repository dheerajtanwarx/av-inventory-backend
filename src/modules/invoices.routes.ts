import { Router } from "express";
import { readFile } from "node:fs/promises";
import { prisma } from "../lib/prisma.js";
import { authenticate } from "../middleware/auth.js";
import { loadInvoiceForPdf, renderInvoicePdfById } from "../lib/invoicePdf.js";
import { summarize } from "../lib/payments.js";
import { notFound } from "../lib/errors.js";

// Staff and owner can both view/print invoices (billing). No cost prices here.
export const invoicesRouter = Router();
invoicesRouter.use(authenticate);

/** GET /api/invoices — list for the admin invoice screen. */
invoicesRouter.get("/", async (req, res) => {
  const search = (req.query.search as string | undefined)?.trim();
  const invoices = await prisma.invoice.findMany({
    orderBy: { createdAt: "desc" },
    take: 200,
    where: search
      ? {
          OR: [
            { invoiceNumber: { contains: search, mode: "insensitive" } },
            { order: { orderNumber: { contains: search, mode: "insensitive" } } },
            { order: { customerName: { contains: search, mode: "insensitive" } } },
          ],
        }
      : undefined,
    include: {
      order: {
        select: { orderNumber: true, customerName: true, branch: { select: { name: true } }, payments: { select: { amount: true } } },
      },
    },
  });
  res.json({
    invoices: invoices.map((i) => {
      const pay = summarize(i.grandTotal, i.order.payments);
      return {
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        createdAt: i.createdAt,
        gstTreatment: i.gstTreatment,
        grandTotal: i.grandTotal.toString(),
        orderNumber: i.order.orderNumber,
        branch: i.order.branch.name,
        customerName: i.order.customerName,
        paymentStatus: pay.paymentStatus,
        balance: pay.balance,
      };
    }),
  });
});

/** GET /api/invoices/:id — invoice as JSON (selling-side figures only). */
invoicesRouter.get("/:id", async (req, res) => {
  const inv = await loadInvoiceForPdf(req.params.id ?? "");
  if (!inv) throw notFound("Invoice not found");
  res.json({
    invoice: {
      invoiceNumber: inv.invoiceNumber,
      createdAt: inv.createdAt,
      gstTreatment: inv.gstTreatment,
      taxableValue: inv.taxableValue.toString(),
      cgstTotal: inv.cgstTotal.toString(),
      sgstTotal: inv.sgstTotal.toString(),
      igstTotal: inv.igstTotal.toString(),
      grandTotal: inv.grandTotal.toString(),
      order: (() => {
        const pay = summarize(inv.grandTotal, inv.order.payments);
        return {
          orderNumber: inv.order.orderNumber,
          branch: inv.order.branch.name,
          customerName: inv.order.customerName,
          paymentStatus: pay.paymentStatus,
          amountPaid: pay.amountPaid,
          balance: pay.balance,
        };
      })(),
    },
  });
});

/** GET /api/invoices/:id/pdf — serve the stored PDF, or render on demand. */
invoicesRouter.get("/:id/pdf", async (req, res) => {
  const inv = await loadInvoiceForPdf(req.params.id ?? "");
  if (!inv) throw notFound("Invoice not found");

  let pdf: Buffer | null = null;
  if (inv.pdfPath) {
    pdf = await readFile(inv.pdfPath).catch(() => null); // regenerate if the file is gone
  }
  if (!pdf) pdf = await renderInvoicePdfById(inv);

  const safeName = inv.invoiceNumber.replace(/[\\/]/g, "_");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${safeName}.pdf"`);
  res.send(pdf);
});
