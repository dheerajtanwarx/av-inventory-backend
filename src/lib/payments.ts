import { Prisma, PaymentMethod } from "@prisma/client";
import { prisma } from "./prisma.js";
import { audit } from "./audit.js";
import { badRequest, notFound } from "./errors.js";

const D = Prisma.Decimal;

/** Derived (never stored as a single overwritten field). */
export type PaymentStatus = "UNPAID" | "PARTIAL" | "PAID";

export interface PaymentSummary {
  grandTotal: string;
  amountPaid: string;
  balance: string;
  paymentStatus: PaymentStatus;
}

type Amountish = Prisma.Decimal | string | number;

/**
 * Derive total paid, balance and status purely from the payment records.
 * This is the ONLY source of payment truth — nothing is cached on the order.
 */
export function summarize(grandTotal: Amountish, payments: { amount: Amountish }[]): PaymentSummary {
  const grand = new D(grandTotal);
  const paid = payments.reduce((s, p) => s.add(new D(p.amount)), new D(0));
  const balance = grand.sub(paid);
  const paymentStatus: PaymentStatus = paid.greaterThanOrEqualTo(grand)
    ? "PAID"
    : paid.greaterThan(0)
      ? "PARTIAL"
      : "UNPAID";
  return {
    grandTotal: grand.toString(),
    amountPaid: paid.toString(),
    balance: balance.toString(),
    paymentStatus,
  };
}

/** Load an order's payments and return the derived summary. */
export async function getPaymentSummary(orderId: string): Promise<PaymentSummary> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { grandTotal: true, payments: { select: { amount: true } } },
  });
  if (!order) throw notFound("Order not found");
  return summarize(order.grandTotal, order.payments);
}

export interface AddPaymentInput {
  amount: number | string;
  method: PaymentMethod;
  reference?: string;
  receivedById?: string;
}

/**
 * Record an advance or later balance payment as a new child row. Total paid and
 * status are re-derived afterwards — no field is overwritten. Rejects an amount
 * that would exceed the outstanding balance.
 */
export async function addPayment(orderId: string, input: AddPaymentInput): Promise<PaymentSummary> {
  const amount = new D(input.amount);
  if (amount.lessThanOrEqualTo(0)) throw badRequest("Payment amount must be positive");

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { grandTotal: true, payments: { select: { amount: true } } },
  });
  if (!order) throw notFound("Order not found");

  const before = summarize(order.grandTotal, order.payments);
  if (amount.greaterThan(new D(before.balance))) {
    throw badRequest(`Payment of ${amount} exceeds the outstanding balance of ${before.balance}`);
  }

  await prisma.payment.create({
    data: { orderId, amount, method: input.method, reference: input.reference, receivedById: input.receivedById },
  });
  await audit({
    actorId: input.receivedById,
    action: "PAYMENT_ADD",
    entity: "Order",
    entityId: orderId,
    metadata: { amount: amount.toString(), method: input.method },
  });

  return getPaymentSummary(orderId);
}
