import { Router, type RequestHandler } from "express";
import { eq, and, isNull, gt } from "drizzle-orm";
import { z } from "zod";
import { OAuth2Client } from "google-auth-library";
import type { db as dbType } from "../db/client.js";
import { users, tokens } from "../db/schema.js";
import { toPublicUser } from "../users/public-user.js";
import { validateBody, googleUnavailable } from "../http.js";
import { hashPassword, verifyPassword } from "./password.js";
import { generateToken, hashToken, EMAIL_VERIFY_TOKEN_TTL_MS, PASSWORD_RESET_TOKEN_TTL_MS } from "./tokens.js";
import {
  createSessionToken,
  getSessionCookieOptions,
  getSessionPayload,
  isSessionStale,
  SESSION_COOKIE_NAME,
} from "./session.js";
import {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendWelcomeEmail,
  fireAndForget,
  type Mailer,
} from "../mail/mailer.js";
import { requireAuth, type AuthedRequest } from "./require-auth.js";
import { env } from "../env.js";

// A fixed hash to verify against when there's no user or password, so /login
// takes the same time whether or not the account exists.
const DUMMY_HASH = await hashPassword("dummy-password-for-timing-safety");

function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

const registerSchema = z.object({
  email: z.email(),
  password: z.string().min(8),
});

// Only sent once the credentials (or the Google token) checked out.
const ACCOUNT_BLOCKED = { code: "account_blocked", error: "This account is blocked. Contact Lendly support." };

const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

const verifyEmailSchema = z.object({
  token: z.string().min(1),
});

const forgotPasswordSchema = z.object({
  email: z.email(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8),
});

