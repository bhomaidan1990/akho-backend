import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { agentReachTool } from "../../internal/tools/definitions/agentReach";
import { AGENT_REACH_ACTIONS, runAgentReach, validateAgentReachRequest } from "./agentReach";

const okRunner = (calls: string[][]) => async (argv: string[]) => {
  calls.push(argv);
  if (argv[1] === "version") return { stdout: "agent-reach 1.6.3", stderr: "", exitCode: 0 };
  if (argv[1] === "channels") return { stdout: "youtube search read subtitle transcribe backend\nreddit search read subreddit backend\nbilibili search read hot subtitle backend limit", stderr: "", exitCode: 0 };
  if (argv[1] === "browser") return { stdout: "ok", stderr: "", exitCode: 0 };
  return { stdout: JSON.stringify({ ok: true, schemaVersion: "1", channel: argv[1], action: argv[2], backend: argv.includes("--backend") ? argv[argv.indexOf("--backend") + 1] : undefined, warnings: [], items: [{ title: "T", url: "https://example.com/x", author: "A", text: "body" }] }), stderr: "", exitCode: 0 };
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
      return { stdout: JSON.stringify({ ok: false, schemaVersion: "1", channel: "reddit", action: "search", backend: "public-web", error: { code: "RATE_LIMITED", hint: "wait" }, items: [] }), stderr: "", exitCode: 1 };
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
        : { stdout: JSON.stringify({ ok: true, schemaVersion: "1", channel: "reddit", action: "search", items: [] }), stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner: mismatch })).rejects.toThrow(/channel mismatch/);
  });
});


