import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import type { Request, Response } from "express";
import { validateBody } from "./http.js";

function fakeRes() {
  const res = {} as Response;
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("validateBody", () => {
  const schema = z.object({ email: z.string().email() });

  it("calls next() and replaces req.body with the parsed value on success", () => {
    const req = { body: { email: "a@b.com", extra: "ignored" } } as Request;
    const res = fakeRes();
    const next = vi.fn();

    validateBody(schema)(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(req.body).toEqual({ email: "a@b.com" });
  });

  it("responds 400 and does not call next() on invalid input", () => {
    const req = { body: { email: "not-an-email" } } as Request;
    const res = fakeRes();
    const next = vi.fn();

    validateBody(schema)(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: "Invalid request body" }));
  });
});
