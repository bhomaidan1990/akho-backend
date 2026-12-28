import { describe, expect, it } from "vitest";

import {
  couldBeToolMarker,
  parseXmlToolCalls,
  splitCompleteToolBuffer,
} from "./parseXmlToolCalls";

describe("parseXmlToolCalls", () => {
  it("parses function form tool calls", () => {
    const parsed = parseXmlToolCalls(
      "<tool_call><function=terminal_session><parameter=action>run</parameter><parameter=command>ls</parameter></function></tool_call>",
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]!.function!.name).toBe("terminal_session");
    expect(JSON.parse(parsed.toolCalls[0]!.function!.arguments!)).toEqual({
      action: "run",
      command: "ls",
    });
  });

  it("parses JSON form tool calls and preserves prose", () => {
    const parsed = parseXmlToolCalls(
      'Working. <tool_call>{"name":"read_file","arguments":{"filepath":"a.ts"}}</tool_call>',
    );
    expect(parsed.text).toBe("Working.");
    expect(parsed.toolCalls[0]!.function!.name).toBe("read_file");
  });

  it("fails closed on malformed tool call blocks", () => {
    const parsed = parseXmlToolCalls("<tool_call>not json</tool_call>");
    expect(parsed.toolCalls).toHaveLength(0);
    expect(parsed.text).toContain("malformed tool call");
    expect(parsed.transformed).toBe(true);
  });

  it("does not execute markers inside code fences", () => {
    const parsed = parseXmlToolCalls(
      "```\n<tool_call><function=read_file></function></tool_call>\n```",
    );
    expect(parsed.toolCalls).toHaveLength(0);
  });

  it("detects streaming tool markers", () => {
    expect(couldBeToolMarker("<tool_ca")).toBe(true);
    expect(couldBeToolMarker("plain text")).toBe(false);
    expect(
      splitCompleteToolBuffer("<tool_call>{}</tool_call><tool_ca"),
    ).toEqual({ complete: "<tool_call>{}</tool_call>", remainder: "<tool_ca" });
  });
});
