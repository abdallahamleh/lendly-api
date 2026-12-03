import { SignJWT, jwtVerify } from "jose";
import { parseCookie, type SerializeOptions } from "cookie";
import type { Request } from "express";
import { env } from "../env.js";

export const SESSION_COOKIE_NAME = "lendly_session";
const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7; // 7 days

const secret = new TextEncoder().encode(env.JWT_SECRET);

export interface SessionPayload {
  userId: string;
  // The user's passwordChangedAt (ISO) when the token was issued; null if never set.
  passwordChangedAt: string | null;
}

// A token issued before the latest password change or reset is no longer valid.
export function isSessionStale(session: SessionPayload, passwordChangedAt: Date | null): boolean {
  return session.passwordChangedAt !== (passwordChangedAt ? passwordChangedAt.toISOString() : null);
}

export async function createSessionToken(userId: string, passwordChangedAt: Date | null = null): Promise<string> {
  return new SignJWT({ sub: userId, pwc: passwordChangedAt ? passwordChangedAt.toISOString() : null })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION_SECONDS}s`)
    .sign(secret);
}

export async function verifySessionPayload(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secret);
    if (typeof payload.sub !== "string") return null;
    return {
      userId: payload.sub,
      passwordChangedAt: typeof payload.pwc === "string" ? payload.pwc : null,
    };
  } catch {
    return null;
  }
}

export function getSessionCookieOptions(): SerializeOptions {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    // res.cookie() takes maxAge in milliseconds.
    maxAge: SESSION_DURATION_SECONDS * 1000,
  };
}

function getTokenFromRequest(req: Request): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const cookies = parseCookie(cookieHeader);
  return cookies[SESSION_COOKIE_NAME] ?? null;
}

export async function getSessionPayload(req: Request): Promise<SessionPayload | null> {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  return verifySessionPayload(token);
}
