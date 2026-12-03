import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import type { RequestHandler, Request } from "express";
import { env } from "../env.js";

// req.ip without a port. App Service's front end may forward
// "1.2.3.4:56789" / "[2001:db8::1]:56789", which would give every connection
// its own bucket.
export function clientIp(req: Request): string {
  const ip = req.ip ?? "";
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4) return v4[1];
  const v6 = /^\[([^\]]+)\]:\d+$/.exec(ip);
  return v6 ? v6[1] : ip;
}

// ipKeyGenerator groups IPv6 addresses by subnet (express-rate-limit v8
// refuses a custom key that uses a raw IP).
function perIpLimiter(limit: number, skipSuccessfulRequests = false): RequestHandler {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    skipSuccessfulRequests,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    message: { error: "Too many requests. Please try again later." },
  });
}

// Login-like routes: 20 failed attempts per IP per 15 min.
export function createLoginRateLimiter(): RequestHandler {
  return perIpLimiter(20, true);
}

// Routes that send email: 10 requests per IP per 15 min.
export function createEmailRateLimiter(): RequestHandler {
  return perIpLimiter(10);
}

const passthrough: RequestHandler = (_req, _res, next) => next();

// Disabled under test so specs aren't throttled; specs that test the limit
// inject the real limiter.
export function createDefaultRateLimiters(): { login: RequestHandler; email: RequestHandler } {
  if (env.NODE_ENV === "test") return { login: passthrough, email: passthrough };
  return { login: createLoginRateLimiter(), email: createEmailRateLimiter() };
}
