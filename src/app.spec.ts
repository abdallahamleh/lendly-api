import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "./app.js";

const app = createApp();
import { env } from "./env.js";

describe("GET /health", () => {
  it("returns ok: true", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

describe("CORS", () => {
  it("allows credentialed requests from the configured origin", async () => {
    const res = await request(app).get("/health").set("Origin", env.CORS_ORIGIN);
    expect(res.headers["access-control-allow-origin"]).toBe(env.CORS_ORIGIN);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("does not reflect a disallowed origin", async () => {
    const res = await request(app).get("/health").set("Origin", "http://evil.example");
    expect(res.headers["access-control-allow-origin"]).not.toBe("http://evil.example");
  });

  it("responds to a preflight OPTIONS request with the right headers", async () => {
    const res = await request(app)
      .options("/health")
      .set("Origin", env.CORS_ORIGIN)
      .set("Access-Control-Request-Method", "GET");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });
});

describe("404 handler", () => {
  it("returns JSON for an unknown route", async () => {
    const res = await request(app).get("/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });
});

describe("error handling", () => {
  it("returns 400 with the parser's message for malformed JSON", async () => {
    const testApp = createApp();
    const res = await request(testApp).post("/health").set("Content-Type", "application/json").send("{not valid json");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Expected property name/);
  });

  // Routes rely on Express 5 passing a rejected async handler to the error handler.
  it("returns 500 without the cause when an async route handler rejects", async () => {
    const failingDb = new Proxy(
      {},
      {
        get() {
          throw new Error("database is down");
        },
      },
    ) as unknown as NonNullable<Parameters<typeof createApp>[0]>["db"];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await request(createApp({ db: failingDb })).get("/api/v1/items");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal server error" });
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("security headers (helmet)", () => {
  it("sets nosniff and lets other origins load our resources (photos under /uploads)", async () => {
    const res = await request(app).get("/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("allows Google sign-in and Blob photos once the SPA is served from here", async () => {
    const res = await request(app).get("/health");
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("script-src 'self' https://accounts.google.com/gsi/client");
    expect(csp).toContain("img-src 'self' data: https://*.blob.core.windows.net");
    expect(res.headers["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  });
});

describe("serving the SPA build", () => {
  let webDir: string;
  let spaApp: ReturnType<typeof createApp>;

  beforeAll(() => {
    webDir = mkdtempSync(path.join(tmpdir(), "lendly-web-"));
    writeFileSync(path.join(webDir, "index.html"), "<html>spa</html>");
    writeFileSync(path.join(webDir, "main-ABC123.js"), "console.log(1)");
    spaApp = createApp({ webDir });
  });

  afterAll(() => rmSync(webDir, { recursive: true, force: true }));

  it("serves static files with a long cache", async () => {
    const res = await request(spaApp).get("/main-ABC123.js");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("falls back to index.html (not cached) for deep links", async () => {
    const res = await request(spaApp).get("/my-bookings?checkout=success");
    expect(res.status).toBe(200);
    expect(res.text).toBe("<html>spa</html>");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("still returns the JSON 404 for unknown /api and /uploads paths", async () => {
    for (const url of ["/api/v1/nope", "/uploads/missing.jpg"]) {
      const res = await request(spaApp).get(url);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Not found" });
    }
  });

  it("is not mounted when the folder does not exist", async () => {
    const res = await request(createApp({ webDir: path.join(webDir, "missing") })).get("/my-bookings");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });
});
