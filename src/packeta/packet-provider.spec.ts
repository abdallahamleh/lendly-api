import { describe, it, expect } from "vitest";
import {
  isInNetwork,
  PACKET_STATUS_IN_NETWORK,
  PACKET_STATUS_DELIVERED,
  PACKET_STATUS_CANCELLED,
  PACKET_STATUS_UNKNOWN,
} from "./packet-provider.js";

// Status codes: Packeta's packetStatus (docs.packeta.com).
describe("isInNetwork", () => {
  it("is true at exactly status 2 (arrived at a Packeta branch)", () => {
    expect(isInNetwork(PACKET_STATUS_IN_NETWORK)).toBe(true);
  });

  it("is false before the sender has handed it to Packeta (status 1)", () => {
    expect(isInNetwork(1)).toBe(false);
  });

  it("is true for delivered (7) and for later statuses where the sender's drop-off still happened", () => {
    expect(isInNetwork(PACKET_STATUS_DELIVERED)).toBe(true);
    expect(isInNetwork(9)).toBe(true); // posted back
    expect(isInNetwork(10)).toBe(true); // returned to sender
    expect(isInNetwork(17)).toBe(true); // rejected by recipient
  });

  it("is false for cancelled (11) — the drop-off never actually completed", () => {
    expect(isInNetwork(PACKET_STATUS_CANCELLED)).toBe(false);
  });

  it("is false for unknown (999) — no confirmed state to act on", () => {
    expect(isInNetwork(PACKET_STATUS_UNKNOWN)).toBe(false);
  });
});
