import { Prisma, SalesChannel, StockItemType, LedgerReason, GstTreatment, PaymentMethod } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { prisma, type Tx } from "./prisma.js";
import { postLedgerEntry } from "./ledger.js";
import { computeLineTax } from "./gst.js";
import { summarize, type PaymentStatus } from "./payments.js";
import { getGstContext, getInvoiceConfig, belowCostWarningEnabled, type InvoiceConfig } from "./settings.js";
import { renderAndStoreInvoicePdf } from "./invoicePdf.js";
import { checkLowStock } from "./lowstock.js";
import { audit } from "./audit.js";
import { badRequest, notFound } from "./errors.js";

const D = Prisma.Decimal;

/** Indian financial year (Apr–Mar) label, e.g. "2026-27". */
function financialYear(d = new Date()): string {
  const y = d.getFullYear();
  const startYear = d.getMonth() >= 3 ? y : y - 1; // April = month index 3
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

/**
 * Gapless, sequential invoice number for the financial year. MUST run inside
 * the sale transaction: the UPDATE takes a row lock (concurrent sales serialize)
 * and a rolled-back sale reverts the increment, so numbers never skip or clash.
 *
 * The number is composed from the owner-configured prefix + the financial year +
 * the zero-padded sequence, e.g. prefix "AVC/" => "AVC/2026-27/000001". The
 * configured start number seeds each financial year's counter on first use
 * (lastNumber = startNumber - 1), so the year's first invoice equals it. The
 * counter resets per year, so numbering stays gapless within each FY and the
 * static prefix keeps working across April rollovers.
 */
async function nextInvoiceNumber(tx: Tx, fy: string, cfg: InvoiceConfig): Promise<string> {
  const seed = Math.max(0, cfg.startNumber - 1);
  await tx.$executeRaw`INSERT INTO "InvoiceCounter" ("financialYear","lastNumber") VALUES (${fy}, ${seed}) ON CONFLICT ("financialYear") DO NOTHING`;
  const rows = await tx.$queryRaw<{ lastNumber: number }[]>`
    UPDATE "InvoiceCounter" SET "lastNumber" = "lastNumber" + 1 WHERE "financialYear" = ${fy} RETURNING "lastNumber"
  `;
  return `${cfg.prefix}${fy}/${String(rows[0]!.lastNumber).padStart(6, "0")}`;
}

export interface SaleLineInput {
  variantId: string;
  quantity: number | string;
  unitPrice: number | string; // agreed price per unit (editable at point of sale)
}

export interface PaymentInput {
  method: PaymentMethod;
  amount?: number | string; // defaults to the grand total (full payment)
  reference?: string; // UPI txn id / card ref
}

export interface CreateSaleInput {
  branchId: string;
  /** Editable pricing is the default for ALL channels. Defaults to POS. */
  channel?: SalesChannel;
  lines: SaleLineInput[];
  customerName?: string;
  customerPhone?: string;
  customerStateCode?: string; // drives CGST/SGST vs IGST
  payment?: PaymentInput;
  createdById?: string;
  idempotencyKey?: string;
  /** True when this sale was first recorded offline on the POS and is now syncing. */
  syncedOffline?: boolean;
}

/** Per-line result safe to send to ANY role — carries no cost price. */
export interface SaleLineResult {
  variantId: string;
  referencePrice: string; // suggested/list price snapshotted at sale time
  finalPrice: string; // actually-agreed price used on the order/invoice
  discountAmount: string; // (reference − final) × qty, never negative
  discountApplied: boolean;
  belowCost: boolean; // soft warning only — NEVER the cost figure itself
}

export interface CreateSaleResult {
  orderId: string;
  orderNumber: string;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  grandTotal: string;
  amountPaid: string;
  balance: string;
  paymentStatus: PaymentStatus; // derived from the initial payment vs grand total
  anyBelowCost: boolean;
  invoiceId: string;
  invoiceNumber: string;
  lines: SaleLineResult[];
}

function stamp(prefix: string): string {
  const d = new Date();
  const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `${prefix}-${date}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

/**
 * Reconstruct a sale result from an already-committed order. Used for
 * idempotent replay: an offline POS (or a network retry) can re-POST the same
 * idempotencyKey and get the original order back — no second stock decrement.
 */
async function loadExistingSale(idempotencyKey: string): Promise<CreateSaleResult | null> {
  const o = await prisma.order.findUnique({
    where: { idempotencyKey },
    include: { lines: true, invoice: { select: { id: true, invoiceNumber: true } }, payments: { select: { amount: true } } },
  });
  if (!o) return null;
  const pay = summarize(o.grandTotal, o.payments);
  return {
    orderId: o.id,
    orderNumber: o.orderNumber,
    subtotal: o.subtotal.toString(),
    discountTotal: o.discountTotal.toString(),
    taxTotal: o.taxTotal.toString(),
    grandTotal: o.grandTotal.toString(),
    amountPaid: pay.amountPaid,
    balance: pay.balance,
    paymentStatus: pay.paymentStatus,
    anyBelowCost: o.lines.some((l) => l.belowCost),
    invoiceId: o.invoice?.id ?? "",
    invoiceNumber: o.invoice?.invoiceNumber ?? "",
    lines: o.lines.map((l) => ({
      variantId: l.variantId,
      referencePrice: l.referencePrice.toString(),
      finalPrice: l.finalPrice.toString(),
      discountAmount: l.discountAmount.toString(),
      discountApplied: new D(l.discountAmount).greaterThan(0),
      belowCost: l.belowCost,
    })),
  };
}

async function loadVariants(variantIds: string[]) {
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: [...new Set(variantIds)] } },
    include: { product: { select: { hsnCode: true, gstRate: true } } },
  });
  return new Map(variants.map((v) => [v.id, v]));
}

/**
 * Pre-sale price check (no stock movement). Lets the POS show the suggested
 * price and a below-cost soft warning BEFORE the sale is committed. Computes
 * `belowCost` server-side and returns ONLY the boolean — the cost price never
 * leaves the server, so a Staff client can never see it.
 */
export async function quoteSale(
  lines: { variantId: string; unitPrice: number | string }[],
): Promise<SaleLineResult[]> {
  if (!lines?.length) throw badRequest("Nothing to quote");
  const vById = await loadVariants(lines.map((l) => l.variantId));
  // The below-cost warning is an owner-toggleable hint. When off, the POS quote
  // reports belowCost=false so no warning shows; the true figure is still
  // recorded on the order line at sale time for owner margin reports.
  const warnBelowCost = await belowCostWarningEnabled();

  return lines.map((l) => {
    const v = vById.get(l.variantId);
    if (!v) throw badRequest(`Unknown variant: ${l.variantId}`);
    const finalPrice = new D(l.unitPrice);
    const referencePrice = new D(v.retailPrice);
    const diff = referencePrice.sub(finalPrice);
    return {
      variantId: v.id,
      referencePrice: referencePrice.toString(),
      finalPrice: finalPrice.toString(),
      discountAmount: (diff.greaterThan(0) ? diff : new D(0)).toString(),
      discountApplied: diff.greaterThan(0),
      belowCost: warnBelowCost && finalPrice.lessThan(v.costPrice), // computed here; cost not returned
    };
  });
}

/**
 * The core sale path. In ONE transaction it validates stock, decrements it
 * through the ledger, and writes the order — atomically. Pricing rules:
 *
 *  • Each line snapshots the reference (list) price AND stores the agreed final
 *    price, so discount = reference − final stays calculable even if the list
 *    price changes later. The order/invoice always uses the final price.
 *  • A final price below cost is a soft warning (belowCost=true), never a block.
 *    Cost is used server-side only; the result exposes just the boolean.
 *  • Audit records who made the sale, and — per line — who approved any
 *    below-reference discount; a separate audit flags any below-cost line.
 *
 * Concurrency: postLedgerEntry takes a `SELECT … FOR UPDATE` lock per variant,
 * so same-variant sales serialize and stock can never go below zero.
 */
export async function createSale(input: CreateSaleInput): Promise<CreateSaleResult> {
  if (!input.lines?.length) throw badRequest("A sale needs at least one line");

  // Idempotent replay: if this key already produced an order, return it as-is.
  if (input.idempotencyKey) {
    const existing = await loadExistingSale(input.idempotencyKey);
    if (existing) return existing;
  }

  const branch = await prisma.branch.findUnique({ where: { id: input.branchId } });
  if (!branch) throw notFound("Branch not found");

  const vById = await loadVariants(input.lines.map((l) => l.variantId));
  for (const l of input.lines) {
    if (!vById.has(l.variantId)) throw badRequest(`Unknown variant: ${l.variantId}`);
    if (new D(l.quantity).lessThanOrEqualTo(0)) throw badRequest("Quantity must be positive");
  }

  // Resolve GST + invoice config once (settings reads are async, do them before
  // the tx). Business state vs buyer state drives CGST+SGST (intra) vs IGST
  // (inter). When GST is disabled for sales, the invoice is a zero-tax Bill of
  // Supply: no rate is applied and gstApplicable is recorded false.
  const gst = await getGstContext();
  const invoiceCfg = await getInvoiceConfig();
  const sellerGstin = gst.gstEnabled ? gst.sellerGstin : null;
  const buyerState = (input.customerStateCode ?? "").trim() || gst.businessStateCode;
  const treatment = buyerState === gst.businessStateCode ? GstTreatment.INTRA_STATE : GstTreatment.INTER_STATE;

  // Lock per-variant rows in a stable order to avoid deadlocks.
  const sortedLines = [...input.lines].sort((a, b) => a.variantId.localeCompare(b.variantId));

  const result = await prisma.$transaction(
    async (tx) => {
      let subtotal = new D(0); // tax-exclusive
      let discountTotal = new D(0);
      let taxTotal = new D(0);
      let cgstTotal = new D(0);
      let sgstTotal = new D(0);
      let igstTotal = new D(0);
      const lineResults: SaleLineResult[] = [];

      const orderLinesData = sortedLines.map((l) => {
        const v = vById.get(l.variantId)!;
        const qty = new D(l.quantity);
        const finalPrice = new D(l.unitPrice);
        const referencePrice = new D(v.retailPrice); // snapshot at sale time
        const lineSubtotal = finalPrice.mul(qty); // taxable value
        const diff = referencePrice.sub(finalPrice);
        const discountAmount = (diff.greaterThan(0) ? diff : new D(0)).mul(qty);
        const discountApplied = discountAmount.greaterThan(0);
        const belowCost = finalPrice.lessThan(v.costPrice);

        // GST: product override rate, else business default; split by treatment.
        // When GST is off for sales, the line is taxed at 0% (Bill of Supply).
        const rate = gst.gstEnabled ? v.product.gstRate ?? gst.defaultRate : new D(0);
        const tax = computeLineTax(lineSubtotal, rate, treatment);

        subtotal = subtotal.add(lineSubtotal);
        discountTotal = discountTotal.add(discountAmount);
        taxTotal = taxTotal.add(tax.taxTotal);
        cgstTotal = cgstTotal.add(tax.cgst);
        sgstTotal = sgstTotal.add(tax.sgst);
        igstTotal = igstTotal.add(tax.igst);

        lineResults.push({
          variantId: v.id,
          referencePrice: referencePrice.toString(),
          finalPrice: finalPrice.toString(),
          discountAmount: discountAmount.toString(),
          discountApplied,
          belowCost,
        });

        return {
          variantId: v.id,
          quantity: qty,
          referencePrice,
          finalPrice,
          costPriceSnapshot: v.costPrice, // stored for owner margin reports; never sent to staff
          discountAmount,
          belowCost,
          // Who entered/approved a below-reference discount (audit requirement).
          discountApprovedById: discountApplied ? input.createdById : undefined,
          hsnCode: v.hsnCodeOverride ?? v.product.hsnCode,
          taxRate: rate,
          cgst: tax.cgst,
          sgst: tax.sgst,
          igst: tax.igst,
          lineTotal: lineSubtotal.add(tax.taxTotal), // taxable + tax
        };
      });

      const grandTotal = subtotal.add(taxTotal);
      const payAmount = input.payment ? new D(input.payment.amount ?? grandTotal) : new D(0);

      const order = await tx.order.create({
        data: {
          orderNumber: stamp("SO"),
          channel: input.channel ?? SalesChannel.POS,
          branchId: input.branchId,
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          customerStateCode: input.customerStateCode,
          status: "CONFIRMED",
          subtotal,
          discountTotal,
          taxTotal,
          grandTotal,
          idempotencyKey: input.idempotencyKey ?? randomUUID(),
          syncedOffline: input.syncedOffline ?? false,
          createdById: input.createdById,
          lines: { create: orderLinesData },
          payments: input.payment
            ? { create: { amount: payAmount, method: input.payment.method, reference: input.payment.reference, receivedById: input.createdById } }
            : undefined,
        },
      });

      for (const l of sortedLines) {
        await postLedgerEntry(tx, {
          itemType: StockItemType.VARIANT,
          itemId: l.variantId,
          quantity: l.quantity,
          reason: LedgerReason.SALE,
          refType: "Order",
          refId: order.id,
          createdById: input.createdById,
        });
      }

      // Audit: who made the sale (+ any discounts they approved).
      await audit(
        {
          actorId: input.createdById,
          action: "SALE_CREATE",
          entity: "Order",
          entityId: order.id,
          metadata: {
            branch: branch.code,
            channel: input.channel ?? "POS",
            lineCount: input.lines.length,
            subtotal: subtotal.toString(),
            discountTotal: discountTotal.toString(),
            discounts: lineResults
              .filter((r) => r.discountApplied)
              .map((r) => ({ variantId: r.variantId, referencePrice: r.referencePrice, finalPrice: r.finalPrice, discountAmount: r.discountAmount })),
          },
        },
        tx,
      );

      // Separate trail for the owner: any line sold below cost.
      const belowCostLines = lineResults.filter((r) => r.belowCost);
      if (belowCostLines.length > 0) {
        await audit(
          {
            actorId: input.createdById,
            action: "SALE_BELOW_COST",
            entity: "Order",
            entityId: order.id,
            metadata: { variantIds: belowCostLines.map((r) => r.variantId), approvedBy: input.createdById ?? null },
          },
          tx,
        );
      }

      // Every confirmed sale produces an invoice record (GST split applied).
      // The number is gapless + sequential per financial year, allocated under
      // a row lock inside this transaction.
      const invoiceNumber = await nextInvoiceNumber(tx, financialYear(), invoiceCfg);
      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          orderId: order.id,
          gstTreatment: treatment,
          gstApplicable: gst.gstEnabled,
          sellerGstin,
          taxableValue: subtotal,
          cgstTotal,
          sgstTotal,
          igstTotal,
          grandTotal,
        },
      });

      // Derive payment status from the (initial) payment vs the grand total.
      const pay = summarize(grandTotal, payAmount.greaterThan(0) ? [{ amount: payAmount }] : []);

      return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        subtotal: subtotal.toString(),
        discountTotal: discountTotal.toString(),
        taxTotal: taxTotal.toString(),
        grandTotal: grandTotal.toString(),
        amountPaid: pay.amountPaid,
        balance: pay.balance,
        paymentStatus: pay.paymentStatus,
        anyBelowCost: belowCostLines.length > 0,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        lines: lineResults,
      };
    },
    { maxWait: 20000, timeout: 20000 },
  );

  // Render the PDF OUTSIDE the stock transaction — the order, ledger and
  // invoice record are already committed. A render failure must not undo the
  // sale; the PDF can be regenerated on download.
  try {
    await renderAndStoreInvoicePdf(result.invoiceId);
  } catch (err) {
    console.error(`Invoice PDF render failed for ${result.invoiceNumber}:`, err);
  }

  // Best-effort low-stock alerts for the sold variants (after commit).
  for (const l of input.lines) {
    await checkLowStock(StockItemType.VARIANT, l.variantId).catch(() => {});
  }

  return result;
}
