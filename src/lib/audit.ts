import type { Tx } from "./prisma.js";
import { prisma } from "./prisma.js";

export interface AuditInput {
  actorId?: string;
  action: string; // e.g. "ORDER_CREATE", "DISCOUNT_BELOW_COST"
  entity: string;
  entityId: string;
  metadata?: Record<string, unknown>;
}

/** Write an audit row. Pass a tx to keep it atomic with the change it records. */
export async function audit(input: AuditInput, tx?: Tx) {
  const client = tx ?? prisma;
  await client.auditLog.create({
    data: {
      actorId: input.actorId,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      metadata: input.metadata as object | undefined,
    },
  });
}
