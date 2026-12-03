import "dotenv/config";
import { z } from "zod";

// The value .env.example ships with; long enough for min(32), so refused by name.
const EXAMPLE_JWT_SECRET = "replace-with-a-long-random-string-at-least-32-characters";

// Exported so tests can check the schema without re-importing this module
// (which parses process.env on import).
export const envSchema = z
  .object({
    PORT: z.coerce.number().default(3000),
    CORS_ORIGIN: z.url().default("http://localhost:4200"),
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    DATABASE_URL: z.url(),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    FRONTEND_URL: z.url().default("http://localhost:4200"),
    GOOGLE_CLIENT_ID: z.string().default(""),
    AZURE_STORAGE_CONNECTION_STRING: z.string().default(""),
    AZURE_STORAGE_CONTAINER_NAME: z.string().default("item-photos"),
    RESEND_API_KEY: z.string().default(""),
    EMAIL_FROM: z.string().default("Lendly <no-reply@mail.lendlyrental.eu>"),
    LOCAL_UPLOADS_DIR: z.string().default("./uploads"),
    STRIPE_SECRET_KEY: z.string().default(""),
    STRIPE_WEBHOOK_SECRET: z.string().default(""),
    // Signing secret of the second Dashboard endpoint (connected accounts: account.updated).
    // Stripe gives each endpoint its own secret; `stripe listen` signs both kinds with one.
    STRIPE_CONNECT_WEBHOOK_SECRET: z.string().default(""),
    // Where needs-attention alerts go. .env.example ships "ADMIN_ALERT_EMAIL=",
    // so an empty value means unset, not an invalid email.
    ADMIN_ALERT_EMAIL: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.string().trim().toLowerCase().pipe(z.email()).optional(),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== "production") return;
    // Without these, production silently falls back to dev behavior (console mailer, no payments).
    for (const key of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "RESEND_API_KEY"] as const) {
      if (!data[key]) ctx.addIssue({ code: "custom", path: [key], message: `${key} is required in production.` });
    }
    // Stripe and email links are built from FRONTEND_URL; the default points at localhost.
    if (new URL(data.FRONTEND_URL).hostname === "localhost") {
      ctx.addIssue({
        code: "custom",
        path: ["FRONTEND_URL"],
        message: "FRONTEND_URL must be the public site URL in production.",
      });
    }
    if (data.JWT_SECRET === EXAMPLE_JWT_SECRET) {
      ctx.addIssue({ code: "custom", path: ["JWT_SECRET"], message: "JWT_SECRET is still the .env.example value." });
    }
  });

export const env = envSchema.parse(process.env);
