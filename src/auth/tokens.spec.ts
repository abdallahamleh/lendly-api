import { describe, it, expect } from "vitest";
import { generateToken, hashToken } from "./tokens.js";

describe("generateToken", () => {
  it("returns a raw token and its hash, and the hash matches hashToken(raw)", () => {
    const { raw, hash } = generateToken();
    expect(raw).toHaveLength(64); // 32 bytes, hex-encoded
    expect(hashToken(raw)).toBe(hash);
  });

  it("generates a different raw token each time", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a.raw).not.toBe(b.raw);
  });
});

describe("hashToken", () => {
  it("is deterministic for the same input", () => {
    expect(hashToken("abc")).toBe(hashToken("abc"));
  });

  it("produces different hashes for different inputs", () => {
    expect(hashToken("abc")).not.toBe(hashToken("xyz"));
  });
});
