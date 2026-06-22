import { Prisma, GstTreatment } from "@prisma/client";
import { env } from "./env.js";

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/**
 * Intra-state (same state as the business) -> CGST + SGST split.
 * Inter-state -> IGST. Determined by comparing GST state codes.
 */
export function treatmentFor(buyerStateCode?: string | null): GstTreatment {
  const buyer = (buyerStateCode ?? env.businessStateCode).trim();
  return buyer === env.businessStateCode
    ? GstTreatment.INTRA_STATE
    : GstTreatment.INTER_STATE;
}

export interface LineTax {
  cgst: Decimal;
  sgst: Decimal;
  igst: Decimal;
  taxTotal: Decimal;
}

/**
 * Compute tax on a taxable amount (final price * qty, already discounted).
 * taxRate is the full GST rate (e.g. 5 = 5%); for intra-state it is split in half.
 */
export function computeLineTax(
  taxableAmount: Decimal | number | string,
  taxRatePercent: Decimal | number | string,
  treatment: GstTreatment,
): LineTax {
  const taxable = new D(taxableAmount);
  const rate = new D(taxRatePercent).div(100);
  const zero = new D(0);

  if (treatment === GstTreatment.INTRA_STATE) {
    const half = taxable.mul(rate).div(2);
    return { cgst: half, sgst: half, igst: zero, taxTotal: half.mul(2) };
  }
  const igst = taxable.mul(rate);
  return { cgst: zero, sgst: zero, igst, taxTotal: igst };
}
