import express, { Router } from "express";
import { eq } from "drizzle-orm";
import { stripeEvents, users } from "../db/schema.js";
import { applyCheckoutCompleted } from "../bookings/checkout.js";
import type { BookingDeps } from "../bookings/rental-fee.js";
import type { PaymentWebhookEvent } from "../payments/payment-provider.js";

async function handleEvent(deps: BookingDeps, event: PaymentWebhookEvent): Promise<void> {
  const { db } = deps;
  switch (event.type) {
    case "checkout.session.completed": {
      const bookingId = event.object.client_reference_id;
      const sessionId = event.object.id;
      if (typeof bookingId === "string" && typeof sessionId === "string") {
        await applyCheckoutCompleted(deps, bookingId, sessionId);
      }
      return;
    }
    case "account.updated": {
      const accountId = event.object.id;
      if (typeof accountId === "string") {
        await db
          .update(users)
          .set({ stripePayoutsEnabled: event.object.payouts_enabled === true })
          .where(eq(users.stripeAccountId, accountId));
      }
      return;
    }
    default:
      return;
  }
}

export function createWebhooksRouter(deps: BookingDeps): Router {
  const router = Router();

  router.post("/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    let event: PaymentWebhookEvent;
    try {
      const signature = req.header("stripe-signature");
      if (!signature) throw new Error("Missing stripe-signature header");
      event = deps.provider.constructWebhookEvent(req.body as Buffer, signature);
    } catch {
      res.status(400).json({ error: "Invalid signature" });
      return;
    }

    // Insert-first dedupe: a redelivery of an already-recorded event is a no-op.
    const inserted = await deps.db
      .insert(stripeEvents)
      .values({ id: event.id, type: event.type })
      .onConflictDoNothing()
      .returning();
    if (inserted.length === 0) {
      res.status(200).json({ received: true, duplicate: true });
      return;
    }
    try {
      await handleEvent(deps, event);
    } catch (err) {
      // Un-record so Stripe's retry is processed instead of skipped as a duplicate.
      await deps.db.delete(stripeEvents).where(eq(stripeEvents.id, event.id));
      throw err;
    }
    res.status(200).json({ received: true });
  });

  return router;
}
