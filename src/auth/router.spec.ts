import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import request from "supertest";

vi.mock("google-auth-library", () => {
  return {
    // A real `function`, not an arrow function: the router calls it with `new`.
    OAuth2Client: vi.fn().mockImplementation(function () {
      return { verifyIdToken: vi.fn(), getFederatedSignonCertsAsync: vi.fn().mockResolvedValue({ certs: {} }) };
    }),
  };
});

import { OAuth2Client } from "google-auth-library";
import { createApp } from "../app.js";
import { testDb, truncateAllTables, closeTestDb } from "../test-helpers/db.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import type { Mailer } from "../mail/mailer.js";

class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    this.sent.push({ to, subject, html });
  }
}

const fakeMailer = new FakeMailer();
const passthroughRateLimiter: import("express").RequestHandler = (_req, _res, next) => next();

describe("POST /auth/register", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
  });

  it("creates a user, sets a session cookie, and returns the user", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "new@example.com", password: "password123" });

    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({
      email: "new@example.com",
      name: null,
      emailVerified: false,
      authProvider: "local",
    });
    expect(res.body.user.id).toBeTypeOf("string");
    expect(res.headers["set-cookie"]?.[0]).toContain("lendly_session=");

    const [row] = await testDb.select().from(users).where(eq(users.email, "new@example.com"));
    expect(row).toBeDefined();
    expect(row.passwordHash).not.toBe("password123"); // must be hashed, not stored raw
  });

  it("sends a verification email on successful registration", async () => {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "verify-me@example.com", password: "password123" });

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "verify-me@example.com" });
    expect(fakeMailer.sent[0].html).toContain("/verify-email?token=");
  });

  it("still succeeds even if the mailer throws", async () => {
    const throwingMailer: Mailer = {
      sendEmail: async () => {
        throw new Error("Resend is down");
      },
    };

    const res = await request(
      createApp({
        db: testDb,
        mailer: throwingMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "mailer-down@example.com", password: "password123" });

    expect(res.status).toBe(201);
  });

  it("rejects a duplicate email with 409", async () => {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "dupe@example.com", password: "password123" });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "dupe@example.com", password: "differentPassword" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Email already in use");
  });

  it("rejects an invalid email with 400", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "not-an-email", password: "password123" });
    expect(res.status).toBe(400);
  });

  it("rejects a short password with 400", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "short-pw@example.com", password: "short" });
    expect(res.status).toBe(400);
  });
});

describe("session cookie duration", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("sets the session cookie's Max-Age to ~7 days, not ~10 minutes", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "cookie-duration@example.com", password: "password123" });

    const setCookie = res.headers["set-cookie"]?.[0] ?? "";
    const match = setCookie.match(/Max-Age=(\d+)/i);
    expect(match).not.toBeNull();
    const maxAgeSeconds = Number(match![1]);

    const sevenDaysInSeconds = 60 * 60 * 24 * 7;
    // A little slack for the time the request takes.
    expect(maxAgeSeconds).toBeGreaterThan(sevenDaysInSeconds - 60);
    expect(maxAgeSeconds).toBeLessThanOrEqual(sevenDaysInSeconds);
  });

  it("sets the same ~7 day Max-Age on login", async () => {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "cookie-duration-login@example.com", password: "password123" });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "cookie-duration-login@example.com", password: "password123" });

    const setCookie = res.headers["set-cookie"]?.[0] ?? "";
    const match = setCookie.match(/Max-Age=(\d+)/i);
    expect(match).not.toBeNull();
    const maxAgeSeconds = Number(match![1]);

    const sevenDaysInSeconds = 60 * 60 * 24 * 7;
    expect(maxAgeSeconds).toBeGreaterThan(sevenDaysInSeconds - 60);
    expect(maxAgeSeconds).toBeLessThanOrEqual(sevenDaysInSeconds);
  });
});

