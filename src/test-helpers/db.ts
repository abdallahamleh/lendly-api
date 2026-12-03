import "dotenv/config";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../db/schema.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL is not set — copy it from .env.example into .env before running tests.");
}

const testSql = postgres(testDatabaseUrl);
export const testDb = drizzle(testSql, { schema });

export async function truncateAllTables(): Promise<void> {
  await testSql`TRUNCATE TABLE tokens, users, items, item_photos, stripe_events RESTART IDENTITY CASCADE`;
}

export async function closeTestDb(): Promise<void> {
  await testSql.end();
}
