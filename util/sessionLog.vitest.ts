import * as fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  appendSessionLog,
  getSessionLogPath,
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
});
