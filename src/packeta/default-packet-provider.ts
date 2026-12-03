import { db as defaultDb } from "../db/client.js";
import { env } from "../env.js";
import { FakePacketProvider } from "./fake-packet-provider.js";
import { MockPacketProvider } from "./mock-packet-provider.js";
import type { PacketProvider } from "./packet-provider.js";

// Tests use the in-memory fake; everywhere else runs on the database-backed mock.
export function createDefaultPacketProvider(db: typeof defaultDb = defaultDb): PacketProvider {
  if (env.NODE_ENV === "test") return new FakePacketProvider();
  return new MockPacketProvider(db);
}