function fakePinnedCli() {
  const dir = mkdtempSync(join(tmpdir(), "akho-agent-reach-"));
  const bin = join(dir, "agent-reach");
  const log = join(dir, "argv.log");
  const script = [
    "#!/usr/bin/env node",
    "const fs = require(\"node:fs\");",
    "const argv = process.argv.slice(2);",
    "if (process.env.FAKE_AGENT_REACH_LOG) fs.appendFileSync(process.env.FAKE_AGENT_REACH_LOG, JSON.stringify(argv) + String.fromCharCode(10));",
    "if (argv[0] === \"version\") { console.log(process.env.FAKE_AGENT_REACH_VERSION || \"agent-reach 1.6.3\"); process.exit(0); }",
    "if (argv[0] === \"channels\") { console.log([\"youtube search read subtitle transcribe limit\", \"reddit search read subreddit backend limit\", \"bilibili search read hot subtitle backend limit\"].join(String.fromCharCode(10))); process.exit(0); }",
    "if (argv[0] === \"browser\") { console.log(\"ok\"); process.exit(0); }",
    "const q = argv[2] || \"\";",
    "if (q === \"hang\") { setInterval(() => {}, 1000); }",
    "else if (q === \"flood\") { process.stdout.write(\"x\".repeat(2 * 1024 * 1024)); }",
    "else if (q === \"bad-envelope\") { console.log(JSON.stringify({ ok: true, items: [{ title: \"x\" }] })); }",
    "else console.log(JSON.stringify({ ok: true, schemaVersion: \"1\", channel: argv[0], action: argv[1], backend: argv.includes(\"--backend\") ? argv[argv.indexOf(\"--backend\") + 1] : undefined, warnings: [\"w\"], items: [{ title: \"T\", url: \"https://example.com/x\", author: \"A\", publishedAt: \"2027-01-02\", snippet: \"s\", extra: \"drop-me\" }] }));",
  ];
  writeFileSync(bin, script.join("\n") + "\n");
  chmodSync(bin, 0o755);
  process.env.FAKE_AGENT_REACH_LOG = log;
  delete process.env.FAKE_AGENT_REACH_VERSION;
  return {
    bin,
    dir,
    calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [],
    cleanup: () => {
      delete process.env.FAKE_AGENT_REACH_LOG;
      delete process.env.FAKE_AGENT_REACH_VERSION;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
describe("agentReach completeness", () => {
  it("allowlist covers exactly the agreed channels and actions", () => {
    expect(AGENT_REACH_ACTIONS).toEqual({
      youtube: ["search", "read", "subtitle", "transcribe"],
      reddit: ["search", "read", "subreddit"],
      bilibili: ["search", "read", "hot", "subtitle"],
    });
    for (const [channel, actions] of Object.entries(AGENT_REACH_ACTIONS)) {
      for (const action of actions) {
        const req: Record<string, unknown> = { channel, action, queryOrUrl: "q" };
        if (action === "hot") delete req.queryOrUrl;
        if (action === "transcribe") req.quotaConsent = true;
        if (channel === "bilibili" && action === "subtitle") {
          req.sessionConsent = true;
          req.profileId = "profile-1";
        }
        expect(validateAgentReachRequest(req as never).action).toBe(action);
      }
      for (const action of ["setup", "add", "remove", "update", "login", "logout", "configure", "uninstall", "browser"]) {
        expect(() => validateAgentReachRequest({ channel, action, queryOrUrl: "q" })).toThrow(/Unsupported/);
      }
    }
    for (const channel of ["v2ex", "github", "web", "twitter"]) {
      expect(() => validateAgentReachRequest({ channel, action: "search", queryOrUrl: "q" })).toThrow(/Unsupported/);
    }
  });

  it("rejects unknown and inapplicable arguments and requires user permission", () => {
    expect(agentReachTool.defaultToolPolicy).toBe("allowedWithPermission");
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "search", queryOrUrl: "q", cookie: "x" } as never)).toThrow(/Unknown/);
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "search", queryOrUrl: "q", backend: "public-web" })).toThrow(/backend/);
    expect(() => validateAgentReachRequest({ channel: "reddit", action: "search", queryOrUrl: "q", profileId: "p1" })).toThrow(/profileId/);
    expect(() => validateAgentReachRequest({ channel: "youtube", action: "search", queryOrUrl: "q", quotaConsent: true })).toThrow(/quotaConsent/);
    expect(() => validateAgentReachRequest({ channel: "bilibili", action: "hot", queryOrUrl: "q" })).toThrow(/queryOrUrl/);
    expect(() => validateAgentReachRequest({ channel: "reddit", action: "search", queryOrUrl: "q", limit: 21 })).toThrow(/limit/);
  });

  it("capability envelope must advertise the exact channel action pair", async () => {
    const runner = async (argv: string[]) => argv[1] === "version"
      ? { stdout: "agent-reach 1.6.3", stderr: "", exitCode: 0 }
      : { stdout: "youtube read limit\nreddit search backend limit", stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { runner })).rejects.toThrow(/does not advertise/);
  });

  it("envelope is strict, bounded and drops raw extra fields", async () => {
    const fake = fakePinnedCli();
    try {
      const res = await runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { binary: fake.bin });
      expect(res).toMatchObject({ ok: true, schemaVersion: "1", channel: "youtube", action: "search", untrusted: true, warnings: ["w"] });
      expect(res.items[0]).toMatchObject({ title: "T", url: "https://example.com/x", author: "A", publishedAt: "2027-01-02", kind: "snippet" });
      expect(res.items[0]).not.toHaveProperty("extra");
      await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "bad-envelope" }, { binary: fake.bin })).rejects.toThrow(/invalid|source/);
    } finally {
      fake.cleanup();
    }
    const backendMismatch = async (argv: string[]) => argv[1] === "version"
      ? { stdout: "agent-reach 1.6.3", stderr: "", exitCode: 0 }
      : argv[1] === "channels"
        ? { stdout: "reddit search backend limit", stderr: "", exitCode: 0 }
        : { stdout: JSON.stringify({ ok: true, schemaVersion: "1", channel: "reddit", action: "search", backend: "opencli", items: [] }), stderr: "", exitCode: 0 };
    await expect(runAgentReach({ channel: "reddit", action: "search", queryOrUrl: "q" }, { runner: backendMismatch })).rejects.toThrow(/backend mismatch/);
  });

  it("fake pinned CLI runs without a shell and version drift fails before action", async () => {
    const fake = fakePinnedCli();
    try {
      const marker = join(fake.dir, "pwned");
      const query = `a; touch ${marker} $(touch ${marker})`;
      await runAgentReach({ channel: "youtube", action: "search", queryOrUrl: query }, { binary: fake.bin });
      expect(existsSync(marker)).toBe(false);
      expect(fake.calls().at(-1)).toContain(query);
      process.env.FAKE_AGENT_REACH_VERSION = "agent-reach 1.6.4";
      const before = fake.calls().length;
      await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { binary: fake.bin })).rejects.toThrow(/version drift/);
      expect(fake.calls().slice(before)).toEqual([["version"]]);
    } finally {
      fake.cleanup();
    }
  });

  it("fake pinned CLI timeout, output limit, missing CLI and cancellation fail closed", async () => {
    const fake = fakePinnedCli();
    try {
      await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "hang" }, { binary: fake.bin, timeoutMs: 150 })).rejects.toThrow(/timed out/);
      await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "flood" }, { binary: fake.bin })).rejects.toThrow(/output limit/);
      await expect(runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "q" }, { binary: join(fake.dir, "missing") })).rejects.toThrow(/CLI not found/);
      const controller = new AbortController();
      const pending = runAgentReach({ channel: "youtube", action: "search", queryOrUrl: "hang" }, { binary: fake.bin, timeoutMs: 5000, signal: controller.signal });
      setTimeout(() => controller.abort(), 50);
      await expect(pending).rejects.toThrow(/cancel|abort/i);
    } finally {
      fake.cleanup();
    }
  });

  it("session consent gates profile selection before any CLI call", async () => {
    const calls: string[][] = [];
    await expect(runAgentReach({ channel: "bilibili", action: "subtitle", queryOrUrl: "u", profileId: "p1" }, { runner: okRunner(calls) })).rejects.toThrow(/sessionConsent/);
    expect(calls).toEqual([]);
    const res = await runAgentReach(
      { channel: "bilibili", action: "subtitle", queryOrUrl: "u", sessionConsent: true, profileId: "p1" },
      { runner: okRunner(calls) },
    );
    expect(res.ok).toBe(true);
    expect(calls.map((call) => call.slice(1))).toEqual([
      ["version"],
      ["channels"],
      ["browser", "use", "p1"],
      ["bilibili", "subtitle", "u", "--limit", "5"],
    ]);
    expect(calls.flat()).not.toContain("--import-existing");
  });
});