describe("POST /auth/login", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "login-test@example.com", password: "password123" });
  });

  it("logs in with correct credentials, sets a cookie, returns the user", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "login-test@example.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("login-test@example.com");
    expect(res.headers["set-cookie"]?.[0]).toContain("lendly_session=");
  });

  it("rejects a wrong password with 401 and a generic message", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "login-test@example.com", password: "wrongPassword" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid email or password");
  });

  it("rejects a nonexistent email with 401 and the SAME generic message (no account enumeration)", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "nobody@example.com", password: "password123" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid email or password");
  });

  it("logs in with a differently-cased email (emails are normalized)", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "Login-Test@Example.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("login-test@example.com");
  });
});

describe("GET /auth/me", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
  });

  it("returns the bare user object when a valid session cookie is present", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "me-test@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];

    const res = await request(app).get("/api/v1/auth/me").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email: "me-test@example.com" });
    // Bare user object, NOT wrapped in { user: ... } — this is the one endpoint
    // that differs from the others, verified against the actual frontend code.
    expect(res.body.user).toBeUndefined();
  });

  it("returns bare null when no session cookie is present", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    ).get("/api/v1/auth/me");
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("returns bare null when the session cookie is invalid", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .get("/api/v1/auth/me")
      .set("Cookie", "lendly_session=garbage");
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("returns bare null and clears the cookie when the session predates a password change (same stale-session rule as requireAuth)", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "stale-me@example.com", password: "password123" });
    const staleCookie = registerRes.headers["set-cookie"];

    await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", staleCookie)
      .send({ currentPassword: "password123", newPassword: "brandNewPassword456" });

    const res = await request(app).get("/api/v1/auth/me").set("Cookie", staleCookie);

    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    const setCookie = res.headers["set-cookie"]?.[0] ?? "";
    expect(setCookie).toContain("lendly_session=;");
  });
});

describe("POST /auth/logout", () => {
  it("clears the session cookie", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/logout")
      .send({});
    expect(res.status).toBe(200);
    const setCookie = res.headers["set-cookie"]?.[0] ?? "";
    expect(setCookie).toContain("lendly_session=;");
  });
});

describe("POST /auth/verify-email", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
  });

  async function registerAndCaptureToken(email: string) {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email, password: "password123" });
    const verificationEmail = fakeMailer.sent.find((m) => m.html.includes("/verify-email?token="));
    const match = verificationEmail?.html.match(/token=([a-f0-9]+)/);
    return match ? match[1] : "";
  }

  it("verifies the email with a valid token and marks the user emailVerified", async () => {
    const token = await registerAndCaptureToken("verify-flow@example.com");
    expect(token).not.toBe("");

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/verify-email")
      .send({ token });

    expect(res.status).toBe(200);
    expect(res.body.message).toBeTypeOf("string");

    const meRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "verify-flow@example.com", password: "password123" });
    // Confirm via a fresh /me call using the login's cookie that emailVerified flipped to true
    const cookie = meRes.headers["set-cookie"];
    const check = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .get("/api/v1/auth/me")
      .set("Cookie", cookie);
    expect(check.body.emailVerified).toBe(true);
  });

  it("sends a welcome email after successful verification", async () => {
    const token = await registerAndCaptureToken("welcome-me@example.com");
    fakeMailer.sent = []; // clear the verification email so we only see what verify-email itself sends

    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/verify-email")
      .send({ token });

    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({
      to: "welcome-me@example.com",
      subject: "Welcome to Lendly!",
    });
  });

  it("rejects an invalid token with 400", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/verify-email")
      .send({ token: "not-a-real-token" });
    expect(res.status).toBe(400);
  });

  it("rejects a token that's already been used", async () => {
    const token = await registerAndCaptureToken("verify-once@example.com");
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/verify-email")
      .send({ token });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/verify-email")
      .send({ token });
    expect(res.status).toBe(400);
  });
});

describe("POST /auth/forgot-password", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "forgot-test@example.com", password: "password123" });
  });

  it("returns 200 with a generic message for an existing email", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/forgot-password")
      .send({ email: "forgot-test@example.com" });
    expect(res.status).toBe(200);
    expect(res.body.message).toBeTypeOf("string");
  });

  it("returns the IDENTICAL response for a nonexistent email (no account enumeration)", async () => {
    const realRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/forgot-password")
      .send({ email: "forgot-test@example.com" });
    const fakeRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/forgot-password")
      .send({ email: "nobody-here@example.com" });

    expect(fakeRes.status).toBe(realRes.status);
    expect(fakeRes.body).toEqual(realRes.body);
  });
});

