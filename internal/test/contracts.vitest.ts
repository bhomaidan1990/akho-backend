import { describe, expect, it } from "vitest";

import {
  modifyAnyConfigWithSharedConfig,
  sharedConfigSchema,
} from "../config/sharedConfig.js";
import { experimentalConfigYamlSchema } from "../config/yaml-schema/schemas/index.js";
import { modelSchema } from "../config/yaml-schema/schemas/models.js";
import { MessageIde } from "../protocol/messenger/messageIde.js";
import { ReverseMessageIde } from "../protocol/messenger/reverseMessageIde.js";
import { inferResolvedUriFromRelativePath } from "../util/ideUtils.js";
import { findUriInDirs } from "../util/uri.js";
import {
  countMessagesSinceSummary,
  resolveAutoCompactSettings,
  shouldAutoCompact,
  summarizeOldToolOutputs,
  summarizeToolOutputText,
} from "../util/compactionPolicy.js";

describe("shared compaction policy contracts", () => {
  it("uses safe defaults when no experimental settings are supplied", () => {
    expect(resolveAutoCompactSettings(undefined)).toEqual({
      enabled: true,
      thresholdPercent: 80,
      threshold: 0.8,
    });
  });

  it("clamps finite thresholds and disables compaction only when explicitly false", () => {
    expect(
      resolveAutoCompactSettings({
        autoCompactEnabled: false,
        autoCompactThresholdPercent: 120,
      } as never),
    ).toMatchObject({
      enabled: false,
      thresholdPercent: 95,
      threshold: 0.95,
    });
    expect(
      resolveAutoCompactSettings({
        autoCompactThresholdPercent: 20,
      } as never).thresholdPercent,
    ).toBe(50);
  });

  it("compacts only after the threshold and minimum new-history requirements", () => {
    const settings = resolveAutoCompactSettings(undefined);
    const base = {
      settings,
      historyLength: 8,
      messagesSinceSummary: 4,
    };
    expect(shouldAutoCompact({ ...base, contextPercentage: 0.8 })).toBe(true);
    expect(shouldAutoCompact({ ...base, contextPercentage: 0.79 })).toBe(false);
    expect(
      shouldAutoCompact({
        ...base,
        contextPercentage: 0.95,
        messagesSinceSummary: 3,
      }),
    ).toBe(true);
    expect(shouldAutoCompact({ ...base, contextPercentage: undefined })).toBe(
      false,
    );
  });

  it("counts only messages after the most recent summary", () => {
    expect(
      countMessagesSinceSummary([
        {},
        {},
        { conversationSummary: "older summary" },
        {},
        {},
        { conversationSummary: "latest summary" },
        {},
      ]),
    ).toBe(1);
    expect(countMessagesSinceSummary([{}, {}, {}])).toBe(3);
  });

  it("preserves the head and tail of long tool output with an omission marker", () => {
    const output = Array.from(
      { length: 20 },
      (_, index) => `line-${index}-${"x".repeat(40)}`,
    ).join("\n");
    const summarized = summarizeToolOutputText(output, 400);

    expect(summarized).toContain("older tool output summarized for context");
    expect(summarized.startsWith("line-0-")).toBe(true);
    expect(summarized.endsWith(`line-19-${"x".repeat(40)}`)).toBe(true);
    expect(summarized.length).toBeLessThan(output.length);
  });
});

