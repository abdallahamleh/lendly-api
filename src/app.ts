import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MulterError } from "multer";
import { env } from "./env.js";
import { db as defaultDb } from "./db/client.js";
import { createAuthRouter } from "./auth/router.js";
import { createUsersRouter } from "./users/router.js";
import { createItemsRouter } from "./items/router.js";
import { createBookingsRouter } from "./bookings/router.js";
import { createConnectRouter } from "./connect/router.js";
import { createAdminRouter } from "./admin/router.js";
import { createDefaultMailer, type Mailer } from "./mail/mailer.js";
import { createDefaultPhotoStorage, type PhotoStorage } from "./storage/photo-storage.js";
import { createDefaultRateLimiters } from "./auth/rate-limit.js";
import { createDefaultPaymentProvider } from "./payments/default-payment-provider.js";
import type { PaymentProvider } from "./payments/payment-provider.js";
import { createDefaultPacketProvider } from "./packeta/default-packet-provider.js";
import type { PacketProvider } from "./packeta/packet-provider.js";
import { requestLogger } from "./request-logger.js";
import { createWebhooksRouter } from "./webhooks/router.js";

type AppDeps = {
  db?: typeof defaultDb;
  mailer?: Mailer;
  photoStorage?: PhotoStorage;
  emailRateLimiter?: RequestHandler;
  loginRateLimiter?: RequestHandler;
  paymentProvider?: PaymentProvider;
  packetProvider?: PacketProvider;
  webDir?: string;
};

// The Angular build, copied next to dist/ on deploy; absent in dev and tests.
const defaultWebDir = fileURLToPath(new URL("../public", import.meta.url));

export function createApp(deps: AppDeps = {}) {
  const db = deps.db ?? defaultDb;
  const mailer = deps.mailer ?? createDefaultMailer();
  const photoStorage = deps.photoStorage ?? createDefaultPhotoStorage();
  const defaultLimiters = createDefaultRateLimiters();
  const limiters = {
    login: deps.loginRateLimiter ?? defaultLimiters.login,
    email: deps.emailRateLimiter ?? defaultLimiters.email,
  };
  const paymentProvider = deps.paymentProvider ?? createDefaultPaymentProvider();
  const packetProvider = deps.packetProvider ?? createDefaultPacketProvider(db);
  const webDir = deps.webDir ?? defaultWebDir;
  const app = express();
  // Trust X-Forwarded-* only behind Azure's proxy; elsewhere a client could spoof its IP.
  if (env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
  }

  // One log line per request; silent under test to keep the output readable.
  if (env.NODE_ENV !== "test") app.use(requestLogger());

  // Security headers. CORP is cross-origin for the dev SPA's photos; the rest allows Google sign-in,
  // its popup and Azure Blob photos.
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
      contentSecurityPolicy: {
        directives: {
          "script-src": ["'self'", "https://accounts.google.com/gsi/client"],
          "frame-src": ["'self'", "https://accounts.google.com/gsi/"],
          "connect-src": ["'self'", "https://accounts.google.com/gsi/"],
          "img-src": ["'self'", "data:", "https://*.blob.core.windows.net"],
        },
      },
    }),
  );

  app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));

  // Stripe signature verification hashes the raw body, so the webhook router
  // (with its own express.raw()) is mounted before express.json().
  app.use("/api/v1/webhooks", createWebhooksRouter({ db, provider: paymentProvider, mailer }));

  app.use(express.json());
  app.use("/uploads", express.static(path.resolve(env.LOCAL_UPLOADS_DIR)));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/api/v1/auth", createAuthRouter(db, mailer, limiters));
  app.use("/api/v1/users", createUsersRouter(db));
  app.use("/api/v1/items", createItemsRouter(db, photoStorage, mailer));
  app.use("/api/v1/bookings", createBookingsRouter(db, mailer, paymentProvider, packetProvider));
  app.use("/api/v1/connect", createConnectRouter(db, paymentProvider));
  app.use("/api/v1/admin", createAdminRouter(db, mailer, paymentProvider, packetProvider));

  // Serve the SPA; other GETs (deep links) get index.html. Hashed bundles cache forever, index.html never.
  if (existsSync(webDir)) {
    app.use(express.static(webDir, { index: false, maxAge: "1y", immutable: true }));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api/") || req.path.startsWith("/uploads/")) return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(webDir, "index.html"));
    });
  }

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    console.error(err);

    if (err instanceof MulterError) {
      const message = err.code === "LIMIT_FILE_SIZE" ? "Photo must be under 10MB" : "Invalid photo upload";
      res.status(400).json({ error: message });
      return;
    }

    // Only trust `.status` (our own errors); third-party messages must not leak.
    const status = (err as { status?: number })?.status ?? 500;
    if (status >= 500) {
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    const message = (err as { expose?: boolean; message?: string })?.expose
      ? (err as { message?: string }).message
      : "Bad request";
    res.status(status).json({ error: message ?? "Bad request" });
  };
  app.use(errorHandler);

  return app;
}