describe("POST /auth/reset-password", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "reset-test@example.com", password: "originalPassword123" });
  });

  async function requestResetAndCaptureToken(email: string) {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/forgot-password")
      .send({ email });
    const resetEmail = fakeMailer.sent.find((m) => m.html.includes("/reset-password?token="));
    const match = resetEmail?.html.match(/token=([a-f0-9]+)/);
    return match ? match[1] : "";
  }

  it("marks the email verified after a successful reset", async () => {
    const token = await requestResetAndCaptureToken("reset-test@example.com");
    const [before] = await testDb.select().from(users).where(eq(users.email, "reset-test@example.com"));
    expect(before.emailVerified).toBe(false);
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/reset-password")
      .send({ token, newPassword: "brandNewPassword456" });
    expect(res.status).toBe(200);
    const [after] = await testDb.select().from(users).where(eq(users.email, "reset-test@example.com"));
    expect(after.emailVerified).toBe(true);
  });

  it("resets the password with a valid token, and the new password works for login", async () => {
    const token = await requestResetAndCaptureToken("reset-test@example.com");
    expect(token).not.toBe("");

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/reset-password")
      .send({ token, newPassword: "brandNewPassword456" });
    expect(res.status).toBe(200);

    const loginRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "reset-test@example.com", password: "brandNewPassword456" });
    expect(loginRes.status).toBe(200);

    const oldLoginRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/login")
      .send({ email: "reset-test@example.com", password: "originalPassword123" });
    expect(oldLoginRes.status).toBe(401);
  });

  it("using one reset link invalidates the user's other reset links", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    await request(app).post("/api/v1/auth/forgot-password").send({ email: "reset-test@example.com" });
    await request(app).post("/api/v1/auth/forgot-password").send({ email: "reset-test@example.com" });
    const [firstToken, secondToken] = fakeMailer.sent
      .map((m) => m.html.match(/reset-password\?token=([a-f0-9]+)/)?.[1])
      .filter((t): t is string => t !== undefined);
    expect(firstToken).toBeDefined();
    expect(secondToken).toBeDefined();

    const firstRes = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: secondToken, newPassword: "brandNewPassword456" });
    expect(firstRes.status).toBe(200);

    const otherRes = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: firstToken, newPassword: "anotherPassword789" });
    expect(otherRes.status).toBe(400);
    const sameRes = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: secondToken, newPassword: "anotherPassword789" });
    expect(sameRes.status).toBe(400);

    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "reset-test@example.com", password: "brandNewPassword456" });
    expect(loginRes.status).toBe(200);
  });

  it("rejects an invalid token with 400", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/reset-password")
      .send({ token: "garbage", newPassword: "brandNewPassword456" });
    expect(res.status).toBe(400);
  });

  it("rejects a short new password with 400", async () => {
    const token = await requestResetAndCaptureToken("reset-test@example.com");
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/reset-password")
      .send({ token, newPassword: "short" });
    expect(res.status).toBe(400);
  });
});

describe("POST /auth/resend-verification", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
  });

  it("rejects with 401 when there is no session", async () => {
    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    ).post("/api/v1/auth/resend-verification");
    expect(res.status).toBe(401);
  });

  it("rejects with 400 when the account is already verified", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "already-verified-resend@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];
    await testDb
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.email, "already-verified-resend@example.com"));

    const res = await request(app).post("/api/v1/auth/resend-verification").set("Cookie", cookie);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Your email is already verified.");
  });

  it("sends a new verification email and invalidates the old token", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const registerRes = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "resend-me@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];

    const firstEmail = fakeMailer.sent.find((m) => m.html.includes("/verify-email?token="));
    const firstToken = firstEmail!.html.match(/token=([a-f0-9]+)/)![1];
    fakeMailer.sent = [];

    const resendRes = await request(app).post("/api/v1/auth/resend-verification").set("Cookie", cookie);
    expect(resendRes.status).toBe(200);
    expect(fakeMailer.sent).toHaveLength(1);
    expect(fakeMailer.sent[0]).toMatchObject({ to: "resend-me@example.com" });

    const secondEmail = fakeMailer.sent[0];
    const secondToken = secondEmail.html.match(/token=([a-f0-9]+)/)![1];
    expect(secondToken).not.toBe(firstToken);

    // The first token must be rejected: resend invalidates it.
    const verifyWithOldToken = await request(app).post("/api/v1/auth/verify-email").send({ token: firstToken });
    expect(verifyWithOldToken.status).toBe(400);

    // The NEW token must work.
    const verifyWithNewToken = await request(app).post("/api/v1/auth/verify-email").send({ token: secondToken });
    expect(verifyWithNewToken.status).toBe(200);
  });
});