describe("shared IDE protocol adapter contracts", () => {
  it("maps outbound IDE calls to the declared protocol message and payload", async () => {
    const calls: Array<[string, unknown]> = [];
    const request = async (messageType: string, data: unknown) => {
      calls.push([messageType, data]);
      return true;
    };
    const on = () => undefined;
    const ide = new MessageIde(request as never, on as never);

    await expect(ide.fileExists("file:///workspace/readme.md")).resolves.toBe(
      true,
    );
    expect(calls).toEqual([
      ["fileExists", { filepath: "file:///workspace/readme.md" }],
    ]);
  });

  it("forwards maxResults and terminal options in both directions", async () => {
    const calls: unknown[] = [];
    const ide = new MessageIde(
      (async (type: string, data: unknown) => {
        calls.push([type, data]);
        return [];
      }) as never,
      (() => undefined) as never,
    );
    await ide.getFileResults("**/*.ts", 5);
    expect(calls).toEqual([
      ["getFileResults", { pattern: "**/*.ts", maxResults: 5 }],
    ]);

    const handlers = new Map<string, (data: unknown) => unknown>();
    const received: unknown[] = [];
    new ReverseMessageIde(
      ((type: string, handler: (data: unknown) => unknown) =>
        handlers.set(type, handler)) as never,
      {
        runCommand: async (...args: unknown[]) => void received.push(args),
      } as never,
    );
    const options = { terminalName: "Start Ollama" };
    await handlers.get("runCommand")?.({
      data: { command: "ollama serve", options },
    });
    expect(received).toEqual([["ollama serve", options]]);
  });

  it("maps managed plan writes and deletes to the declared protocol payload", async () => {
    const calls: unknown[] = [];
    const ide = new MessageIde(
      (async (type: string, data: unknown) => {
        calls.push([type, data]);
      }) as never,
      (() => undefined) as never,
    );
    await ide.writeManagedPlanFile(
      ".continue/plans/plan-1/PLAN.md",
      "# Plan\n",
    );
    expect(calls).toEqual([
      [
        "writeManagedPlanFile",
        { path: ".continue/plans/plan-1/PLAN.md", contents: "# Plan\n" },
      ],
    ]);
    const handlers = new Map<string, (data: unknown) => unknown>();
    const received: unknown[] = [];
    new ReverseMessageIde(
      ((type: string, handler: (data: unknown) => unknown) =>
        handlers.set(type, handler)) as never,
      {
        writeManagedPlanFile: async (...args: unknown[]) =>
          void received.push(args),
        deleteManagedPlanFile: async (...args: unknown[]) =>
          void received.push(args),
      } as never,
    );
    await handlers.get("writeManagedPlanFile")?.({
      data: { path: ".continue/plans/.gitignore", contents: "*\n" },
    });
    expect(received).toEqual([[".continue/plans/.gitignore", "*\n"]]);
    await ide.deleteManagedPlanFile(".continue/plans/plan-1/PLAN.md");
    expect(calls[1]).toEqual([
      "deleteManagedPlanFile",
      { path: ".continue/plans/plan-1/PLAN.md" },
    ]);
    await handlers.get("deleteManagedPlanFile")?.({
      data: { path: ".continue/plans/plan-1/PLAN.md" },
    });
    expect(received[1]).toEqual([".continue/plans/plan-1/PLAN.md"]);
    const unavailable = new Map<string, (data: unknown) => unknown>();
    new ReverseMessageIde(
      ((type: string, handler: (data: unknown) => unknown) =>
        unavailable.set(type, handler)) as never,
      {} as never,
    );
    expect(() =>
      unavailable.get("writeManagedPlanFile")?.({
        data: { path: ".continue/plans/.gitignore", contents: "*\n" },
      }),
    ).toThrow(/not available/);
    expect(() =>
      unavailable.get("deleteManagedPlanFile")?.({
        data: { path: ".continue/plans/plan-1/PLAN.md" },
      }),
    ).toThrow(/not available/);
  });

  it("has a responder for every request MessageIde sends", async () => {
    const requested = new Set<string>();
    const ide = new MessageIde(
      (async (type: string) => void requested.add(type)) as never,
      (() => undefined) as never,
    );
    const methods = [
      ...Object.getOwnPropertyNames(MessageIde.prototype),
      ...Object.keys(ide),
    ].filter(
      (name) =>
        ![
          "constructor",
          "browserRequest",
          "request",
          "on",
          "onDidChangeActiveTextEditor",
        ].includes(name),
    );
    for (const name of methods) {
      await (ide as unknown as Record<string, () => Promise<unknown>>)[name]();
    }
    expect(requested.size).toBe(methods.length);

    const handled = new Set(["openUrl"]);
    new ReverseMessageIde(
      ((type: string) => handled.add(type)) as never,
      {} as never,
    );
    expect([...requested].filter((type) => !handled.has(type))).toEqual([]);
  });

  it("maps inbound IDE events without changing the filepath contract", () => {
    let dispatch: ((data: { filepath: string }) => void) | undefined;
    const on = (
      _messageType: string,
      callback: (data: { filepath: string }) => void,
    ) => {
      dispatch = callback;
    };
    const ide = new MessageIde((async () => undefined) as never, on as never);
    const changedFiles: string[] = [];

    ide.onDidChangeActiveTextEditor((filepath) => changedFiles.push(filepath));
    dispatch?.({ filepath: "file:///workspace/src/index.ts" });

    expect(changedFiles).toEqual(["file:///workspace/src/index.ts"]);
  });
});

