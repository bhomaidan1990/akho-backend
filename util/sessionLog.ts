import * as fs from "node:fs";
import * as path from "node:path";

import { redactSecrets } from "../internal/util/errorReport";
import { getLogsDirPath } from "./paths";

export function getSessionLogPath(): string {
  return path.join(getLogsDirPath(), "session-debug.log");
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
        .map(([key, item]) => [key, bounded(item, depth + 1)]),
    );
  }
  return undefined;
}

export function appendSessionLog(
  event: string,
  detail: Record<string, unknown> = {},
  sessionId?: string,
): string {
  const line = redactSecrets(
    JSON.stringify({
      ts: new Date().toISOString(),
      event: event.slice(0, 128),
      ...(sessionId ? { sessionId: sessionId.slice(0, 128) } : {}),
      detail: bounded(detail),
    }),
  ).slice(0, 8192);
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