describe("email rate limiting", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  it("rejects the 11th rapid register attempt from the same IP with 429", async () => {
    const { createEmailRateLimiter } = await import("./rate-limit.js");
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: createEmailRateLimiter(),
    });

    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post("/api/v1/auth/register")
        .send({ email: `rate-limit-${i}@example.com`, password: "password123" });
      expect(res.status).not.toBe(429);
    }

    const eleventh = await request(app)
      .post("/api/v1/auth/register")
      .send({ email: "rate-limit-target@example.com", password: "password123" });
    expect(eleventh.status).toBe(429);
  });
});

describe("POST /auth/change-password", () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function registerAndGetCookie(app: ReturnType<typeof createApp>, email: string): Promise<string[]> {
    const res = await request(app).post("/api/v1/auth/register").send({ email, password: "originalPassword123" });
    // supertest/superagent types `headers` as Record<string, string>, but
    // Node's http layer always gives "set-cookie" back as string[] — this
    // cast reflects the actual runtime shape.
    return res.headers["set-cookie"] as unknown as string[];
  }

  it("rejects with 401 when there is no session", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const res = await request(app)
      .post("/api/v1/auth/change-password")
      .send({ currentPassword: "originalPassword123", newPassword: "brandNewPassword456" });
    expect(res.status).toBe(401);
  });

  it("changes the password when the current password is correct, and the new password works for login", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const cookie = await registerAndGetCookie(app, "change-pw@example.com");

    const res = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "originalPassword123", newPassword: "brandNewPassword456" });
    expect(res.status).toBe(200);

    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "change-pw@example.com", password: "brandNewPassword456" });
    expect(loginRes.status).toBe(200);

    const oldLoginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "change-pw@example.com", password: "originalPassword123" });
    expect(oldLoginRes.status).toBe(401);
  });

  it("rejects with 400 when the current password is wrong", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const cookie = await registerAndGetCookie(app, "wrong-current-pw@example.com");

    const res = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "notTheRealPassword", newPassword: "brandNewPassword456" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Current password is incorrect.");
    expect(res.body.code).toBe("current_password_incorrect");
  });

  it("rejects with 400 when the new password is too short", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const cookie = await registerAndGetCookie(app, "short-new-pw@example.com");

    const res = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "originalPassword123", newPassword: "short" });

    expect(res.status).toBe(400);
  });

  it("keeps the current session usable on a protected endpoint after a password change", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const cookie = await registerAndGetCookie(app, "keep-session@example.com");

    const changeRes = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "originalPassword123", newPassword: "brandNewPassword456" });
    expect(changeRes.status).toBe(200);
    const freshCookie = changeRes.headers["set-cookie"];
    expect(freshCookie?.[0]).toContain("lendly_session=");

    // Any endpoint behind requireAuth will do to prove the fresh cookie still
    // works; resend-verification is convenient since this account is
    // freshly registered and thus still unverified.
    const protectedRes = await request(app).post("/api/v1/auth/resend-verification").set("Cookie", freshCookie);
    expect(protectedRes.status).toBe(200);
  });

  it("invalidates a token captured before the password change", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    const oldCookie = await registerAndGetCookie(app, "old-token@example.com");

    await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", oldCookie)
      .send({ currentPassword: "originalPassword123", newPassword: "brandNewPassword456" });

    const res = await request(app).post("/api/v1/auth/resend-verification").set("Cookie", oldCookie);
    expect(res.status).toBe(401);
  });

  it("rejects with 400 for a Google-only account that has no password set", async () => {
    const app = createApp({
      db: testDb,
      mailer: fakeMailer,
      emailRateLimiter: passthroughRateLimiter,
      loginRateLimiter: passthroughRateLimiter,
    });
    // Register normally to get a real, valid session cookie, then mutate the row directly to
    // simulate a Google-only account (passwordHash: null) — mirrors this file's existing
    // convention of using direct DB updates for test-setup shortcuts (e.g. the "already verified"
    // test in the POST /auth/google describe block).
    const cookie = await registerAndGetCookie(app, "google-only-change-pw@example.com");
    await testDb.update(users).set({ passwordHash: null }).where(eq(users.email, "google-only-change-pw@example.com"));

    const res = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Cookie", cookie)
      .send({ currentPassword: "anything", newPassword: "brandNewPassword456" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("This account doesn't have a password set.");
    expect(res.body.code).toBe("no_password_set");
  });
});

