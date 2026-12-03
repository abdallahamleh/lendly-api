import { Router } from "express";
import { and, eq, isNull } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { users } from "../db/schema.js";
import { requireAuth, type AuthedRequest } from "../auth/require-auth.js";
import { requireVerifiedEmail } from "../auth/require-verified-email.js";
import { requireLender } from "../auth/require-lender.js";
import { paymentProviderUnavailable } from "../http.js";
import type { PaymentProvider } from "../payments/payment-provider.js";

export function createConnectRouter(db: typeof dbType, paymentProvider: PaymentProvider): Router {
  const router = Router();

  router.post("/onboarding", requireAuth(db), requireVerifiedEmail(db), requireLender(db), async (req, res) => {
    const { userId } = req as AuthedRequest;
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    let accountId = user.stripeAccountId;
    if (!accountId) {
      let created;
      try {
        created = await paymentProvider.createConnectAccount(user.email);
      } catch (err) {
        console.error("[connect] createConnectAccount failed:", err);
        paymentProviderUnavailable(res);
        return;
      }
      // Only the first concurrent request wins the column; the other request's
      // Stripe account is left unused, which is acceptable in Stripe test mode.
      const [claimed] = await db
        .update(users)
        .set({ stripeAccountId: created.accountId })
        .where(and(eq(users.id, userId), isNull(users.stripeAccountId)))
        .returning();
      if (claimed) {
        accountId = created.accountId;
      } else {
        const [again] = await db.select().from(users).where(eq(users.id, userId));
        accountId = again.stripeAccountId!;
      }
    }
    let link;
    try {
      link = await paymentProvider.createAccountLink(accountId);
    } catch (err) {
      console.error("[connect] createAccountLink failed:", err);
      paymentProviderUnavailable(res);
      return;
    }
    res.status(200).json({ url: link.url });
  });

  router.get("/status", requireAuth(db), async (req, res) => {
    const { userId } = req as AuthedRequest;
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user.stripeAccountId) {
      res.status(200).json({ hasAccount: false, payoutsEnabled: false });
      return;
    }
    let account;
    try {
      account = await paymentProvider.retrieveConnectAccount(user.stripeAccountId);
    } catch (err) {
      console.error("[connect] retrieveConnectAccount failed:", err);
      paymentProviderUnavailable(res);
      return;
    }
    if (account.payoutsEnabled !== user.stripePayoutsEnabled) {
      await db.update(users).set({ stripePayoutsEnabled: account.payoutsEnabled }).where(eq(users.id, userId));
    }
    res.status(200).json({ hasAccount: true, payoutsEnabled: account.payoutsEnabled });
  });

  return router;
}
