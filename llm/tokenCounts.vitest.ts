import { describe, expect, it } from "vitest";

import { resolveTokenCounts } from "./tokenCounts";

describe("resolveTokenCounts", () => {
  it("provider usage wins over local recount", () => {
    const counts = resolveTokenCounts(
      "a long prompt",
      "a reply",
      undefined,
      { promptTokens: 52, completionTokens: 41 },
      () => 999,
    );
    expect(counts.promptTokens).toBe(52);
    expect(counts.generatedTokens).toBe(41);
  });
  it("falls back to local count without provider usage", () => {
    const counts = resolveTokenCounts("abc", "de", undefined, undefined, (t) => t.length);
    expect(counts).toEqual({ promptTokens: 3, generatedTokens: 2, thinkingTokens: 0 });
  });
});
