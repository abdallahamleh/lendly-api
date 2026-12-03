import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import type { Request } from "express";
import { createEmailRateLimiter, createLoginRateLimiter, createDefaultRateLimiters, clientIp } from "./rate-limit.js";

describe("createDefaultRateLimiters", () => {
  it("returns passthrough middleware under NODE_ENV=test (always the case in this suite)", async () => {
    const { login, email } = createDefaultRateLimiters();
    const app = express();
    app.use(login, email);
    app.get("/", (_req, res) => res.json({ ok: true }));

    for (let i = 0; i < 25; i++) {
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
    }
  });
});

describe("createEmailRateLimiter", () => {
  it("allows requests under the limit and rejects the 11th with 429", async () => {
    const app = express();
    app.use(createEmailRateLimiter());
    app.get("/", (_req, res) => res.json({ ok: true }));

    for (let i = 0; i < 10; i++) {
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
    }

    const eleventh = await request(app).get("/");
    expect(eleventh.status).toBe(429);
  });
});

describe("createLoginRateLimiter", () => {
  it("rejects the 21st failed attempt from the same IP with 429", async () => {
    const app = express();
    app.use(createLoginRateLimiter());
    app.get("/", (_req, res) => res.status(401).json({ ok: false }));

    for (let i = 0; i < 20; i++) {
      const res = await request(app).get("/");
      expect(res.status).toBe(401);
    }

    const twentyFirst = await request(app).get("/");
    expect(twentyFirst.status).toBe(429);
  });

  it("does not count successful requests toward the limit", async () => {
    const app = express();
    app.use(createLoginRateLimiter());
    app.get("/", (_req, res) => res.json({ ok: true }));

    for (let i = 0; i < 25; i++) {
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
    }
  });
});

describe("clientIp", () => {
  function fakeRequest(ip: string): Request {
    return { ip } as unknown as Request;
  }

  it("strips a port from an IPv4 address", () => {
    expect(clientIp(fakeRequest("203.0.113.5:56789"))).toBe("203.0.113.5");
  });

  it("strips a port and brackets from an IPv6 address", () => {
    expect(clientIp(fakeRequest("[2001:db8::1]:56789"))).toBe("2001:db8::1");
  });

  it("leaves addresses without a port unchanged", () => {
    expect(clientIp(fakeRequest("203.0.113.5"))).toBe("203.0.113.5");
    expect(clientIp(fakeRequest("2001:db8::1"))).toBe("2001:db8::1");
  });
});
