import { describe, it, expect, vi } from "vitest";

// createDefaultPacketProvider returns FakePacketProvider under
// NODE_ENV=test, so env.js is mocked to reach the other branch.
const mockEnv = vi.hoisted(() => ({
  NODE_ENV: "production" as "development" | "test" | "production",
}));

vi.mock("../env.js", () => ({
  env: mockEnv,
}));

// Never connect: the provider only stores the db it is given.
vi.mock("../db/client.js", () => ({ db: {} }));

import { createDefaultPacketProvider } from "./default-packet-provider.js";
import { FakePacketProvider } from "./fake-packet-provider.js";
import { MockPacketProvider } from "./mock-packet-provider.js";

describe("createDefaultPacketProvider", () => {
  it("returns a FakePacketProvider when NODE_ENV is test", () => {
    mockEnv.NODE_ENV = "test";
    const provider = createDefaultPacketProvider();

    expect(provider).toBeInstanceOf(FakePacketProvider);

    mockEnv.NODE_ENV = "production";
  });

  it("outside test it returns a MockPacketProvider", () => {
    mockEnv.NODE_ENV = "production";
    expect(createDefaultPacketProvider()).toBeInstanceOf(MockPacketProvider);

    mockEnv.NODE_ENV = "development";
    expect(createDefaultPacketProvider()).toBeInstanceOf(MockPacketProvider);
  });
});
