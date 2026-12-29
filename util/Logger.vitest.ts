import { describe, expect, it } from "vitest";

import { formatLogLine } from "./Logger";

describe("formatLogLine", () => {
  it("colors the level when colors are enabled", () => {
    expect(formatLogLine("info", "hello", {}, true)).toContain("\x1b[36m");
    expect(formatLogLine("error", "bad", {}, true)).toContain("\x1b[31m\x1b[1m");
  });
  it("stays clean for file logs", () => {
    const line = formatLogLine("info", "hello", {}, false);
    expect(line).not.toContain("\x1b[");
    expect(line).toContain("INFO: hello");
  });
});
