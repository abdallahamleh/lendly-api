import { randomBytes, createHash } from "node:crypto";

export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function generateToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString("hex");
  return { raw, hash: hashToken(raw) };
}

// How long an emailed link stays valid.
export const EMAIL_VERIFY_TOKEN_TTL_MS = 24 * 3600_000;
export const PASSWORD_RESET_TOKEN_TTL_MS = 3600_000;
