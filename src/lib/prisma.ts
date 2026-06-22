import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient({
  log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
});

/** A transaction client — the type passed into ledger/sales services. */
export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
