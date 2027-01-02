import { describe, expect, it } from "vitest";

import { effectiveContextLength, resolveContextWindow } from "./window";

describe("context window", () => {
  it("effective window is the smaller of configured and per-slot capacity", () => {
    expect(effectiveContextLength(65536, 32768)).toBe(32768);
    expect(effectiveContextLength(undefined, 32768)).toBe(32768);
    expect(effectiveContextLength(65536, undefined)).toBe(65536);
    expect(effectiveContextLength(undefined, undefined)).toBeUndefined();
  });

  it("trained max caps effective and is reported separately", () => {
    expect(
      resolveContextWindow({ configured: 131072, trained: 65536 }),
    ).toEqual({ effective: 65536, trained: 65536 });
  });

  it("explicit override wins over configured", () => {
    expect(
      resolveContextWindow({ configured: 8192, override: 32768 }).effective,
    ).toBe(32768);
  });
});
