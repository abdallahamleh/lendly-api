import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { env } from "../env.js";
import * as schema from "./schema.js";

export const sql = postgres(env.DATABASE_URL, { max: 10 });
export const db = drizzle(sql, { schema });

// Postgres unique_violation (23505). Drizzle may wrap the driver error, so
// the code sits on err.cause or on err itself.
export function isUniqueViolation(err: unknown): boolean {
  return (
    ((err as { code?: string; cause?: { code?: string } })?.cause?.code ?? (err as { code?: string })?.code) === "23505"
  );
}