const googleSchema = z.object({
  idToken: z.string().min(1),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

export function createAuthRouter(
  db: typeof dbType,
  mailer: Mailer,
  limiters: { login: RequestHandler; email: RequestHandler },
): Router {
  const router = Router();

  // Issues a fresh email-verification link and emails it.
  async function sendNewVerificationLink(user: { id: string; email: string }): Promise<void> {
    const { raw, hash } = generateToken();
    await db.insert(tokens).values({
      userId: user.id,
      tokenHash: hash,
      type: "email_verify",
      expiresAt: new Date(Date.now() + EMAIL_VERIFY_TOKEN_TTL_MS),
    });
    fireAndForget(sendVerificationEmail(mailer, user.email, raw), "verification");
  }

  router.post("/register", limiters.email, validateBody(registerSchema), async (req, res) => {
    const { email: rawEmail, password } = req.body as z.infer<typeof registerSchema>;
    const email = normalizeEmail(rawEmail);

    const [existing] = await db.select().from(users).where(eq(users.email, email));
    if (existing) {
      res.status(409).json({ error: "Email already in use" });
      return;
    }

    const passwordHash = await hashPassword(password);
    const [user] = await db
      .insert(users)
      .values({ email, passwordHash, name: null, emailVerified: false, authProvider: "local" })
      .returning();

    await sendNewVerificationLink(user);

    const sessionToken = await createSessionToken(user.id, user.passwordChangedAt);
    res.cookie(SESSION_COOKIE_NAME, sessionToken, getSessionCookieOptions());

    res.status(201).json({ user: toPublicUser(user) });
  });

  router.post("/login", limiters.login, validateBody(loginSchema), async (req, res) => {
    const { email: rawEmail, password } = req.body as z.infer<typeof loginSchema>;
    const email = normalizeEmail(rawEmail);

    const [user] = await db.select().from(users).where(eq(users.email, email));
    // Always verify (against the dummy hash if needed): uniform timing.
    const passwordValid = await verifyPassword(user?.passwordHash ?? DUMMY_HASH, password);
    if (!user || !user.passwordHash || !passwordValid) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }
    if (user.blockedAt) {
      res.status(403).json(ACCOUNT_BLOCKED);
      return;
    }

    const sessionToken = await createSessionToken(user.id, user.passwordChangedAt);
    res.cookie(SESSION_COOKIE_NAME, sessionToken, getSessionCookieOptions());

    res.status(200).json({ user: toPublicUser(user) });
  });

  router.get("/me", async (req, res) => {
    const session = await getSessionPayload(req);
    if (!session) {
      res.status(200).json(null);
      return;
    }

    const [user] = await db.select().from(users).where(eq(users.id, session.userId));
    if (!user) {
      res.status(200).json(null);
      return;
    }
    // A blocked user or a session from before a password change: signed out.
    if (user.blockedAt || isSessionStale(session, user.passwordChangedAt)) {
      res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
      res.status(200).json(null);
      return;
    }

    res.status(200).json(toPublicUser(user));
  });

  router.post("/logout", (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    res.status(200).json({});
  });

  router.post("/verify-email", validateBody(verifyEmailSchema), async (req, res) => {
    const { token } = req.body as z.infer<typeof verifyEmailSchema>;
    const tokenHash = hashToken(token);

    const [tokenRow] = await db
      .select()
      .from(tokens)
      .where(
        and(
          eq(tokens.tokenHash, tokenHash),
          eq(tokens.type, "email_verify"),
          isNull(tokens.usedAt),
          gt(tokens.expiresAt, new Date()),
        ),
      );

    if (!tokenRow) {
      res.status(400).json({ error: "This verification link is invalid or has expired." });
      return;
    }

    const [verifiedUser] = await db
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.id, tokenRow.userId))
      .returning();
    await db.update(tokens).set({ usedAt: new Date() }).where(eq(tokens.id, tokenRow.id));

    if (verifiedUser) {
      fireAndForget(sendWelcomeEmail(mailer, verifiedUser.email, verifiedUser.name), "welcome");
    }

    res.status(200).json({ message: "Email verified." });
  });

  router.post("/resend-verification", requireAuth(db), limiters.email, async (req, res) => {
    const { userId } = req as AuthedRequest;

    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (user.emailVerified) {
      res.status(400).json({ error: "Your email is already verified." });
      return;
    }

    await db
      .update(tokens)
      .set({ usedAt: new Date() })
      .where(and(eq(tokens.userId, userId), eq(tokens.type, "email_verify"), isNull(tokens.usedAt)));
    await sendNewVerificationLink(user);

    res.status(200).json({ message: "Verification email sent." });
  });

  router.post("/forgot-password", limiters.email, validateBody(forgotPasswordSchema), async (req, res) => {
    const { email: rawEmail } = req.body as z.infer<typeof forgotPasswordSchema>;
    const email = normalizeEmail(rawEmail);

    const [user] = await db.select().from(users).where(eq(users.email, email));
    if (user) {
      const { raw, hash } = generateToken();
      await db.insert(tokens).values({
        userId: user.id,
        tokenHash: hash,
        type: "password_reset",
        expiresAt: new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS),
      });
      fireAndForget(sendPasswordResetEmail(mailer, user.email, raw), "password-reset");
    }
    // Same response whether or not the email exists.
    res.status(200).json({ message: "If an account exists for that email, we've sent a password reset link." });
  });

  router.post("/reset-password", limiters.login, validateBody(resetPasswordSchema), async (req, res) => {
    const { token, newPassword } = req.body as z.infer<typeof resetPasswordSchema>;
    const tokenHash = hashToken(token);
    const passwordHash = await hashPassword(newPassword);

    const reset = await db.transaction(async (tx) => {
      // Consuming the link (CAS on usedAt) is the check, so it works only once.
      const now = new Date();
      const [tokenRow] = await tx
        .update(tokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(tokens.tokenHash, tokenHash),
            eq(tokens.type, "password_reset"),
            isNull(tokens.usedAt),
            gt(tokens.expiresAt, now),
          ),
        )
        .returning();
      if (!tokenRow) return false;

      // Any other reset link the user still has stops working too.
      await tx
        .update(tokens)
        .set({ usedAt: now })
        .where(and(eq(tokens.userId, tokenRow.userId), eq(tokens.type, "password_reset"), isNull(tokens.usedAt)));
      await tx
        .update(users)
        // A completed reset proves control of the inbox, so it verifies the email too.
        .set({ passwordHash, passwordChangedAt: now, emailVerified: true })
        .where(eq(users.id, tokenRow.userId));
      return true;
    });

    if (!reset) {
      res.status(400).json({ error: "This reset link is invalid or has expired." });
      return;
    }

    res.status(200).json({ message: "Password reset." });
  });

  const googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID);

  router.post("/google", limiters.login, validateBody(googleSchema), async (req, res) => {
    const { idToken } = req.body as z.infer<typeof googleSchema>;

    // Fetch Google's signing keys first (cached by the client), so Google being
    // unreachable isn't reported as a bad token.
    try {
      await googleClient.getFederatedSignonCertsAsync();
    } catch (err) {
      console.error("[auth] Could not reach Google to verify a sign-in:", err);
      googleUnavailable(res);
      return;
    }

    let payload: { email?: string; email_verified?: boolean; name?: string } | undefined;
    try {
      const ticket = await googleClient.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_ID });
      payload = ticket.getPayload();
    } catch {
      res.status(401).json({ error: "Invalid Google token" });
      return;
    }

    if (!payload?.email || payload.email_verified !== true) {
      // Google says this email isn't verified: never create or merge an account on that claim.
      res.status(401).json({ error: "Invalid Google token" });
      return;
    }

    const email = normalizeEmail(payload.email);

    const [existing] = await db.select().from(users).where(eq(users.email, email));

    let user: typeof existing;
    if (existing) {
      if (existing.blockedAt) {
        res.status(403).json(ACCOUNT_BLOCKED);
        return;
      }
      if (!existing.emailVerified) {
        // Never merge into an unverified account (account takeover).
        res.status(409).json({
          error: "An account with this email already exists but hasn't been verified yet.",
        });
        return;
      }
      user = existing;
    } else {
      [user] = await db
        .insert(users)
        .values({
          email,
          passwordHash: null,
          name: payload.name ?? null,
          emailVerified: true, // trust Google's own verification
          authProvider: "google",
        })
        .returning();
    }

    const sessionToken = await createSessionToken(user.id, user.passwordChangedAt);
    res.cookie(SESSION_COOKIE_NAME, sessionToken, getSessionCookieOptions());

    res.status(200).json({ user: toPublicUser(user) });
  });

  router.post(
    "/change-password",
    requireAuth(db),
    limiters.login,
    validateBody(changePasswordSchema),
    async (req, res) => {
      const { currentPassword, newPassword } = req.body as z.infer<typeof changePasswordSchema>;
      const { userId } = req as AuthedRequest;

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user.passwordHash) {
        res.status(400).json({ error: "This account doesn't have a password set.", code: "no_password_set" });
        return;
      }

      if (!(await verifyPassword(user.passwordHash, currentPassword))) {
        res.status(400).json({ error: "Current password is incorrect.", code: "current_password_incorrect" });
        return;
      }

      const passwordHash = await hashPassword(newPassword);
      const [updatedUser] = await db
        .update(users)
        .set({ passwordHash, passwordChangedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();

      // Other sessions end via requireAuth's passwordChangedAt check; reissue this one's cookie.
      const sessionToken = await createSessionToken(updatedUser.id, updatedUser.passwordChangedAt);
      res.cookie(SESSION_COOKIE_NAME, sessionToken, getSessionCookieOptions());

      res.status(200).json({ message: "Password changed." });
    },
  );

  return router;
}
