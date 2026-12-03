import { describe, it, expect } from "vitest";
import { toMinorUnits } from "./money.js";

describe("toMinorUnits", () => {
  it("multiplies CZK by 100", () => expect(toMinorUnits(300)).toBe(30000));
});
