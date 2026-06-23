import { Router, type Request } from "express";
import { Prisma, OrderStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { authenticate, ownerOnly } from "../middleware/auth.js";
import { getVariantStock, getRawMaterialStock } from "../lib/stock.js";
import { summarize } from "../lib/payments.js";

const D = Prisma.Decimal;

// The landing page after login. Two role-scoped endpoints:
//   /owner — everything, including cost-derived figures (margin, profit).
//   /staff — billing-only; the response NEVER contains cost / profit / margin.
// Role enforcement lives on the server (ownerOnly), not just the UI.
export const dashboardRouter = Router();
dashboardRouter.use(authenticate);

/** Local-day [start, end) window, matching the reports module's convention. */
function todayRange(): { date: string; start: Date; end: Date } {
  const date = new Date().toISOString().slice(0, 10);
  const start = new Date(`${date}T00:00:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { date, start, end };
}

/** Local calendar day (YYYY-MM-DD) for a timestamp. */
function localDay(d: Date): string {
  return d.toLocaleDateString("en-CA"); // en-CA renders ISO-like YYYY-MM-DD
}

/**
 * Inclusive [from, to] day range from the query (?from=&to=), each YYYY-MM-DD.
 * Defaults to today when absent. Returns null on a bad/inverted range.
 */
function parseRange(req: Request): { from: string; to: string; start: Date; end: Date } | null {
  const today = localDay(new Date());
  const from = (req.query.from as string | undefined)?.slice(0, 10) || today;
  const to = (req.query.to as string | undefined)?.slice(0, 10) || from;
  const start = new Date(`${from}T00:00:00`);
  const endBase = new Date(`${to}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(endBase.getTime())) return null;
  const end = new Date(endBase.getTime() + 24 * 60 * 60 * 1000); // make `to` inclusive
  if (end <= start) return null;
  return { from, to, start, end };
}

// ===========================================================================
//  OWNER DASHBOARD — full visibility (money, cost, margin, profit).
// ===========================================================================
dashboardRouter.get("/owner", ownerOnly, async (req, res) => {
  const range = parseRange(req);
  if (!range) {
    res.status(400).json({ error: "Invalid date range (use YYYY-MM-DD, with from on or before to)" });
    return;
  }
  const { from, to, start, end } = range;
  const orderWhere = { createdAt: { gte: start, lt: end }, status: { not: OrderStatus.CANCELLED } };

  // The 7-day sales trend is always the last week (independent of the filter).
  const trendStart = new Date(`${localDay(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000))}T00:00:00`);

  const [
    orderTotals,
    todayLines,
    branchSales,
    branches,
    paymentRows,
    variants,
    rawMaterials,
    onlineOrderNotes,
    recentOrders,
    pendingOrders,
    trendOrders,
  ] = await Promise.all([
    // KPI money totals for today.
    prisma.order.aggregate({ where: orderWhere, _count: true, _sum: { grandTotal: true, discountTotal: true } }),
    // Every sale line in the range — powers pieces sold, profit, top + most-discounted designs.
    prisma.orderLine.findMany({
      where: { order: orderWhere },
      select: {
        quantity: true,
        finalPrice: true,
        referencePrice: true,
        costPriceSnapshot: true,
        discountAmount: true,
        variant: { select: { sku: true, product: { select: { name: true } } } },
      },
    }),
    // Branch-wise sales today (branch is a label on the order; stock is global).
    prisma.order.groupBy({ by: ["branchId"], where: orderWhere, _count: true, _sum: { grandTotal: true } }),
    prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    // Payment-method split for money taken today.
    prisma.payment.groupBy({ by: ["method"], where: { createdAt: { gte: start, lt: end } }, _sum: { amount: true } }),
    // Stock state for low / out-of-stock alerts.
    prisma.productVariant.findMany({ where: { isActive: true }, include: { product: { select: { name: true } } } }),
    prisma.rawMaterial.findMany({ where: { isActive: true } }),
    // Online-order notifications (Option-A online flow).
    prisma.notification.findMany({ where: { type: "ONLINE_ORDER", read: false }, orderBy: { createdAt: "desc" }, take: 10 }),
    // Recent bills (last 10, any day).
    prisma.order.findMany({
      where: { status: { not: OrderStatus.CANCELLED } },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { branch: { select: { name: true } }, createdBy: { select: { name: true } } },
    }),
    // Outstanding receivables: confirmed/fulfilled orders that still owe money.
    prisma.order.findMany({
      where: { status: { in: [OrderStatus.CONFIRMED, OrderStatus.FULFILLED] } },
      orderBy: { createdAt: "desc" },
      include: { branch: { select: { name: true } }, payments: { select: { amount: true } } },
    }),
    // Last 7 days of sales for the trend chart (bucketed by day below).
    prisma.order.findMany({
      where: { createdAt: { gte: trendStart }, status: { not: OrderStatus.CANCELLED } },
      select: { createdAt: true, grandTotal: true },
    }),
  ]);

  // --- 7-day sales trend (one bar per local day, oldest → today) ---
  const trendMap = new Map<string, Prisma.Decimal>();
  for (const o of trendOrders) {
    const k = localDay(o.createdAt);
    trendMap.set(k, (trendMap.get(k) ?? new D(0)).add(o.grandTotal));
  }
  const todayKey = localDay(new Date());
  const salesTrend = Array.from({ length: 7 }, (_, idx) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (6 - idx));
    const k = localDay(d);
    return {
      date: k,
      label: d.toLocaleDateString("en-US", { weekday: "short" }),
      sales: (trendMap.get(k) ?? new D(0)).toString(),
      isToday: k === todayKey,
    };
  });

  // --- KPIs: pieces sold + profit, derived from today's lines ---
  let piecesSold = new D(0);
  let profit = new D(0);
  for (const l of todayLines) {
    piecesSold = piecesSold.add(l.quantity);
    profit = profit.add(new D(l.finalPrice).sub(l.costPriceSnapshot).mul(l.quantity));
  }

  // --- Top-selling + most-discounted designs (grouped by product name) ---
  const designs = new Map<string, { name: string; sku: string; qty: Prisma.Decimal; sales: Prisma.Decimal; discount: Prisma.Decimal; reference: Prisma.Decimal }>();
  for (const l of todayLines) {
    const name = l.variant.product.name;
    const cur = designs.get(name) ?? { name, sku: l.variant.sku, qty: new D(0), sales: new D(0), discount: new D(0), reference: new D(0) };
    cur.qty = cur.qty.add(l.quantity);
    cur.sales = cur.sales.add(new D(l.finalPrice).mul(l.quantity));
    cur.discount = cur.discount.add(l.discountAmount);
    cur.reference = cur.reference.add(new D(l.referencePrice).mul(l.quantity));
    designs.set(name, cur);
  }
  const designList = [...designs.values()];
  const topDesigns = [...designList]
    .sort((a, b) => b.qty.comparedTo(a.qty))
    .slice(0, 5)
    .map((d) => ({ name: d.name, sku: d.sku, qty: d.qty.toString(), sales: d.sales.toString() }));
  const mostDiscounted = designList
    .filter((d) => d.discount.greaterThan(0))
    .sort((a, b) => b.discount.comparedTo(a.discount))
    .slice(0, 5)
    .map((d) => ({
      name: d.name,
      sku: d.sku,
      discountTotal: d.discount.toString(),
      // Discount as a % of what these designs would have fetched at reference price.
      discountPct: d.reference.greaterThan(0) ? d.discount.div(d.reference).mul(100).toDecimalPlaces(1).toString() : "0",
    }));

  // --- Branch-wise sales (include every active branch, even with no sales) ---
  const branchName = new Map(branches.map((b) => [b.id, b.name]));
  const branchSalesMap = new Map(branchSales.map((b) => [b.branchId, b]));
  const byBranch = branches
    .map((b) => {
      const row = branchSalesMap.get(b.id);
      return { branch: b.name, orders: row?._count ?? 0, sales: (row?._sum.grandTotal ?? new D(0)).toString() };
    })
    .sort((a, b) => new D(b.sales).comparedTo(a.sales));

  // --- Payment-method split (Cash vs UPI/Card/Bank) ---
  const breakdown: Record<string, string> = { CASH: "0", UPI: "0", CARD: "0", BANK_TRANSFER: "0" };
  let cash = new D(0);
  let digital = new D(0);
  for (const p of paymentRows) {
    const amt = p._sum.amount ?? new D(0);
    breakdown[p.method] = amt.toString();
    if (p.method === "CASH") cash = cash.add(amt);
    else digital = digital.add(amt);
  }

  // --- Stock alerts: low-stock & out-of-stock finished goods, low raw material ---
  const vStock = await getVariantStock(variants.map((v) => v.id));
  const rStock = await getRawMaterialStock(rawMaterials.map((r) => r.id));

  const lowStock: { id: string; name: string; sku: string; available: string; reorderLevel: string }[] = [];
  const outOfStock: { id: string; name: string; sku: string }[] = [];
  for (const v of variants) {
    const available = new D(vStock.get(v.id)?.available ?? "0");
    if (available.lessThanOrEqualTo(0)) {
      outOfStock.push({ id: v.id, name: v.product.name, sku: v.sku });
    } else if (available.lessThan(v.reorderLevel)) {
      lowStock.push({ id: v.id, name: v.product.name, sku: v.sku, available: available.toString(), reorderLevel: v.reorderLevel.toString() });
    }
  }
  const lowRaw = rawMaterials
    .map((r) => ({ id: r.id, name: r.name, unit: r.unit, available: rStock.get(r.id)?.available ?? "0", reorderLevel: r.reorderLevel.toString() }))
    .filter((r) => new D(r.available).lessThan(r.reorderLevel));

  // --- Pending balances (derived from payment records) ---
  const pending = pendingOrders
    .map((o) => {
      const s = summarize(o.grandTotal, o.payments);
      return { id: o.id, orderNumber: o.orderNumber, branch: o.branch.name, channel: o.channel, ...s };
    })
    .filter((o) => new D(o.balance).greaterThan(0));
  const pendingTotal = pending.reduce((sum, o) => sum.add(o.balance), new D(0));

  res.json({
    range: { from, to }, // the filtered window these figures cover
    salesTrend, // always the last 7 days, for the trend chart
    kpis: {
      totalSales: (orderTotals._sum.grandTotal ?? new D(0)).toString(),
      piecesSold: piecesSold.toString(),
      totalDiscount: (orderTotals._sum.discountTotal ?? new D(0)).toString(),
      totalProfit: profit.toString(), // OWNER ONLY
      orderCount: orderTotals._count,
    },
    alerts: {
      lowStock,
      outOfStock,
      lowRaw,
      onlineOrders: onlineOrderNotes.map((n) => ({ id: n.id, title: n.title, body: n.body, createdAt: n.createdAt })),
    },
    breakdown: {
      byBranch,
      payments: { cash: cash.toString(), digital: digital.toString(), breakdown },
      pendingBalances: { count: pending.length, totalOutstanding: pendingTotal.toString(), orders: pending.slice(0, 8) },
    },
    recentSales: recentOrders.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      branch: o.branch.name,
      staff: o.createdBy?.name ?? "—",
      amount: o.grandTotal.toString(),
      createdAt: o.createdAt,
    })),
    topDesigns,
    mostDiscounted,
  });
});

