import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";

/** Postgres rejects NUL bytes in text (22021 -> 500); refuse them as a 400 instead. */
export const noNul = (s: string): boolean => !s.includes("\u0000");
export const NO_NUL_MESSAGE = "Invalid characters";

// So a search for "%" or "_" matches those characters literally.
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function validateBody(schema: ZodType) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({
        error: "Invalid request body",
        details: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }
    req.body = result.data;
    next();
  };
}

export function packetaUnavailable(res: Response): void {
  res.status(503).json({ error: "Packeta is unavailable. Try again shortly.", code: "packeta_unavailable" });
}

export function paymentProviderUnavailable(res: Response): void {
  res
    .status(503)
    .json({ error: "The payment provider is unavailable. Try again shortly.", code: "payment_provider_unavailable" });
}

export function photoStorageUnavailable(res: Response): void {
  res
    .status(503)
    .json({ error: "Photo storage is unavailable. Try again shortly.", code: "photo_storage_unavailable" });
}

export function googleUnavailable(res: Response): void {
  res.status(503).json({ error: "Google sign-in is unavailable. Try again shortly.", code: "google_unavailable" });
}