describe("old config tolerance after feature removal", () => {
  it("ignores removed shared config keys instead of failing", () => {
    const parsed = sharedConfigSchema.parse({
      enableSubagents: true,
      subagentLimit: 3,
      subagentMaxParallel: 2,
      subagentPoolLimits: { cloud: 4 },
      fontSize: 14,
    });
    expect(parsed).toEqual({ fontSize: 14 });
  });

  it("drops the removed model role and keeps other roles", () => {
    const parsed = modelSchema.parse({
      name: "Local",
      model: "local-model",
      provider: "ollama",
      roles: ["chat", "subagent"],
    });
    expect(parsed.roles).toEqual(["chat"]);
  });
});

describe("pinned reference corpus config", () => {
  const valid = {
    name: "Akho backend",
    repositoryUrl: "https://github.com/example/akho-backend.git",
    localPath: "/work/akho-backend",
    commit: "a".repeat(40),
    license: "Apache-2.0",
    includePaths: ["src/"],
    refreshPolicy: "manual" as const,
  };

  it("accepts a pinned local repository with an explicit manual refresh policy", () => {
    expect(
      experimentalConfigYamlSchema.parse({ referenceCorpora: [valid] })
        .referenceCorpora,
    ).toEqual([valid]);
  });

  it.each([
    { ...valid, repositoryUrl: "git@github.com:example/repo.git" },
    { ...valid, repositoryUrl: "http://github.com/example/repo.git" },
    { ...valid, repositoryUrl: "https://user:secret@github.com/example/repo.git" },
    { ...valid, commit: "main" },
    { ...valid, commit: "a".repeat(39) },
    { ...valid, license: "" },
    { ...valid, refreshPolicy: "automatic" },
    { ...valid, includePaths: ["src"] },
    { ...valid, includePaths: ["../src/"] },
    { ...valid, includePaths: ["src//"] },
  ])("rejects an unsafe or mutable pinned reference: %o", (corpus) => {
    expect(
      experimentalConfigYamlSchema.safeParse({
        referenceCorpora: [corpus],
      }).success,
    ).toBe(false);
  });

  it("caps the number of explicitly pinned corpora", () => {
    expect(
      experimentalConfigYamlSchema.safeParse({
        referenceCorpora: Array.from({ length: 17 }, (_, index) => ({
          ...valid,
          name: `repo-${index}`,
        })),
      }).success,
    ).toBe(false);
  });
});

describe("experimental tool output compression config", () => {
  it("keeps toolOutputCompression through YAML validation", () => {
    const toolOutputCompression = {
      enabled: true,
      minChars: 3000,
      code: { enabled: false },
      json: { maxItems: 20 },
      kompress: { enabled: true, modelDir: "/models/kompress", threshold: 0.6 },
    };
    expect(
      experimentalConfigYamlSchema.parse({ toolOutputCompression }),
    ).toEqual({ toolOutputCompression });
  });

  it("rejects out-of-range compression values", () => {
    expect(
      experimentalConfigYamlSchema.safeParse({
        toolOutputCompression: { kompress: { threshold: 1.5 } },
      }).success,
    ).toBe(false);
    expect(
      experimentalConfigYamlSchema.safeParse({
        toolOutputCompression: { minSavingsPercent: 0 },
      }).success,
    ).toBe(false);
  });
});

