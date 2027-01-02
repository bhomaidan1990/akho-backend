import { describe, expect, it } from "vitest";
import { runAgentReach, validateAgentReachRequest } from "./agentReach";

const okRunner = (calls: string[][]) => async (argv: string[]) => {
  calls.push(argv);
  if (argv[1] === "version") return { stdout: "agent-reach 1.6.3", stderr: "", exitCode: 0 };
  if (argv[1] === "channels") return { stdout: "youtube search read subtitle transcribe backend\nreddit search read subreddit backend\nbilibili search read hot subtitle", stderr: "", exitCode: 0 };
  if (argv[1] === "browser") return { stdout: "ok", stderr: "", exitCode: 0 };
  return { stdout: JSON.stringify({ ok: true, schemaVersion: "1", backend: "public-web", warnings: [], items: [{ title: "T", url: "https://example.com/x", author: "A", text: "body" }] }), stderr: "", exitCode: 0 };
};

describe("agentReach adapter", () => {
  it("rejects management and unknown actions", () => {
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "setup" })).toThrow();
    expect(() => validateAgentReachRequest({ channel: "v2ex", action: "search", queryOrUrl: "x" })).toThrow();
    expect(() => validateAgentReachRequest({ channel: "reddit", action: "login", queryOrUrl: "x" })).toThrow();
  });
  it("consent gates transcribe and session actions", () => {
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "transcribe", queryOrUrl: "u" })).toThrow(/quotaConsent/);
    expect(() => validateAgentReachRequest({ channel: "bilibili", action: "subtitle", queryOrUrl: "u" })).toThrow(/sessionConsent/);
    expect(() => validateAgentReachRequest({ channel: "reddit", action: "search", queryOrUrl: "q", backend: "opencli", sessionConsent: true })).toThrow(/profileId/);
  });
  it("public reddit runs arg-array, provenance untrusted", async () => {
    const calls: string[][] = [];
    const res = await runAgentReach({ channel: "reddit", action: "search", queryOrUrl: "akho" }, { runner: okRunner(calls) });
    expect(res.untrusted).toBe(true);
    expect(res.items[0].url).toBe("https://example.com/x");
    expect(res.items[0].kind).toBe("full-text");
    expect(calls.at(-1)).toContain("--backend");
    expect(calls.flat()).not.toContain("--import-existing");
  });
  it("version drift and malformed JSON fail closed", async () => {
    const drift = async () => ({ stdout: "agent-reach 9.9.9", stderr: "", exitCode: 0 });
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner: drift })).rejects.toThrow(/version drift/);
    const bad = async (argv: string[]) => argv[1] === "version" ? { stdout: "1.6.3", stderr: "", exitCode: 0 } : argv[1] === "channels" ? { stdout: "youtube search", stderr: "", exitCode: 0 } : { stdout: "not json", stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner: bad })).rejects.toThrow(/malformed/);
  });
  it("stop-class error does not retry", async () => {
    let runs = 0;
    const runner = async (argv: string[]) => {
      if (argv[1] === "version") return { stdout: "1.6.3", stderr: "", exitCode: 0 };
      if (argv[1] === "channels") return { stdout: "reddit search backend", stderr: "", exitCode: 0 };
      runs++;
      return { stdout: JSON.stringify({ ok: false, error: { code: "RATE_LIMITED", hint: "wait" }, items: [] }), stderr: "", exitCode: 1 };
    };
    await expect(runAgentReach({ channel: "reddit", action: "search", queryOrUrl: "q" }, { runner })).rejects.toThrow(/do not retry/);
    expect(runs).toBe(1);
  });
  it("exact version, flag injection, backend gate and envelope mismatch fail closed", async () => {
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "search", queryOrUrl: "--import-existing" })).toThrow(/flag/);
    const nearVersion = async () => ({ stdout: "agent-reach 1.6.30", stderr: "", exitCode: 0 });
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner: nearVersion })).rejects.toThrow(/version drift/);
    const noBackend = async (argv: string[]) => argv[1] === "version"
      ? { stdout: "1.6.3", stderr: "", exitCode: 0 }
      : { stdout: "reddit search read subreddit", stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "reddit", action: "search", queryOrUrl: "q" }, { runner: noBackend })).rejects.toThrow(/backend gate/);
    const mismatch = async (argv: string[]) => argv[1] === "version"
      ? { stdout: "1.6.3", stderr: "", exitCode: 0 }
      : argv[1] === "channels"
        ? { stdout: "youtube search backend limit", stderr: "", exitCode: 0 }
        : { stdout: JSON.stringify({ ok: true, channel: "reddit", action: "search", items: [] }), stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner: mismatch })).rejects.toThrow(/channel mismatch/);
  });
});
