import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sql } from "./client.js";

// Applies any pending drizzle/ migrations, then exits. Run on each deploy
// (`npm run migrate`). The folder is resolved from this file, so it works
// from src/db (tsx) and dist/db alike, whatever the cwd.
const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

await migrate(db, { migrationsFolder });
console.log("[migrate] up to date");
await sql.end({ timeout: 5 });
