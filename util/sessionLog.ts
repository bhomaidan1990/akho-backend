import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { redactSecrets } from "../internal/util/errorReport";
import { getLogsDirPath } from "./paths";

const MAX_LOG_LINE_CHARS = 2048;
const MAX_MERGED_LOG_LINES = 500;
const MAX_MERGED_LOG_CHARS = 262144;

export function getSessionLogPath(): string {
  return path.join(getLogsDirPath(), "session-debug.log");
}

function toolListEntries(key: string, value: unknown[]): [string, unknown][] {
  const names = value.filter(
    (item): item is string => typeof item === "string",
  );
  const hash = createHash("sha256")
    .update([...names].sort().join("\n"))
    .digest("hex")
    .slice(0, 12);
  const countKey =
    key === "activeTools" ? "activeToolCount" : "advertisedToolCount";
  return [
    [countKey, value.length],
    [`${key}Hash`, hash],
  ];
}

function budgetEntries(value: unknown[]): [string, unknown][] {
  const contextTokens = [
    ...new Set(
      value
        .map((item) => {
          if (typeof item === "number") return item;
          if (item && typeof item === "object") {
            const record = item as Record<string, unknown>;
            if (typeof record.contextTokens === "number") {
              return record.contextTokens;
            }
            const budget = record.budget as Record<string, unknown> | undefined;
            if (typeof budget?.contextTokens === "number") {
              return budget.contextTokens;
            }
          }
          return undefined;
        })
        .filter((item): item is number => item !== undefined),
    ),
  ].sort((a, b) => a - b);
  return [
    ["budgetCount", value.length],
    ["contextTokens", contextTokens],
  ];
}

function bounded(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactSecrets(value).slice(0, 1000);
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return depth > 4
      ? "[truncated]"
      : value.slice(0, 32).map((item) => bounded(item, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 4) return "[truncated]";
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .slice(0, 32)
        .flatMap(([key, item]): [string, unknown][] => {
          if (
            (key === "activeTools" || key === "advertisedTools") &&
            Array.isArray(item)
          ) {
            return toolListEntries(key, item);
          }
          if (key === "budgets" && Array.isArray(item)) {
            return budgetEntries(item);
          }
          if (key === "budget" && item && typeof item === "object") {
            const contextTokens = (item as Record<string, unknown>)
              .contextTokens;
            return typeof contextTokens === "number"
              ? [["contextTokens", contextTokens]]
              : [];
          }
          return [[key, bounded(item, depth + 1)]];
        }),
    );
  }
  return undefined;
}

