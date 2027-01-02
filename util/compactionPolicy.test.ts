import { ChatMessage } from "../index.js";
import {
  countMessagesSinceSummary,
  resolveAutoCompactSettings,
  effectiveContextPercentage,
  shouldAutoCompact,
  summarizeOldToolOutputs,
  summarizeToolOutputText,
} from "../internal/util/compactionPolicy";

describe("resolveAutoCompactSettings", () => {
  it("defaults to enabled at 80%", () => {
    expect(resolveAutoCompactSettings(undefined)).toEqual({
      enabled: true,
      thresholdPercent: 80,
      threshold: 0.8,
    });
  });

  it("clamps threshold percent to 50-95 and honours disable", () => {
    expect(
      resolveAutoCompactSettings({ autoCompactThresholdPercent: 10 })
        .thresholdPercent,
    ).toBe(50);
    expect(
      resolveAutoCompactSettings({ autoCompactThresholdPercent: 99 })
        .thresholdPercent,
    ).toBe(95);
    expect(
      resolveAutoCompactSettings({ autoCompactEnabled: false }).enabled,
    ).toBe(false);
  });
});

describe("shouldAutoCompact", () => {
  const settings = resolveAutoCompactSettings(undefined);
  it("compacts at/above threshold with enough new history", () => {
    expect(
      shouldAutoCompact({
        contextPercentage: 0.8,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(true);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.79,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(false);
  });

  it("does not re-compact right after a summary or when disabled", () => {
    expect(
      shouldAutoCompact({
        contextPercentage: 0.99,
        settings,
        historyLength: 20,
        messagesSinceSummary: 1,
      }),
    ).toBe(true);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.99,
        settings: resolveAutoCompactSettings({ autoCompactEnabled: false }),
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(false);
    expect(
      shouldAutoCompact({
        contextPercentage: undefined,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(false);
    expect(
      shouldAutoCompact({
        contextPercentage: undefined,
        estimatedTokens: 32000,
        effectiveWindowTokens: 32768,
        settings,
        historyLength: 3,
        messagesSinceSummary: 1,
      }),
    ).toBe(true);
  });
});

describe("window change recompute", () => {
  it("recomputes against current window, stale stored percent ignored", () => {
    const settings = resolveAutoCompactSettings(undefined);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.1,
        usedTokens: 9000,
        currentWindow: 10000,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(true);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.99,
        usedTokens: 1000,
        currentWindow: 10000,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
      }),
    ).toBe(false);
    expect(
      effectiveContextPercentage({
        storedPercentage: 0.99,
        storedWindow: 8000,
        currentWindow: 32000,
      }),
    ).toBeUndefined();
  });
});

describe("countMessagesSinceSummary", () => {
  it("counts items after the latest summary", () => {
    expect(countMessagesSinceSummary([{}, {}, {}])).toBe(3);
    expect(
      countMessagesSinceSummary([{}, { conversationSummary: "s" }, {}, {}]),
    ).toBe(2);
  });
});

describe("summarizeToolOutputText", () => {
  it("leaves short output untouched", () => {
    expect(summarizeToolOutputText("hello\nworld")).toBe("hello\nworld");
  });

  it("keeps head and tail, marks omission, shrinks long output", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i} xxxxxxxx`);
    const text = lines.join("\n");
    const out = summarizeToolOutputText(text, 1200);
    expect(out.length).toBeLessThan(text.length);
    expect(out).toContain("line 0");
    expect(out).toContain("line 499");
    expect(out).toContain("older tool output summarized");
    expect(out).not.toContain("line 250");
  });

  it("handles few very long lines", () => {
    const text = "a".repeat(5000) + "\n" + "b".repeat(5000);
    const out = summarizeToolOutputText(text, 1200);
    expect(out.length).toBeLessThan(1600);
    expect(out).toContain("summarized");
  });
});

describe("summarizeOldToolOutputs", () => {
  const tool = (id: string, chars: number): ChatMessage => ({
    role: "tool",
    content: `${id} ` + "x".repeat(chars),
    toolCallId: id,
  });

  it("summarizes only older tool outputs, keeps recent verbatim, does not mutate input", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      tool("old", 5000),
      tool("mid", 5000),
      tool("recent1", 5000),
      tool("recent2", 5000),
    ];
    const result = summarizeOldToolOutputs(messages, {
      keepRecent: 2,
      maxChars: 1200,
    });
    expect(result.summarizedCount).toBe(2);
    expect(result.summarizedChars).toBeLessThan(result.originalChars);
    const contents = result.messages.map((m) => m.content as string);
    expect(contents[1]).toContain("summarized");
    expect(contents[3]).toBe(messages[3].content);
    expect(contents[4]).toBe(messages[4].content);
    // input untouched (history keeps originals)
    expect((messages[1].content as string).length).toBeGreaterThan(5000);
  });

  it("preserves context-required and verified evidence outputs", () => {
    const evidence = {
      ...tool("evidence", 5000),
      metadata: { contextRequired: true },
    } as ChatMessage;
    const verified = {
      role: "tool",
      content: "verified evidence " + "y".repeat(5000),
      toolCallId: "verified",
    } as ChatMessage;
    const result = summarizeOldToolOutputs(
      [
        evidence,
        verified,
        tool("a", 5000),
        tool("b", 5000),
        tool("c", 5000),
        tool("d", 5000),
      ],
      { keepRecent: 2, maxChars: 1200 },
    );
    expect(result.messages[0]).toBe(evidence);
    expect(result.messages[1]).toBe(verified);
  });

  it("is a no-op when there are few tool outputs", () => {
    const messages = [tool("a", 5000)];
    const result = summarizeOldToolOutputs(messages);
    expect(result.summarizedCount).toBe(0);
    expect(result.messages[0]).toBe(messages[0]);
  });
});

describe("#133 auto-compact estimate and evidence budget", () => {
  const settings = resolveAutoCompactSettings(undefined);
  it("current estimate wins over stale stored percentage", () => {
    expect(
      shouldAutoCompact({
        contextPercentage: 0.1,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
        estimatedTokens: 9500,
        effectiveWindowTokens: 10000,
      }),
    ).toBe(true);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.99,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
        estimatedTokens: 1000,
        effectiveWindowTokens: 10000,
      }),
    ).toBe(false);
  });
  it("invalid estimates never compact and fall back to stored percentage", () => {
    expect(
      shouldAutoCompact({
        contextPercentage: undefined,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
        estimatedTokens: Number.NaN,
        effectiveWindowTokens: 10000,
      }),
    ).toBe(false);
    expect(
      shouldAutoCompact({
        contextPercentage: undefined,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
        estimatedTokens: -5,
        effectiveWindowTokens: 10000,
      }),
    ).toBe(false);
    expect(
      shouldAutoCompact({
        contextPercentage: 0.9,
        settings,
        historyLength: 20,
        messagesSinceSummary: 20,
        estimatedTokens: Number.NaN,
        effectiveWindowTokens: 10000,
      }),
    ).toBe(true);
  });
  it("summarized tool output fits the explicit char and token budget", () => {
    const text = Array.from(
      { length: 200 },
      (_, i) => `line ${i} ${"x".repeat(40)}`,
    ).join("\n");
    for (const maxChars of [300, 600, 1200]) {
      const out = summarizeToolOutputText(text, maxChars);
      expect(out.length).toBeLessThanOrEqual(maxChars);
      expect(out).toContain("re-expand");
    }
    const messages = Array.from({ length: 6 }, (_, i) => ({
      role: "tool",
      content: text,
      toolCallId: `t${i}`,
    })) as ChatMessage[];
    const result = summarizeOldToolOutputs(messages, { maxTokens: 75 });
    for (const m of result.messages)
      expect((m.content as string).length).toBeLessThanOrEqual(300);
  });
});
