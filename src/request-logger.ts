import type { RequestHandler } from "express";

// One line per request, written when the response finishes:
//   GET /api/v1/items 200 12.3ms
// The query string is left out on purpose (search terms, tokens).
export function requestLogger(log: (line: string) => void = console.log): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      log(`${req.method} ${req.originalUrl.split("?")[0]} ${res.statusCode} ${ms.toFixed(1)}ms`);
    });
    next();
  };
}