describe("plan switch preference shared config", () => {
  it("round trips the preference into ui config and rejects bad values", () => {
    expect(
      sharedConfigSchema.parse({ planSwitchPreference: "always" }),
    ).toEqual({ planSwitchPreference: "always" });
    expect(
      sharedConfigSchema.safeParse({ planSwitchPreference: "sometimes" })
        .success,
    ).toBe(false);
    const config = modifyAnyConfigWithSharedConfig(
      { ui: { suggestPlan: false } } as never,
      { planSwitchPreference: "ask", suggestPlan: true },
    ) as { ui: Record<string, unknown> };
    expect(config.ui).toEqual({
      suggestPlan: true,
      planSwitchPreference: "ask",
    });
  });
});

describe("#133 auto-compact and compression", () => {
  const settings = resolveAutoCompactSettings(undefined);
  it("estimates percentage from tokens when undefined and compacts heavy early", () => {
    expect(shouldAutoCompact({ contextPercentage: undefined, settings, historyLength: 2, messagesSinceSummary: 2, estimatedTokens: 9500, effectiveWindowTokens: 10000 })).toBe(true);
    expect(shouldAutoCompact({ contextPercentage: undefined, settings, historyLength: 20, messagesSinceSummary: 20, estimatedTokens: 1000, effectiveWindowTokens: 10000 })).toBe(false);
  });
  it("preserves evidence and token-aware re-expandable summary", () => {
    const msgs: any[] = Array.from({length:6},(_,i)=>({role:"tool",content: i===0?"verified evidence file.ts:1 "+"x".repeat(5000):"y ".repeat(3000)}));
    const r = summarizeOldToolOutputs(msgs,{keepRecent:1,maxTokens:100});
    expect(r.messages[0].content).toContain("verified evidence");
    expect(r.messages[1].content).toContain("re-expand reference");
    expect(r.messages[1].content.length).toBeLessThan(900);
  });
  it("explicit token budget also bounds recent tool outputs, evidence kept", () => {
    const msgs: any[] = [
      { role: "tool", content: "fleet packet file.ts:1 " + "x".repeat(5000), metadata: { contextRequired: true } },
      { role: "tool", content: "y ".repeat(3000) },
    ];
    const r = summarizeOldToolOutputs(msgs, { keepRecent: 4, maxTokens: 100 });
    expect(r.messages[0].content).toContain("fleet packet");
    expect(r.messages[0].content.length).toBeGreaterThan(5000);
    expect(r.messages[1].content).toContain("re-expand reference");
    expect(r.messages[1].content.length).toBeLessThan(900);
  });
});

describe("#132 ambiguous relative path fails closed", () => {
  const ide = (existing: string[], active?: string) => ({
    getWorkspaceDirs: async () => ["file:///ws-a", "file:///ws-b"],
    fileExists: async (uri: string) => existing.includes(uri),
    getCurrentFile: async () => (active ? { path: active } : undefined),
  }) as never;
  it("rejects when the same relative path exists in two workspaces", async () => {
    await expect(
      inferResolvedUriFromRelativePath("src/app.ts", ide(["file:///ws-a/src/app.ts", "file:///ws-b/src/app.ts"])),
    ).rejects.toThrow(/ambiguous/i);
  });
  it("rejects a new path with no unique workspace instead of first workspace", async () => {
    await expect(
      inferResolvedUriFromRelativePath("src/new.ts", ide([])),
    ).rejects.toThrow(/ambiguous/i);
  });
  it("active file must match on a path segment boundary", async () => {
    await expect(
      inferResolvedUriFromRelativePath("app.ts", ide([], "file:///ws-a/src/xapp.ts")),
    ).rejects.toThrow(/ambiguous/i);
    await expect(
      inferResolvedUriFromRelativePath("app.ts", ide([], "file:///ws-a/src/app.ts")),
    ).resolves.toBe("file:///ws-a/src/app.ts");
  });
  it("single workspace still resolves a new path", async () => {
    await expect(
      inferResolvedUriFromRelativePath("src/new.ts", ide([]), ["file:///only"]),
    ).resolves.toBe("file:///only/src/new.ts");
  });
});

describe("#132 nested URI root", () => {
  it("longest matching root owns the file", () => {
    const r = findUriInDirs("file:///workspace/project1/src/file.ts", [
      "file:///workspace",
      "file:///workspace/project1",
    ]);
    expect(r.foundInDir).toBe("file:///workspace/project1");
    expect(r.relativePathOrBasename).toBe("src/file.ts");
  });
});
