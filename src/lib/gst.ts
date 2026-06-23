import { Prisma, GstTreatment } from "@prisma/client";

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/**
 * Intra-state (buyer in the same state as the business) -> CGST + SGST split.
 * Inter-state -> IGST. Pure comparison of the two GST state codes; the business
 * state comes from settings (see lib/settings.ts getGstContext), never env.
 * An empty/unknown buyer state is treated as the business state (intra-state).
 */
export function treatmentFor(businessStateCode: string, buyerStateCode?: string | null): GstTreatment {
  const business = businessStateCode.trim();
  const buyer = (buyerStateCode ?? "").trim() || business;
  return buyer === business ? GstTreatment.INTRA_STATE : GstTreatment.INTER_STATE;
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
