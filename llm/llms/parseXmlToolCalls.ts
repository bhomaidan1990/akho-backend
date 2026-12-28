import { v4 as uuidv4 } from "uuid";

import { parseMistralToolCalls } from "../../internal/tools/systemMessageTools/mistralToolCalls";

function makeCall(name: string, args: Record<string, unknown>) {
  return {
    type: "function" as const,
    id: `tc_${uuidv4()}`,
    function: { name, arguments: JSON.stringify(args) },
  };
}

function invalidCall(message: string) {
  return makeCall("invalid_tool_call", {
    validationError: message.slice(0, 300),
  });
}

import { AssistantChatMessage } from "../../index.js";

type ToolCalls = NonNullable<AssistantChatMessage["toolCalls"]>;

/** True when a streaming chunk may be the start of a tool marker. */
export function couldBeToolMarker(text: string): boolean {
  if (/<\s*tool_call\b/i.test(text) || text.includes("[TOOL_CALLS]"))
    return true;
  const markers = ["<tool_call>", "[TOOL_CALLS]"];
  for (let len = 1; len <= text.length; len++) {
    const suffix = text.slice(-len);
    if (markers.some((m) => m.length > len && m.startsWith(suffix)))
      return true;
    if (len > 32) break;
  }
  return false;
}

export function splitCompleteToolBuffer(text: string): {
  complete: string;
  remainder: string;
} {
  const closer = /<\/\s*tool_call\s*>/gi;
  let lastEnd = -1;
  for (const m of text.matchAll(closer)) lastEnd = (m.index ?? 0) + m[0].length;
  if (lastEnd > 0) {
    const rest = text.slice(lastEnd);
    if (!couldBeToolMarker(rest)) return { complete: text, remainder: "" };
    return { complete: text.slice(0, lastEnd), remainder: rest };
  }
  return { complete: "", remainder: text };
}

/** True when buffered streaming text holds a complete block to flush. */
export function isCompleteToolBuffer(text: string): boolean {
  return splitCompleteToolBuffer(text).complete.length > 0;
}

// Some local models emit tool calls as XML text instead of native
// tool_calls. Parse those into real tool calls so the agent loop can
// execute them. Closed and unclosed tool_call and JSON forms are
// recognized; recognized but invalid
// blocks fail closed as a recoverable validation error, markers never
// leak as assistant text, ordinary prose is preserved.
function parseXmlToolCallsInner(content: string): {
  text: string;
  toolCalls: ToolCalls;
  transformed: boolean;
} {
  const toolCalls: ToolCalls = [];
  const textParts: string[] = [];
  const terminalParts: string[] = [];
  let transformed = false;
  const handleToolCallInner = (inner: string) => {
    const fn = inner.match(
      /<function=([A-Za-z0-9_.-]+)>([\s\S]*?)(?:<\/function>|$)/,
    );
    if (fn) {
      transformed = true;
      const args: Record<string, string> = {};
      for (const m of fn[2].matchAll(
        /<parameter=([A-Za-z0-9_.-]+)>([\s\S]*?)(?:<\/parameter>|$)/g,
      )) {
        args[m[1]] = m[2].trim();
      }
      if (!inner.includes("</function>")) {
        textParts.push(
          "The model sent an incomplete tool call, so it was ignored. Retry with one complete tool call.",
        );
        return;
      }
      toolCalls.push(makeCall(fn[1], args));
      return;
    }
    try {
      const parsed = JSON.parse(inner.trim());
      if (parsed?.name) {
        transformed = true;
        toolCalls.push(
          makeCall(parsed.name, parsed.arguments ?? parsed.parameters ?? {}),
        );
        return;
      }
    } catch {
      // Recognized tool_call block with unparseable body: fail closed.
    }
    transformed = true;
    textParts.push(
      "The model sent a malformed tool call, so it was ignored. Retry with one complete, well-formed tool call or plain text.",
    );
  };

  let rest = content;
  for (;;) {
    const marker = rest.match(/<\s*tool_call\b[^>]*>/i);
    if (!marker || marker.index === undefined) {
      textParts.push(rest.replace(/<\/\s*tool_call\s*>/gi, ""));
      break;
    }
    textParts.push(rest.slice(0, marker.index));
    const after = rest.slice(marker.index + marker[0].length);
    const close = after.match(/<\/\s*tool_call\s*>/i);
    if (close && close.index !== undefined) {
      handleToolCallInner(after.slice(0, close.index));
      rest = after.slice(close.index + close[0].length);
    } else {
      handleToolCallInner(after);
      rest = "";
    }
    if (!rest) break;
  }

  const joined = textParts.join("\n");
  const mistral = parseMistralToolCalls(joined);
  for (const call of mistral.toolCalls) {
    transformed = true;
    toolCalls.push({
      type: "function",
      id: `tc_${uuidv4()}`,
      function: { name: call.name, arguments: call.arguments },
    });
  }
  if (terminalParts.length && (toolCalls.length || terminalParts.length > 1)) {
    return {
      text: mistral.text.trim(),
      toolCalls: [
        invalidCall(
          "terminate or question must be the only action in the reply. No action was executed. Send either the final answer alone or one action and retry.",
        ),
      ],
      transformed: true,
    };
  }
  return {
    text: [mistral.text.trim(), ...terminalParts]
      .filter(Boolean)
      .join("\n")
      .trim(),
    toolCalls,
    transformed,
  };
}

export function parseXmlToolCalls(content: string): {
  text: string;
  toolCalls: ToolCalls;
  transformed: boolean;
} {
  const fence = /```[\s\S]*?(?:```|$)/g;
  if (!content.includes("```")) return parseXmlToolCallsInner(content);
  const textParts: string[] = [];
  const toolCalls: ToolCalls = [];
  let transformed = false;
  let last = 0;
  for (const m of content.matchAll(fence)) {
    const before = parseXmlToolCallsInner(content.slice(last, m.index));
    if (before.text) textParts.push(before.text);
    toolCalls.push(...before.toolCalls);
    transformed ||= before.transformed;
    textParts.push(m[0]);
    last = (m.index ?? 0) + m[0].length;
  }
  const after = parseXmlToolCallsInner(content.slice(last));
  if (after.text) textParts.push(after.text);
  toolCalls.push(...after.toolCalls);
  transformed ||= after.transformed;
  return { text: textParts.join("\n").trim(), toolCalls, transformed };
}
