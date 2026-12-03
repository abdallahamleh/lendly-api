import { createApp } from "./app.js";
import { env } from "./env.js";
import { db, sql } from "./db/client.js";
import { createDefaultMailer } from "./mail/mailer.js";
import { createDefaultPaymentProvider } from "./payments/default-payment-provider.js";
import { createDefaultPacketProvider } from "./packeta/default-packet-provider.js";
import { startSweeper } from "./jobs/sweeper.js";

const mailer = createDefaultMailer();
const paymentProvider = createDefaultPaymentProvider();
const packetProvider = createDefaultPacketProvider(db);
const app = createApp({ db, mailer, paymentProvider, packetProvider });
const stopSweeper = startSweeper({ db, provider: paymentProvider, mailer, packetProvider });

const server = app.listen(env.PORT, "0.0.0.0", () => {
  console.log(`lendly-api listening on http://0.0.0.0:${env.PORT}`);
});

// Stop accepting connections and let in-flight requests and the current sweep
// tick finish, then close the DB pool. Hard exit after 10 s if something hangs.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received`);
  setTimeout(() => process.exit(1), 10_000).unref();
  try {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await stopSweeper();
    await sql.end({ timeout: 5 });
    process.exit(0);
  } catch (err) {
    console.error("[shutdown] failed:", err);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
