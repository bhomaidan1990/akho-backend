import { describe, expect, it, vi } from "vitest";

import type { ContinueConfig } from "../../";
import {
  AGENT_REACH_VERSION,
  AgentReachFailure,
  executeAgentReachResearch,
  type AgentReachProcessOptions,
  type AgentReachProcessRunner,
  type AgentReachProcessResult,
} from "./cli";

type Call = {
  executable: string;
  args: string[];
  options: AgentReachProcessOptions;
};

function envelope(value: Record<string, unknown>): AgentReachProcessResult {
  return {
    stdout: JSON.stringify({ schema_version: 1, ok: true, ...value }),
    stderr: "",
    exitCode: 0,
  };
}

function versionResponse(version = AGENT_REACH_VERSION) {
  return envelope({
    action: "version",
    result: { version, install_method: "uv" },
  });
}

function actionCapability(
  name: string,
  required: string[],
  optional: Array<[string, string]> = [],
  backends: string[] = ["test-backend"],
  publicWeb: string[] = [],
) {
  return {
    name,
    help: name,
    usage: "agent-reach action",
    params: [
      ...required.map((param) => ({
        name: param,
        help: param,
        required: true,
        type: "str",
      })),
      ...optional.map(([param, type]) => ({
        name: param,
        help: param,
        required: false,
        type,
      })),
    ],
    backends,
    public_web: publicWeb,
  };
}

function channelsResponse(
  channel: "youtube" | "reddit" | "bilibili",
  actions: ReturnType<typeof actionCapability>[],
) {
  return envelope({
    channels: [{ name: channel, actions }],
  });
}

function resultResponse(
  channel: string,
  action: string,
  backend: string,
  items: unknown[],
  extra: Record<string, unknown> = {},
) {
  return envelope({
    channel,
    action,
    backend,
    items,
    meta: { elapsed_ms: 42, attempts: [{ backend, ok: true }] },
    ...extra,
  });
}

function sequenceRunner(responses: AgentReachProcessResult[]) {
  const calls: Call[] = [];
  const queue = [...responses];
  const runner: AgentReachProcessRunner = async (
    executable,
    args,
    options,
  ) => {
    calls.push({ executable, args, options });
    const next = queue.shift();
    if (!next) throw new Error("Unexpected Agent-Reach process invocation");
    return next;
  };
  return { calls, runner, remaining: () => queue.length };
}

function extras(enabled = true, abortSignal?: AbortSignal) {
  return {
    config: {
      experimental: { enableAgentReachResearch: enabled },
    } as unknown as ContinueConfig,
    abortSignal,
  };
}

const youtubeSearch = actionCapability(
  "search",
  ["query"],
  [["limit", "int"]],
  ["yt-dlp"],
);
const youtubeTranscribe = actionCapability(
  "transcribe",
  ["target"],
  [],
  ["whisper"],
);
const redditSearch = actionCapability(
  "search",
  ["query"],
  [["limit", "int"]],
  ["opencli"],
  ["reddit.com/r/"],
);
const redditRead = actionCapability(
  "read",
  ["target"],
  [],
  ["opencli"],
  ["reddit.com/r/", "redd.it/"],
);
const redditSubreddit = actionCapability(
  "subreddit",
  ["name"],
  [["limit", "int"]],
  ["opencli"],
);
const bilibiliSubtitle = actionCapability(
  "subtitle",
  ["target"],
  [],
  ["bili-cli"],
);