// ===========================================================================
//  STAFF DASHBOARD — billing only. The payload deliberately omits every
//  cost / profit / margin field; it cannot leak cost even as a derived number.
// ===========================================================================
dashboardRouter.get("/staff", async (req, res) => {
  const { date, start, end } = todayRange();
  const me = req.user!.sub;
  const myOrdersToday = { createdById: me, createdAt: { gte: start, lt: end }, status: { not: OrderStatus.CANCELLED } };

  const [myTotals, variants, recentBills] = await Promise.all([
    // My sales today: count + selling total only.
    prisma.order.aggregate({ where: myOrdersToday, _count: true, _sum: { grandTotal: true } }),
    // Availability view — selling-side only (NO cost selected from the DB).
    prisma.productVariant.findMany({
      where: { isActive: true },
      select: { id: true, sku: true, name: true, product: { select: { name: true } } },
      orderBy: { product: { name: "asc" } },
    }),
    // The bills this staff member personally made today.
    prisma.order.findMany({
      where: myOrdersToday,
      orderBy: { createdAt: "desc" },
      take: 15,
      include: { branch: { select: { name: true } } },
    }),
  ]);

  const stockMap = await getVariantStock(variants.map((v) => v.id));
  const items = variants.map((v) => {
    const available = new D(stockMap.get(v.id)?.available ?? "0");
    return {
      id: v.id,
      name: v.product.name,
      sku: v.sku,
      variantName: v.name,
      available: available.toString(), // availability only — no price/cost
      inStock: available.greaterThan(0),
    };
  });
  const outOfStockCount = items.filter((i) => !i.inStock).length;

  res.json({
    date,
    mySales: {
      count: myTotals._count,
      total: (myTotals._sum.grandTotal ?? new D(0)).toString(), // selling amount only
    },
    stock: {
      availableCount: items.length - outOfStockCount,
      outOfStockCount,
      items,
    },
    recentBills: recentBills.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      branch: o.branch.name,
      amount: o.grandTotal.toString(),
      createdAt: o.createdAt,
    })),
  });
});
