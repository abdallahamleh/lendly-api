import { describe, it, expect } from "vitest";
import { envSchema } from "./env.js";

const validProductionEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://user:pass@db.example.com:5432/lendly",
  JWT_SECRET: "a-real-secret-that-is-at-least-32-characters-long",
  STRIPE_SECRET_KEY: "sk_test_a_real_looking_key",
  STRIPE_WEBHOOK_SECRET: "whsec_a_real_looking_secret",
  RESEND_API_KEY: "re_a_real_looking_key",
  FRONTEND_URL: "https://app-lendly.azurewebsites.net",
};

describe("envSchema", () => {
  it("accepts a configured production env", () => {
    expect(envSchema.safeParse(validProductionEnv).success).toBe(true);
  });

  it("rejects a JWT_SECRET shorter than 32 characters", () => {
    expect(envSchema.safeParse({ ...validProductionEnv, JWT_SECRET: "too-short" }).success).toBe(false);
  });

  it("requires both Stripe keys in production", () => {
    const { STRIPE_SECRET_KEY: _k, STRIPE_WEBHOOK_SECRET: _w, ...rest } = validProductionEnv;
    const result = envSchema.safeParse(rest);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.includes("STRIPE_SECRET_KEY"))).toBe(true);
      expect(result.error.issues.some((issue) => issue.path.includes("STRIPE_WEBHOOK_SECRET"))).toBe(true);
    }
  });

  it("requires RESEND_API_KEY in production", () => {
    const { RESEND_API_KEY: _r, ...rest } = validProductionEnv;
    expect(envSchema.safeParse(rest).success).toBe(false);
  });

  it("refuses a localhost FRONTEND_URL in production, including the default", () => {
    const { FRONTEND_URL: _f, ...rest } = validProductionEnv;
    expect(envSchema.safeParse(rest).success).toBe(false);
    expect(envSchema.safeParse({ ...validProductionEnv, FRONTEND_URL: "http://localhost:4200" }).success).toBe(false);
  });

  it("refuses the .env.example JWT_SECRET in production", () => {
    const result = envSchema.safeParse({
      ...validProductionEnv,
      JWT_SECRET: "replace-with-a-long-random-string-at-least-32-characters",
    });
    expect(result.success).toBe(false);
  });

  it("does not require the Stripe keys outside of production", () => {
    const { STRIPE_SECRET_KEY: _k, STRIPE_WEBHOOK_SECRET: _w, ...rest } = validProductionEnv;
    expect(envSchema.safeParse({ ...rest, NODE_ENV: "development" }).success).toBe(true);
  });

  it("drops ADMIN_EMAIL: admin is a users column now", () => {
    const result = envSchema.safeParse({ ...validProductionEnv, ADMIN_EMAIL: "admin@example.com" });
    expect(result.success).toBe(true);
    if (result.success) expect("ADMIN_EMAIL" in result.data).toBe(false);
  });

  it("ADMIN_ALERT_EMAIL is optional, even in production", () => {
    const result = envSchema.safeParse(validProductionEnv);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.ADMIN_ALERT_EMAIL).toBeUndefined();
  });

  it("trims and lower-cases ADMIN_ALERT_EMAIL", () => {
    const result = envSchema.safeParse({ ...validProductionEnv, ADMIN_ALERT_EMAIL: "  Admin@Example.COM " });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.ADMIN_ALERT_EMAIL).toBe("admin@example.com");
  });

  it("rejects an ADMIN_ALERT_EMAIL that is not a valid email", () => {
    expect(envSchema.safeParse({ ...validProductionEnv, ADMIN_ALERT_EMAIL: "not-an-email" }).success).toBe(false);
  });

  it("treats an empty ADMIN_ALERT_EMAIL as unset", () => {
    const result = envSchema.safeParse({ ...validProductionEnv, ADMIN_ALERT_EMAIL: "" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.ADMIN_ALERT_EMAIL).toBeUndefined();
  });
});