describe("POST /auth/google", () => {
  beforeEach(async () => {
    fakeMailer.sent = [];
    await truncateAllTables();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  function mockGooglePayload(payload: { email: string; email_verified: boolean; name?: string }) {
    const mockClient = new OAuth2Client();
    (mockClient.verifyIdToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      getPayload: () => payload,
    });
    (OAuth2Client as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return mockClient;
    });
  }

  it("creates a new user when the Google email doesn't exist yet", async () => {
    mockGooglePayload({ email: "google-new@example.com", email_verified: true, name: "Google User" });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      email: "google-new@example.com",
      name: "Google User",
      emailVerified: true,
      authProvider: "google",
    });
    expect(res.headers["set-cookie"]?.[0]).toContain("lendly_session=");
  });

  it("logs into an existing VERIFIED account with the same email", async () => {
    const registerRes = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "already-verified@example.com", password: "password123" });
    const cookie = registerRes.headers["set-cookie"];
    // Manually verify via the DB directly for test setup speed (bypassing the email-token flow)
    await testDb.update(users).set({ emailVerified: true }).where(eq(users.email, "already-verified@example.com"));

    mockGooglePayload({ email: "already-verified@example.com", email_verified: true });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("already-verified@example.com");
    // The account kept its original password-based provider — logging in
    // via Google once must not silently strip its ability to change password.
    expect(res.body.user.authProvider).toBe("local");
  });

  it("rejects when an existing account with that email is NOT verified (prevents account takeover)", async () => {
    await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/register")
      .send({ email: "unverified@example.com", password: "password123" });
    // Deliberately not verifying it — simulates an attacker pre-registering a victim's email.

    mockGooglePayload({ email: "unverified@example.com", email_verified: true });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(409);
  });

  it("rejects an invalid Google token with 401", async () => {
    const mockClient = new OAuth2Client();
    (mockClient.verifyIdToken as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("invalid token"));
    (OAuth2Client as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return mockClient;
    });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "garbage" });

    expect(res.status).toBe(401);
  });

  it("answers 503 (not 'Invalid Google token') when Google can't be reached", async () => {
    const mockClient = new OAuth2Client();
    (mockClient.getFederatedSignonCertsAsync as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("getaddrinfo ENOTFOUND www.googleapis.com"),
    );
    (OAuth2Client as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return mockClient;
    });
    vi.spyOn(console, "error").mockImplementationOnce(() => {});

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: "Google sign-in is unavailable. Try again shortly.",
      code: "google_unavailable",
    });
    expect(mockClient.verifyIdToken).not.toHaveBeenCalled();
  });

  it("rejects a Google token whose email_verified claim is false, even for a brand-new email (prevents account takeover)", async () => {
    mockGooglePayload({ email: "unverified-claim@example.com", email_verified: false });

    const res = await request(
      createApp({
        db: testDb,
        mailer: fakeMailer,
        emailRateLimiter: passthroughRateLimiter,
        loginRateLimiter: passthroughRateLimiter,
      }),
    )
      .post("/api/v1/auth/google")
      .send({ idToken: "fake-google-id-token" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid Google token");

    const [row] = await testDb.select().from(users).where(eq(users.email, "unverified-claim@example.com"));
    expect(row).toBeUndefined();
  });
});
