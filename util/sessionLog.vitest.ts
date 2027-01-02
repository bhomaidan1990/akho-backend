import * as fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  appendSessionLog,
  getSessionLogPath,
  mergeLogLines,
  readSessionLogTail,
} from "./sessionLog";

describe("sessionLog", () => {
  it("populates the session debug log with redacted bounded detail", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const event = `decomposition.test.${Date.now()}`;
    const line = appendSessionLog(
      event,
      { workersStarted: 3, budgets: [32768, 32768, 32768] },
      "session-1",
    );
    expect(line).toContain(event);
    expect(fs.existsSync(getSessionLogPath())).toBe(true);
    expect(readSessionLogTail()).toContain(event);
    expect(readSessionLogTail()).toContain("32768");
    spy.mockRestore();
  });

  it("dedupes JSON log lines regardless of key order", () => {
    const merged = mergeLogLines([[
      JSON.stringify({ ts: "2027-01-01T10:00:00.000Z", event: "fleet.probe", detail: { machine: "Local", models: 2 } }),
      JSON.stringify({ detail: { models: 2, machine: "Local" }, event: "fleet.probe", ts: "2027-01-01T10:00:05.000Z" }),
    ]]);
    expect(merged.split(String.fromCharCode(10))).toHaveLength(1);
    expect(merged).toContain("repeatCount");
  });

  it("summarizes tool lists and budgets instead of logging them in full", () => {
    const tools = Array.from({ length: 32 }, (_, i) => `tool_${i}`);
    const line = appendSessionLog(
      `decomposition.test.summary.${Date.now()}`,
      {
        activeTools: tools,
        advertisedTools: tools,
        budgets: [
          { id: "a", contextTokens: 32768, capabilities: ["ls"] },
          { id: "b", contextTokens: 32768, capabilities: ["ls"] },
          { id: "c", contextTokens: 65536, capabilities: ["ls"] },
        ],
        note: "api_key=supersecretvalue",
      },
      "session-2",
    );
    const parsed = JSON.parse(line);
    expect(parsed.detail.activeToolCount).toBe(32);
    expect(parsed.detail.activeToolsHash).toMatch(/^[0-9a-f]{12}$/);
    expect(parsed.detail.advertisedToolCount).toBe(32);
    expect(parsed.detail.advertisedToolsHash).toBe(
      parsed.detail.activeToolsHash,
    );
    expect(parsed.detail.activeTools).toBeUndefined();
    expect(parsed.detail.advertisedTools).toBeUndefined();
    expect(line).not.toContain("tool_31");
    expect(parsed.detail.budgetCount).toBe(3);
    expect(parsed.detail.contextTokens).toEqual([32768, 65536]);
    expect(parsed.detail.budgets).toBeUndefined();
    expect(line).not.toContain("supersecretvalue");
  });

  it("bounds a huge detail to one valid JSON line", () => {
    const line = appendSessionLog(
      `decomposition.test.huge.${Date.now()}`,
      {
        subtasks: Array.from({ length: 32 }, (_, i) => ({
          id: `task-${i}`,
          text: "x".repeat(1000),
        })),
      },
      "session-3",
    );
    expect(line.length).toBeLessThanOrEqual(2048);
    expect(() => JSON.parse(line)).not.toThrow();
  });

  it("merges sources chronologically and collapses adjacent repeats", () => {
    const merged = mergeLogLines([
      [
        "2027-01-01T10:00:03.000Z INFO [Backend] third",
        "2027-01-01T10:00:01.000Z INFO [Backend] ssh status served hosts=1 a:disconnected:0",
      ],
      [
        "2027-01-01T10:00:02.000Z INFO [Backend] ssh status served hosts=1 a:disconnected:0",
        "2027-01-01T10:00:01.000Z INFO [Backend] ssh status served hosts=1 a:disconnected:0",
      ],
      [
        JSON.stringify({
          ts: "2027-01-01T10:00:00.000Z",
          event: "decomposition.auto.gate",
          detail: { allowed: true },
        }),
        JSON.stringify({
          ts: "2027-01-01T10:00:04.000Z",
          event: "decomposition.auto.gate",
          detail: { allowed: true },
        }),
      ],
    ]);
    const lines = merged.split("\n");
    expect(lines[0]).toContain("decomposition.auto.gate");
    expect(lines[1]).toContain("ssh status served");
    expect(lines[1]).toContain("repeated 3 times");
    expect(lines[1]).toContain("first 2027-01-01T10:00:01.000Z");
    expect(lines[1]).toContain("last 2027-01-01T10:00:02.000Z");
    expect(lines[2]).toContain("third");
    const gate = JSON.parse(lines[0]);
    expect(gate.repeatCount).toBe(2);
    expect(gate.firstTs).toBe("2027-01-01T10:00:00.000Z");
    expect(gate.lastTs).toBe("2027-01-01T10:00:04.000Z");
    expect(merged.match(/ssh status served/g)).toHaveLength(1);
    expect(merged.match(/decomposition\.auto\.gate/g)).toHaveLength(1);
  });

  it("collapses identical errors across sessions with count and session count", () => {
    const record = (ts: string, sessionId: string) =>
      JSON.stringify({
        ts,
        event: "decomposition.plan.invalid",
        sessionId,
        detail: {
          subtasks: 1,
          errors: ["plan needs at least 2 subtasks"],
        },
      });
    const merged = mergeLogLines([
      [
        record("2027-01-01T19:49:00.000Z", "s1"),
        "2027-01-01T19:50:00.000Z INFO [Backend] other",
        record("2027-01-01T19:51:49.000Z", "s2"),
        record("2027-01-01T19:51:53.000Z", "s3"),
      ],
    ]);
    const lines = merged.split("\n");
    expect(lines).toHaveLength(2);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.event).toBe("decomposition.plan.invalid");
    expect(parsed.repeatCount).toBe(3);
    expect(parsed.sessionCount).toBe(3);
    expect(parsed.firstTs).toBe("2027-01-01T19:49:00.000Z");
    expect(parsed.lastTs).toBe("2027-01-01T19:51:53.000Z");
    expect(lines[1]).toContain("other");
  });

  it("collapses adjacent identical JSON records with count and bounds", () => {
    const record = (ts: string) =>
      JSON.stringify({ ts, event: "ssh.poll", detail: { ok: true } });
    const merged = mergeLogLines([
      [
        record("2027-01-01T10:00:00.000Z"),
        record("2027-01-01T10:00:05.000Z"),
        `2027-01-01T10:00:06.000Z INFO [Backend] token=supersecretvalue ${"y".repeat(5000)}`,
      ],
    ]);
    const lines = merged.split("\n");
    const first = JSON.parse(lines[0]);
    expect(first.repeatCount).toBe(2);
    expect(first.firstTs).toBe("2027-01-01T10:00:00.000Z");
    expect(first.lastTs).toBe("2027-01-01T10:00:05.000Z");
    expect(lines[1].length).toBeLessThanOrEqual(2048);
    expect(merged).not.toContain("supersecretvalue");
  });

  it("bounds total merged lines and characters keeping the newest", () => {
    const many = Array.from(
      { length: 900 },
      (_, i) =>
        `2027-01-01T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z INFO [Backend] line-${i} ${"z".repeat(400)}`,
    );
    const merged = mergeLogLines([many]);
    expect(merged.split("\n").length).toBeLessThanOrEqual(500);
    expect(merged.length).toBeLessThanOrEqual(262144);
    expect(merged).toContain("line-899");
    expect(merged).not.toContain("line-0 ");
  });
});
