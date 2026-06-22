import { prisma } from "./prisma.js";

export interface NotifyInput {
  type: string; // e.g. "ONLINE_ORDER"
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
}

/**
 * Fire an owner notification. Persists an in-app notification row and logs it.
 * This is the single hook to extend later (email / push / WhatsApp) without
 * touching callers.
 */
export async function notifyOwner(input: NotifyInput): Promise<void> {
  await prisma.notification.create({
    data: { type: input.type, title: input.title, body: input.body, metadata: input.metadata as object | undefined },
  });
  console.log(`[notify] ${input.type}: ${input.title} — ${input.body}`);
  // TODO: plug in email/push here (e.g. nodemailer / FCM) — fire-and-forget.
}
