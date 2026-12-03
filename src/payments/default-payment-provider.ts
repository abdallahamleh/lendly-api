import Stripe from "stripe";
import { env } from "../env.js";
import { FakePaymentProvider } from "./fake-payment-provider.js";
import { StripePaymentProvider } from "./stripe-payment-provider.js";
import type { PaymentProvider } from "./payment-provider.js";

export function createDefaultPaymentProvider(): PaymentProvider {
  // Mirrors createDefaultMailer: tests get an in-memory stand-in by default.
  if (env.NODE_ENV === "test") return new FakePaymentProvider();
  // Production requires the key (env.ts). In dev without one, the placeholder
  // lets the API start; payment calls then fail with Stripe's auth error.
  if (!env.STRIPE_SECRET_KEY) console.warn("[payments] STRIPE_SECRET_KEY not set — any payment operation will fail.");
  return new StripePaymentProvider(new Stripe(env.STRIPE_SECRET_KEY || "sk_test_unset"), {
    webhookSecrets: [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_CONNECT_WEBHOOK_SECRET],
    frontendUrl: env.FRONTEND_URL,
  });
}
