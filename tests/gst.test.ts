import { describe, it, expect } from "vitest";
import { Prisma, GstTreatment } from "@prisma/client";
import { computeLineTax } from "../src/lib/gst.js";

const D = Prisma.Decimal;

describe("GST line tax", () => {
  it("splits into CGST + SGST for intra-state", () => {
    const t = computeLineTax(1000, 5, GstTreatment.INTRA_STATE);
    expect(t.cgst.toNumber()).toBe(25);
    expect(t.sgst.toNumber()).toBe(25);
    expect(t.igst.toNumber()).toBe(0);
    expect(t.taxTotal.toNumber()).toBe(50);
  });

  it("uses IGST for inter-state", () => {
    const t = computeLineTax(1000, 5, GstTreatment.INTER_STATE);
    expect(t.cgst.toNumber()).toBe(0);
    expect(t.sgst.toNumber()).toBe(0);
    expect(t.igst.toNumber()).toBe(50);
    expect(t.taxTotal.toNumber()).toBe(50);
  });

  it("handles decimal taxable amounts precisely", () => {
    const t = computeLineTax(new D("1234.56"), 12, GstTreatment.INTRA_STATE);
    expect(t.taxTotal.toFixed(4)).toBe("148.1472");
  });
});
