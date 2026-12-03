import { describe, it, expect, vi } from "vitest";

// createDefaultPaymentProvider returns FakePaymentProvider under
// NODE_ENV=test, so env.js is mocked to reach the other branches.
const mockEnv = vi.hoisted(() => ({
  NODE_ENV: "production",
  STRIPE_SECRET_KEY: "",
  STRIPE_WEBHOOK_SECRET: "whsec_real_looking_secret",
  FRONTEND_URL: "http://localhost:4200",
}));

vi.mock("../env.js", () => ({
  env: mockEnv,
}));

import { createDefaultPaymentProvider } from "./default-payment-provider.js";
import { StripePaymentProvider } from "./stripe-payment-provider.js";

describe("createDefaultPaymentProvider", () => {
  it("still constructs a StripePaymentProvider when STRIPE_SECRET_KEY is empty (dev)", () => {
    mockEnv.STRIPE_SECRET_KEY = "";
    const provider = createDefaultPaymentProvider();

    expect(provider).toBeInstanceOf(StripePaymentProvider);
  });

  it("constructs a real StripePaymentProvider when a key is set", () => {
    mockEnv.STRIPE_SECRET_KEY = "sk_test_a_real_looking_key";
    const provider = createDefaultPaymentProvider();

    expect(provider).toBeInstanceOf(StripePaymentProvider);
  });
});
