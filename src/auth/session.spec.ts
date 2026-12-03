import { describe, it, expect } from "vitest";
import type { Request } from "express";
import { SESSION_COOKIE_NAME, createSessionToken, verifySessionPayload, getSessionPayload } from "./session.js";

function fakeRequest(cookieHeader: string | undefined): Request {
  return { headers: { cookie: cookieHeader } } as Request;
}

describe("createSessionToken / verifySessionPayload", () => {
  it("round-trips a userId", async () => {
    const token = await createSessionToken("user-123");
    expect((await verifySessionPayload(token))?.userId).toBe("user-123");
  });

  it("returns null for a garbage token", async () => {
    expect(await verifySessionPayload("not-a-real-token")).toBeNull();
  });
});

describe("getSessionPayload", () => {
  it("returns the userId when a valid session cookie is present", async () => {
    const token = await createSessionToken("user-456");
    const req = fakeRequest(`${SESSION_COOKIE_NAME}=${token}`);
    expect((await getSessionPayload(req))?.userId).toBe("user-456");
  });

  it("returns null when no cookie header is present", async () => {
    expect(await getSessionPayload(fakeRequest(undefined))).toBeNull();
  });

  it("returns null when the cookie header has no session cookie in it", async () => {
    expect(await getSessionPayload(fakeRequest("other_cookie=value"))).toBeNull();
  });

  it("returns null when the session cookie value is invalid", async () => {
    expect(await getSessionPayload(fakeRequest(`${SESSION_COOKIE_NAME}=garbage`))).toBeNull();
  });
});