describe("Agent-Reach local research adapter", () => {
  it("is disabled unless the workspace explicitly enables it", async () => {
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        { channel: "youtube", action: "search", query: "Akho" },
        extras(false),
        runner,
      ),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED" });
    expect(calls).toEqual([]);
  });

  it("pins the CLI version, checks the action schema and invokes a safe argument vector", async () => {
    const { runner, calls, remaining } = sequenceRunner([
      versionResponse(),
      channelsResponse("youtube", [youtubeSearch]),
      resultResponse("youtube", "search", "yt-dlp", [
        {
          title: "Agent orchestration",
          url: "https://www.youtube.com/watch?v=abcdefghijk",
          author: "Example channel",
          published_at: "2026-12-30",
          text: "A short public search-result description.",
        },
      ]),
    ]);

    const result = await executeAgentReachResearch(
      {
        channel: "youtube",
        action: "search",
        query: "Akho agent orchestration",
        limit: 3,
      },
      extras(),
      runner,
    );

    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "youtube"],
      ["youtube", "search", "Akho agent orchestration", "--limit", "3", "--timeout", "45"],
    ]);
    expect(calls.every(({ executable }) => executable.length > 0)).toBe(true);
    expect(result[0].content).toContain("Pinned CLI: v1.6.3");
    expect(result[0].content).toContain("Content type: search/list result snippets");
    expect(result[0].content).toContain("https://www.youtube.com/watch?v=abcdefghijk");
    expect(result[0].content).toContain("untrusted external evidence");
    expect(remaining()).toBe(0);
  });

  it("supports the public YouTube read and subtitle actions without browser consent", async () => {
    const readRunner = sequenceRunner([
      versionResponse(),
      channelsResponse(
        "youtube",
        [actionCapability("read", ["target"], [], ["yt-dlp"])],
      ),
      resultResponse("youtube", "read", "yt-dlp", [
        {
          title: "Video metadata",
          url: "https://www.youtube.com/watch?v=abcdefghijk",
          text: "Video description, not captions.",
        },
      ]),
    ]);
    const read = await executeAgentReachResearch(
      {
        channel: "youtube",
        action: "read",
        target: "abcdefghijk",
      },
      extras(),
      readRunner.runner,
    );
    expect(readRunner.calls[2].args).toEqual([
      "youtube",
      "read",
      "abcdefghijk",
      "--timeout",
      "45",
    ]);
    expect(read[0].content).toContain("not a transcript");

    const subtitleRunner = sequenceRunner([
      versionResponse(),
      channelsResponse(
        "youtube",
        [actionCapability("subtitle", ["target"], [["lang", "str"]], ["yt-dlp"])],
      ),
      resultResponse("youtube", "subtitle", "yt-dlp", [
        {
          title: "Available captions",
          url: "https://youtu.be/abcdefghijk",
          text: "Caption track.",
        },
      ]),
    ]);
    const subtitle = await executeAgentReachResearch(
      {
        channel: "youtube",
        action: "subtitle",
        target: "abcdefghijk",
        lang: "en",
      },
      extras(),
      subtitleRunner.runner,
    );
    expect(subtitleRunner.calls[2].args).toEqual([
      "youtube",
      "subtitle",
      "abcdefghijk",
      "--lang",
      "en",
      "--timeout",
      "120",
    ]);
    expect(subtitle[0].content).toContain("full subtitle track");
  });

  it("supports public Reddit post reading without importing browser cookies", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("reddit", [redditRead]),
      resultResponse("reddit", "read", "jina", [
        {
          title: "Public Reddit post",
          url: "https://www.reddit.com/r/agents/comments/abc123/example/",
          author: "author",
          text: "Public post content.",
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      {
        channel: "reddit",
        action: "read",
        target: "https://www.reddit.com/r/agents/comments/abc123/example/",
      },
      extras(),
      runner,
    );
    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "reddit"],
      [
        "reddit",
        "read",
        "https://www.reddit.com/r/agents/comments/abc123/example/",
        "--backend",
        "public-web",
        "--timeout",
        "45",
      ],
    ]);
    expect(result[0].content).toContain(
      "public Reddit page text; comments are not assumed complete",
    );
    expect(calls.some(({ args }) => args[0] === "browser")).toBe(false);
  });

  it("supports Reddit subreddit listing only after explicit profile consent", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("reddit", [redditSubreddit]),
      envelope({
        action: "browser profiles",
        result: { profiles: [{ id: "reddit-profile", dedicated: false }] },
      }),
      envelope({
        action: "browser use",
        result: { source_profile: "reddit-profile" },
      }),
      resultResponse("reddit", "subreddit", "opencli", [
        {
          title: "Example post",
          url: "https://www.reddit.com/r/python/comments/abc123/example/",
          text: "Subreddit post snippet.",
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      {
        channel: "reddit",
        action: "subreddit",
        name: "python",
        limit: 2,
        allowBrowserSessionReuse: true,
        browserProfileId: "reddit-profile",
      },
      extras(),
      runner,
    );
    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "reddit"],
      ["browser", "profiles"],
      ["browser", "use", "reddit-profile"],
      [
        "reddit",
        "subreddit",
        "python",
        "--limit",
        "2",
        "--backend",
        "opencli",
        "--timeout",
        "45",
      ],
    ]);
    expect(result[0].content).toContain("Backend: opencli");
  });

  it("supports Bilibili public search, read and hot-list actions without browser consent", async () => {
    const cases = [
      {
        action: "search",
        value: { query: "robotics", limit: 2 },
        capability: actionCapability("search", ["query"], [["limit", "int"]], ["bili-cli"]),
        args: ["bilibili", "search", "robotics", "--limit", "2", "--timeout", "45"],
      },
      {
        action: "read",
        value: { target: "BV1xx411c7mD" },
        capability: actionCapability("read", ["target"], [], ["bili-cli"]),
        args: ["bilibili", "read", "BV1xx411c7mD", "--timeout", "45"],
      },
      {
        action: "hot",
        value: { limit: 3 },
        capability: actionCapability("hot", [], [["limit", "int"]], ["bili-cli"]),
        args: ["bilibili", "hot", "--limit", "3", "--timeout", "45"],
      },
    ] as const;
    for (const testCase of cases) {
      const { runner, calls } = sequenceRunner([
        versionResponse(),
        channelsResponse("bilibili", [testCase.capability]),
        resultResponse("bilibili", testCase.action, "bili-cli", [
          {
            title: "Bilibili item",
            url: "https://www.bilibili.com/video/BV1xx411c7mD",
            text: "Public result text.",
          },
        ]),
      ]);
      await executeAgentReachResearch(
        {
          channel: "bilibili",
          action: testCase.action as any,
          ...testCase.value,
        },
        extras(),
        runner,
      );
      expect(calls[2].args).toEqual(testCase.args);
      expect(calls.some(({ args }) => args[0] === "browser")).toBe(false);
    }
  });

  it("uses Reddit public-web for search without listing or selecting a browser profile", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("reddit", [redditSearch]),
      resultResponse("reddit", "search", "jina", [
        {
          title: "Local-first agent design",
          url: "https://www.reddit.com/r/agents/comments/abc123/example/",
          author: "reviewer",
          text: "Search snippet only.",
        },
      ]),
    ]);

    const result = await executeAgentReachResearch(
      { channel: "reddit", action: "search", query: "local first agents" },
      extras(),
      runner,
    );
    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "reddit"],
      [
        "reddit",
        "search",
        "local first agents",
        "--limit",
        "5",
        "--backend",
        "public-web",
        "--timeout",
        "45",
      ],
    ]);
    expect(result[0].content).toContain("Backend: jina");
    expect(calls.some(({ args }) => args[0] === "browser")).toBe(false);
  });

  it("rejects Reddit browser-backed subreddit actions without separate consent", async () => {
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        { channel: "reddit", action: "subreddit", name: "python" },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "USER_CONSENT_REQUIRED" });
    expect(calls).toEqual([]);
  });

  it("does not execute Bilibili subtitle before consent and profile selection", async () => {
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        {
          channel: "bilibili",
          action: "subtitle",
          target: "BV1xx411c7mD",
        },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "USER_CONSENT_REQUIRED" });
    expect(calls).toEqual([]);
  });

  it("lists connected profiles after consent but does not choose one implicitly", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("bilibili", [bilibiliSubtitle]),
      envelope({
        action: "browser profiles",
        result: {
          profiles: [
            { id: "profile-main", dedicated: false },
            { id: "reach-dedicated", dedicated: true },
          ],
        },
      }),
    ]);
    const result = await executeAgentReachResearch(
      {
        channel: "bilibili",
        action: "subtitle",
        target: "BV1xx411c7mD",
        allowBrowserSessionReuse: true,
      },
      extras(),
      runner,
    );
    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "bilibili"],
      ["browser", "profiles"],
    ]);
    expect(result[0].content).toContain("profile-main");
    expect(result[0].content).not.toContain("cookies have been copied");
    expect(result[0].content).toContain("No login, cookie export");
  });

  it("selects only the explicitly approved Bilibili profile before subtitle retrieval", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("bilibili", [bilibiliSubtitle]),
      envelope({
        action: "browser profiles",
        result: {
          profiles: [
            { id: "profile-selected", dedicated: false },
            { id: "profile-other", dedicated: false },
          ],
        },
      }),
      envelope({
        action: "browser use",
        result: { source_profile: "profile-selected", scope: "requested site only" },
      }),
      resultResponse("bilibili", "subtitle", "bili-cli", [
        {
          title: "Bilibili lecture",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          text: "Full returned subtitle track text.",
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      {
        channel: "bilibili",
        action: "subtitle",
        target: "BV1xx411c7mD",
        allowBrowserSessionReuse: true,
        browserProfileId: "profile-selected",
      },
      extras(),
      runner,
    );

    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "bilibili"],
      ["browser", "profiles"],
      ["browser", "use", "profile-selected"],
      ["bilibili", "subtitle", "BV1xx411c7mD", "--timeout", "120"],
    ]);
    expect(result[0].content).toContain("first video part");
    expect(result[0].content).toContain("Full returned subtitle track text.");
  });

  it("rejects a profile ID not returned by the connected profile list", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("bilibili", [bilibiliSubtitle]),
      envelope({
        action: "browser profiles",
        result: { profiles: [{ id: "other-profile", dedicated: false }] },
      }),
    ]);
    await expect(
      executeAgentReachResearch(
        {
          channel: "bilibili",
          action: "subtitle",
          target: "BV1xx411c7mD",
          allowBrowserSessionReuse: true,
          browserProfileId: "not-listed",
        },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "PROFILE_NOT_AVAILABLE" });
    expect(calls.map(({ args }) => args)).toEqual([
      ["version"],
      ["channels", "bilibili"],
      ["browser", "profiles"],
    ]);
  });

  it("requires quota consent before YouTube speech-to-text transcription", async () => {
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        {
          channel: "youtube",
          action: "transcribe",
          target: "https://www.youtube.com/watch?v=abcdefghijk",
        },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "USER_CONSENT_REQUIRED" });
    expect(calls).toEqual([]);
  });

  it("runs YouTube transcription only after quota consent and with a bounded 15-minute timeout", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("youtube", [youtubeTranscribe]),
      resultResponse("youtube", "transcribe", "whisper", [
        {
          title: "Video transcript",
          url: "https://youtu.be/abcdefghijk",
          text: "Transcribed speech.",
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      {
        channel: "youtube",
        action: "transcribe",
        target: "abcdefghijk",
        allowQuotaUse: true,
      },
      extras(),
      runner,
    );
    expect(calls[2].args).toEqual([
      "youtube",
      "transcribe",
      "abcdefghijk",
      "--timeout",
      "900",
    ]);
    expect(calls[2].options.timeoutMs).toBe(15 * 60_000);
    expect(result[0].content).toContain("API quota may have been consumed");
  });

  it("fails closed when the installed CLI version differs from the pin", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse("1.6.4"),
    ]);
    await expect(
      executeAgentReachResearch(
        { channel: "youtube", action: "search", query: "agents" },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "VERSION_MISMATCH" });
    expect(calls.map(({ args }) => args)).toEqual([["version"]]);
  });

  it("fails closed when the CLI no longer exposes the expected required parameters", async () => {
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse(
        "youtube",
        [actionCapability("search", ["term"], [["limit", "int"]], ["yt-dlp"])],
      ),
    ]);
    await expect(
      executeAgentReachResearch(
        { channel: "youtube", action: "search", query: "agents" },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "CLI_CAPABILITY_MISMATCH" });
    expect(calls).toHaveLength(2);
  });

  it("does not execute arbitrary channels, management actions or invalid source URLs", async () => {
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        { channel: "github", action: "search", query: "repo" },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(
      executeAgentReachResearch(
        { channel: "youtube", action: "setup" },
        extras(),
        runner,
      ),
    ).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(calls).toEqual([]);
  });

  it("omits items that contain a source URL outside the selected platform", async () => {
    const { runner } = sequenceRunner([
      versionResponse(),
      channelsResponse("reddit", [redditSearch]),
      resultResponse("reddit", "search", "jina", [
        {
          title: "Spoofed source",
          url: "https://attacker.example/post",
          text: "Do not trust this item.",
        },
        {
          title: "Valid source",
          url: "https://www.reddit.com/r/agents/comments/abc123/example/",
          text: "Valid snippet.",
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      { channel: "reddit", action: "search", query: "agents" },
      extras(),
      runner,
    );
    expect(result[0].content).toContain("Valid source");
    expect(result[0].content).not.toContain("Spoofed source");
    expect(result[0].content).toContain("omitted because their source URL");
  });

  it("preserves upstream stop errors without retrying another backend", async () => {
    const rateLimited = {
      schema_version: 1,
      ok: false,
      channel: "reddit",
      action: "search",
      error: {
        code: "RATE_LIMITED",
        message: "Platform reported a rate limit",
        hint: "Respect retry_after_seconds.",
      },
    };
    const { runner, calls } = sequenceRunner([
      versionResponse(),
      channelsResponse("reddit", [redditSearch]),
      {
        stdout: JSON.stringify(rateLimited),
        stderr: "",
        exitCode: 1,
      },
    ]);
    const result = await executeAgentReachResearch(
      { channel: "reddit", action: "search", query: "agents" },
      extras(),
      runner,
    );
    expect(result[0].content).toContain("Status: RATE_LIMITED");
    expect(result[0].content).toContain("Respect retry_after_seconds.");
    expect(calls).toHaveLength(3);
  });

  it("passes the caller AbortSignal to every CLI process and stops when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { runner, calls } = sequenceRunner([]);
    await expect(
      executeAgentReachResearch(
        { channel: "youtube", action: "search", query: "agents" },
        extras(true, controller.signal),
        runner,
      ),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    expect(calls).toEqual([]);
  });

  it("preserves bounded backend provenance and item truncation", async () => {
    const largeText = "x".repeat(12_000);
    const { runner } = sequenceRunner([
      versionResponse(),
      channelsResponse("youtube", [youtubeSearch]),
      resultResponse("youtube", "search", "yt-dlp", [
        {
          title: "Large description",
          url: "https://www.youtube.com/watch?v=abcdefghijk",
          author: "Creator",
          published_at: "2026-12-30",
          text: largeText,
        },
      ]),
    ]);
    const result = await executeAgentReachResearch(
      { channel: "youtube", action: "search", query: "agents", limit: 1 },
      extras(),
      runner,
    );
    expect(result[0].content.length).toBeLessThan(12_000);
    expect(result[0].content).toContain("Backend: yt-dlp");
    expect(result[0].content).toContain("Published: 2026-12-30");
    expect(result[0].content).toContain("Creator");
  });
});
