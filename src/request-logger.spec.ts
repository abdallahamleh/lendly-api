import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { requestLogger } from "./request-logger.js";

describe("requestLogger", () => {
  it("logs one line per request: method, path without the query string, status and duration", async () => {
    const lines: string[] = [];
    const app = express();
    app.use(requestLogger((line) => lines.push(line)));
    app.get("/ping", (_req, res) => {
      res.status(201).json({ ok: true });
    });

    await request(app).get("/ping?token=secret");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^GET \/ping 201 \d+(\.\d)?ms$/);
    expect(lines[0]).not.toContain("secret");
  });
});