export function appendSessionLog(
  event: string,
  detail: Record<string, unknown> = {},
  sessionId?: string,
): string {
  const boundedDetail = bounded(detail) as Record<string, unknown>;
  const record = {
    ts: new Date().toISOString(),
    event: event.slice(0, 128),
    ...(sessionId ? { sessionId: sessionId.slice(0, 128) } : {}),
    detail: boundedDetail,
  };
  let line = redactSecrets(JSON.stringify(record));
  if (line.length > MAX_LOG_LINE_CHARS) {
    line = redactSecrets(
      JSON.stringify({
        ...record,
        detail: {
          truncated: true,
          detailChars: line.length,
          keys: Object.keys(boundedDetail)
            .slice(0, 16)
            .map((key) => key.slice(0, 64)),
        },
      }),
    );
  }
  try {
    const file = getSessionLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch {}
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {}
  if (process.env.NODE_ENV !== "test") {
    console.error(`akho-session ${line}`);
  }
  return line;
}

interface ParsedLogLine {
  line: string;
  identity: string;
  ts?: string;
  sessionId?: string;
  time: number;
  sequence: number;
  json?: Record<string, unknown>;
}

function canonicalIdentity(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalIdentity).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalIdentity(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function parseLogLine(line: string, sequence: number): ParsedLogLine {
  const redacted = redactSecrets(line.trim());
  if (redacted.startsWith("{")) {
    try {
      const json = JSON.parse(redacted) as Record<string, unknown>;
      const ts = typeof json.ts === "string" ? json.ts : undefined;
      const time = ts ? Date.parse(ts) : Number.NaN;
      return {
        line: redacted,
        identity: canonicalIdentity({
          ...json,
          ts: undefined,
          sessionId: undefined,
        }),
        ts,
        sessionId:
          typeof json.sessionId === "string" ? json.sessionId : undefined,
        time: Number.isNaN(time) ? 0 : time,
        sequence,
        json,
      };
    } catch {}
  }
  const match = redacted.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(.*)$/,
  );
  if (match) {
    return {
      line: redacted,
      identity: match[2],
      ts: match[1],
      time: Date.parse(match[1]),
      sequence,
    };
  }
  return { line: redacted, identity: redacted, time: 0, sequence };
}

function boundedMergedLine(
  parsed: ParsedLogLine,
  count: number,
  lastTs?: string,
  sessionCount = 0,
): string {
  let line = parsed.line;
  if (count > 1 && parsed.json) {
    line = JSON.stringify({
      ...parsed.json,
      ...(parsed.ts ? { ts: parsed.ts } : {}),
      repeatCount: count,
      ...(sessionCount > 1 ? { sessionCount } : {}),
      ...(parsed.ts ? { firstTs: parsed.ts } : {}),
      ...(lastTs ? { lastTs } : {}),
    });
  } else if (count > 1) {
    const range =
      parsed.ts && lastTs ? `, first ${parsed.ts}, last ${lastTs}` : "";
    line = `${line} (repeated ${count} times${range})`;
  }
  line = redactSecrets(line);
  if (line.length <= MAX_LOG_LINE_CHARS) return line;
  if (parsed.json) {
    return redactSecrets(
      JSON.stringify({
        ...parsed.json,
        detail: { truncated: true, detailChars: line.length },
        ...(count > 1
          ? {
              repeatCount: count,
              ...(sessionCount > 1 ? { sessionCount } : {}),
              ...(parsed.ts ? { firstTs: parsed.ts } : {}),
              ...(lastTs ? { lastTs } : {}),
            }
          : {}),
      }),
    ).slice(0, MAX_LOG_LINE_CHARS);
  }
  const marker = "...[truncated]";
  return line.slice(0, MAX_LOG_LINE_CHARS - marker.length) + marker;
}

export function mergeLogLines(sources: readonly (readonly string[])[]): string {
  const parsed = sources
    .flatMap((source) => source)
    .filter((line) => line.trim())
    .map((line, sequence) => parseLogLine(line, sequence))
    .sort((a, b) => a.time - b.time || a.sequence - b.sequence);
  const groups = new Map<string, ParsedLogLine[]>();
  for (const entry of parsed) {
    const group = groups.get(entry.identity);
    if (group) group.push(entry);
    else groups.set(entry.identity, [entry]);
  }
  const collapsed = [...groups.values()].map((group) => ({
    line: boundedMergedLine(
      group[0],
      group.length,
      group[group.length - 1].ts,
      new Set(group.map((entry) => entry.sessionId).filter(Boolean)).size,
    ),
    first: group[0],
    last: group[group.length - 1],
  }));
  const newest = collapsed
    .slice()
    .sort(
      (a, b) => b.last.time - a.last.time || b.last.sequence - a.last.sequence,
    )
    .slice(0, MAX_MERGED_LOG_LINES)
    .sort(
      (a, b) =>
        a.first.time - b.first.time || a.first.sequence - b.first.sequence,
    )
    .map((entry) => entry.line);
  const kept: string[] = [];
  let total = 0;
  for (let i = newest.length - 1; i >= 0; i -= 1) {
    const next = total + newest[i].length + (kept.length ? 1 : 0);
    if (next > MAX_MERGED_LOG_CHARS) break;
    kept.unshift(newest[i]);
    total = next;
  }
  return kept.join("\n");
}

export function readSessionLogTail(maxLines = 500): string {
  try {
    const lines = fs
      .readFileSync(getSessionLogPath(), "utf8")
      .split(/\n/)
      .filter(Boolean);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}
