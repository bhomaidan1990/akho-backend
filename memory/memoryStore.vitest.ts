import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type {
  ChatMessage,
  ContextTokenBreakdown,
  IDE,
  ToolExtras,
} from "../index";
import { TransformersJsEmbeddingsProvider } from "../llm/llms/TransformersJsEmbeddingsProvider";
import { llmStreamChat } from "../llm/streamChat";
import { convertToolCallStatesToSystemCallsAndOutput } from "../internal/tools/systemMessageTools/convertSystemTools";
import { SystemMessageToolCodeblocksFramework } from "../internal/tools/systemMessageTools/toolCodeblocks/index";
import {
  forgetFactImpl,
  recallMemoryImpl,
  rememberFactImpl,
  searchSessionsImpl,
} from "../tools/implementations/memory";
import * as paths from "../util/paths";
import historyManager from "../util/history";
import { assembleChatContext } from "../context/defaultContextPorts";
import {
  MEMORY_EMBED_TIMEOUT_MS,
  recalledMemory,
} from "../modules/context/assembly";
import {
  detectSecret,
  forgetSessionMemory,
  getMemoryStore,
  MemoryStore,
} from "./memoryStore";

describe("MemoryStore", () => {
  let dir: string;
  let filepath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-memory-"));
    filepath = path.join(dir, "memory.json");
    vi.spyOn(paths, "getMemoryFilePath").mockReturnValue(filepath);
    vi.spyOn(
      TransformersJsEmbeddingsProvider.prototype,
      "embed",
    ).mockImplementation(async (texts) => texts.map(() => [0, 0]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("isolates concurrent workspaces across restart, aliases and legacy review", async () => {
    const other = fs.mkdtempSync(path.join(dir, "other"));
    const link = path.join(dir, "link");
    fs.symlinkSync(other, link, "junction");
    const open = (...roots: string[]) =>
      getMemoryStore({ getWorkspaceDirs: async () => roots });
    const [a, b] = await Promise.all([
      open(dir),
      open(pathToFileURL(other).href),
    ]);
    const old = {
      id: "old",
      text: "Private project fact",
      createdAt: 1,
      updatedAt: 1,
    };
    fs.writeFileSync(filepath, JSON.stringify([old]));
    expect(a.enabled).toBe(false);
    a.capture("I prefer tabs");
    expect(a.list()).toEqual([]);
    a.setEnabled(true);
    a.capture("We use npm");
    const preference = a.add("I prefer German replies", "gui", "personal");
    expect(b.recall()).toEqual([]);
    b.setEnabled(true);
    b.capture("We use yarn");
    const restarted = await open(link);
    expect(restarted.recall().map(({ text }) => text)).toEqual([
      "We use yarn",
      preference.text,
    ]);
    expect((await open(dir)).list().map(({ text }) => text)).toEqual([
      "We use npm",
    ]);
    expect(a.list(undefined, "legacy")).toEqual([
      expect.objectContaining({
        ...old,
        evidenceStatus: "legacy_unverified",
        provenance: expect.objectContaining({ kind: "legacy_record" }),
      }),
    ]);
    expect(a.delete(old.id, "legacy")).toBe(true);
    expect(a.delete(preference.id, "personal")).toBe(true);
    expect(b.recall()).toHaveLength(1);
    (await open(dir, other)).setEnabled(true);
    expect((await open(link, dir)).enabled).toBe(true);
    expect((await open(dir, other)).recall()).toEqual([]);
    await expect(open()).rejects.toThrow();
  });

  test("screens credential names on capture and recall, even in an existing file", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const secrets = [
      "My AWS_SECRET_ACCESS_KEY is DEMO_NOT_REAL",
      "My PIN is 1234",
      "My passcode is 1234",
      "My database access key is synthetic",
      "My awsSecretAccessKey is synthetic",
      "My databasePassword is DEMO_NOT_REAL",
      "My GitHubToken is DEMO_NOT_REAL",
      "My databasepassword is DEMO_NOT_REAL",
      "My githubtoken is DEMO_NOT_REAL",
    ];
    for (const text of secrets) store.capture(text);
    expect(store.list()).toEqual([]);
    fs.writeFileSync(
      filepath,
      JSON.stringify({
        enabled: true,
        facts: secrets.map((text) => ({
          id: text,
          text,
          createdAt: 1,
          updatedAt: 1,
        })),
      }),
    );
    expect(store.recall()).toEqual([]);
  });

  test("corrections preserve project facts and unrelated personal preferences", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    store.capture("We use TypeScript");
    store.capture("I prefer Python");
    store.capture("I prefer tabs for scripts");
    store.capture("I prefer Python for scripts");
    store.capture("Actually, I prefer Rust");
    expect(
      store
        .list()
        .map(({ text }) => text)
        .sort(),
    ).toEqual([
      "I prefer Python for scripts",
      "I prefer Rust",
      "I prefer tabs for scripts",
      "We use TypeScript",
    ]);
  });

  test("session recall excludes legacy and multi-root sessions with the same first root", async () => {
    const other = fs.mkdtempSync(path.join(dir, "other"));
    const list = path.join(dir, "sessions.json");
    fs.writeFileSync(list, "[]");
    vi.spyOn(paths, "getSessionsListPath").mockReturnValue(list);
    vi.spyOn(paths, "getSessionFilePath").mockImplementation((id) =>
      path.join(dir, `${id}.json`),
    );
    vi.spyOn(paths, "getSessionSearchIndexPath").mockReturnValue(
      path.join(dir, "index.json"),
    );
    const ide = { getWorkspaceDirs: async () => [dir] };
    const multi = { getWorkspaceDirs: async () => [dir, other] };
    const a = await getMemoryStore(ide);
    const ab = await getMemoryStore(multi);
    a.setEnabled(true);
    ab.setEnabled(true);
    const save = (sessionId: string, workspaceKey?: string) =>
      historyManager.save({
        sessionId,
        title: `Match ${sessionId}`,
        workspaceDirectory: dir,
        history: [],
        workspaceKey,
      });
    save("legacy");
    save("single", a.workspaceKey);
    save("multiple", ab.workspaceKey);
    const search = async (current: typeof ide) =>
      (
        await searchSessionsImpl({ query: "Match" }, {
          ide: current,
        } as ToolExtras)
      )[0].content;
    expect(await search(ide)).not.toContain("multiple");
    expect(await search(ide)).not.toContain("legacy");
    expect(await search(ide)).toContain("single");
    expect(await search(multi)).toContain("multiple");
    expect(await search(multi)).not.toContain("single");
    save("legacy", a.workspaceKey);
    save("multiple", a.workspaceKey);
    expect(await search(ide)).not.toContain("legacy");
    expect(await search(ide)).not.toContain("multiple");
  });

  test("captures only explicit composer text, corrects once and checks budget and opt-in at stream time", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    const breakdown = {
      availableTokens: 1000,
      totalTokens: 10,
    } as ContextTokenBreakdown;
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const compile = (text: string, composerText?: string) =>
      assembleChatContext(
        [{ role: "user", content: text }],
        ide,
        model,
        {},
        composerText,
      );
    const send = (text: string) => compile(text, text);
    store.setEnabled(true);
    await compile("We use npm");
    await compile("We use yarn", "We use npm");
    await send("My password is unsafe");
    await send("We use abc\nI prefer tabs");
    await send("Remember https://example.org");
    await send("I prefer German?");
    await assembleChatContext(
      [
        {
          role: "user",
          content: [
            {
              type: "imageUrl",
              imageUrl: { url: "data:image/png;base64,AA==" },
            },
            { type: "text", text: "We use yarn" },
          ],
        },
      ],
      ide,
      model,
      {},
      "We use yarn",
    );
    await assembleChatContext(
      [
        { role: "user", content: "We use yarn" },
        { role: "tool", toolCallId: "search_web", content: "We use npm" },
      ],
      ide,
      model,
      {},
      "We use yarn",
    );
    expect(store.list()).toEqual([]);
    await send("We use npm.");
    const original = store.list()[0];
    const id = original.id;
    await send("We use npm");
    await send("Actually, we use pnpm.");
    const corrected = store.list()[0];
    expect(corrected).toEqual(
      expect.objectContaining({
        text: "we use pnpm",
        replacesId: id,
        evidenceStatus: "user_confirmed",
        provenance: expect.objectContaining({ kind: "direct_user_input" }),
      }),
    );
    expect(corrected.id).not.toBe(id);
    expect(store.list(undefined, "workspace", original.validFrom!)).toEqual([
      expect.objectContaining({ id, text: "We use npm" }),
    ]);
    expect(store.recall("npm", { asOf: original.validFrom! }).map(({ id: factId }) => factId)).toContain(id);
    expect(store.recall("npm")).toHaveLength(0);
    expect(recalledMemory(await send("How is the weather?"))).toEqual([]);
    const question = "Which package manager?";
    const { userMessage } = convertToolCallStatesToSystemCallsAndOutput(
      { role: "assistant", content: "" },
      [
        {
          toolCallId: "web",
          parsedArgs: {},
          toolCall: {
            id: "web",
            type: "function",
            function: { name: "search_web", arguments: "{}" },
          },
          status: "done",
          output: [{ name: "web", description: "result", content: "pnpm" }],
        },
      ],
      new SystemMessageToolCodeblocksFramework(),
    );
    const unrelated: ChatMessage = {
      role: "user",
      content: "How is the weather?",
    };
    expect(
      recalledMemory(
        await assembleChatContext([unrelated, userMessage], ide, model, {}),
      ),
    ).toEqual([]);
    expect(
      recalledMemory(
        await assembleChatContext(
          [unrelated, userMessage],
          ide,
          model,
          {},
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    expect(
      recalledMemory(
        await compile(
          "How is the weather?\nAttached: pnpm",
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    const once = await send(question);
    const stream = async (
      messages: ChatMessage[],
      precompiled: boolean,
      composerText?: string,
    ) => {
      const streamChat = vi.fn(async function* (_messages: ChatMessage[]) {
        yield { role: "assistant", content: "ok" };
      });
      const config = {
        selectedModelByRole: { chat: { ...model, streamChat } },
      };
      const args = [
        { loadConfig: async () => ({ config }) },
        new AbortController(),
        {
          data: {
            messages,
            composerText,
            completionOptions: {},
            messageOptions: { precompiled },
          },
        },
        ide,
      ] as unknown as Parameters<typeof llmStreamChat>;
      await llmStreamChat(...args).next();
      return streamChat.mock.calls[0][0];
    };
    expect(recalledMemory(once)).toEqual(["we use pnpm"]);
    const direct: ChatMessage[] = [{ role: "user", content: question }];
    expect(await stream(once, true, question)).toEqual(once);
    expect(await stream(direct, false, question)).toEqual(once);
    expect(await stream(once, true)).toEqual(direct);
    expect(await stream([unrelated, userMessage], false)).toEqual([
      unrelated,
      userMessage,
    ]);
    expect(
      await stream([once[0], unrelated], true, "How is the weather?"),
    ).toEqual([unrelated]);
    breakdown.availableTokens = 11;
    expect(recalledMemory(await send(question))).toEqual([]);
    store.setEnabled(false);
    breakdown.availableTokens = 1000;
    expect(await stream(once, true, question)).toEqual(direct);
    expect(await stream(direct, false, question)).toEqual(direct);
    expect(recalledMemory(await send("We use yarn"))).toEqual([]);
    expect(store.list()[0].text).toBe("we use pnpm");
  });

  test("recalls by typed text after tool calls and with attachments without capturing", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    store.add("We use pnpm");
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown: {
          availableTokens: 1000,
          totalTokens: 10,
        } as ContextTokenBreakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const question = "Which package manager?";
    const assemble = (
      messages: ChatMessage[],
      recallText?: string,
      mode: "compile" | "precompiled" = "compile",
    ) =>
      assembleChatContext(
        messages,
        ide,
        model,
        {},
        undefined,
        mode,
        undefined,
        recallText,
      );
    const afterTool: ChatMessage[] = [
      { role: "user", content: question },
      { role: "tool", toolCallId: "ls", content: "package.json" },
    ];
    const attached: ChatMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "imageUrl",
            imageUrl: { url: "data:image/png;base64,AA==" },
          },
          { type: "text", text: question },
        ],
      },
    ];
    for (const messages of [afterTool, attached]) {
      const compiled = await assemble(messages, question);
      expect(recalledMemory(compiled)).toEqual(["We use pnpm"]);
      expect(await assemble(compiled, question, "precompiled")).toEqual(
        compiled,
      );
    }
    expect(
      recalledMemory(
        await assemble(
          [
            { role: "user", content: "How is the weather?" },
            { role: "tool", toolCallId: "web", content: "pnpm" },
          ],
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    await assemble([{ role: "user", content: "We use yarn" }], "We use yarn");
    expect(store.list().map(({ text }) => text)).toEqual(["We use pnpm"]);
    store.setEnabled(false);
    expect(await assemble(afterTool, question)).toEqual(afterTool);
  });

  test("recalls the closest facts by meaning and falls back to words", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    const scores: Record<string, number> = {
      "Mobile depends on the legacy login module": 0.9,
      "Accounts live in the gateway": 0.6,
      "Sessions expire hourly": 0.4,
      "Passkeys arrive next year": 0.3,
      "Invoices run nightly": 0.24,
    };
    for (const text of Object.keys(scores)) store.add(text);
    store.add("Remove unused code before a release");
    const embed = vi
      .spyOn(TransformersJsEmbeddingsProvider.prototype, "embed")
      .mockImplementation(async (texts) =>
        texts.map((text) =>
          text === question ? [1, 0] : [scores[text] ?? 0, 0],
        ),
      );
    const question = "clean up the old sign-in code";
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown: {
          availableTokens: 1000,
          totalTokens: 10,
        } as ContextTokenBreakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const recall = async () =>
      recalledMemory(
        await assembleChatContext(
          [{ role: "user", content: question }],
          ide,
          model,
          {},
          question,
        ),
      ).sort();
    const byWord = "Remove unused code before a release";
    const byMeaning = [
      "Accounts live in the gateway",
      "Mobile depends on the legacy login module",
      byWord,
      "Sessions expire hourly",
    ];
    expect(await recall()).toEqual(byMeaning);
    expect(await recall()).toEqual(byMeaning);
    expect(embed.mock.calls.at(-1)![0]).toEqual([question]);

    embed.mockRejectedValue(new Error("model missing"));
    expect(await recall()).toEqual([byWord]);

    vi.useFakeTimers();
    try {
      embed.mockReturnValue(new Promise(() => {}));
      const slow = recall();
      await vi.advanceTimersByTimeAsync(MEMORY_EMBED_TIMEOUT_MS);
      expect(await slow).toEqual([byWord]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("blocks writes, recall and tool access while off", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] };
    const extras = { ide, sessionId: "session-write-1" } as ToolExtras;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    await rememberFactImpl({ fact: "We use yarn" }, extras);
    const [written] = store.list();
    const { id } = written;
    expect(written.provenance).toEqual(
      expect.objectContaining({
        kind: "memory_tool",
        sessionId: "session-write-1",
      }),
    );
    expect((await recallMemoryImpl({}, extras))[0].content).toContain("yarn");
    store.setEnabled(false);
    await expect(
      rememberFactImpl({ fact: "We use npm" }, extras),
    ).rejects.toThrow(/off/);
    await expect(forgetFactImpl({ id }, extras)).rejects.toThrow(/off/);
    await expect(searchSessionsImpl({ query: "yarn" }, extras)).rejects.toThrow(
      /off/,
    );
    expect((await recallMemoryImpl({}, extras))[0].content).not.toContain(
      "yarn",
    );
    expect(() => store.update(id, "Changed")).toThrow(/off/);
    expect(store.list()).toHaveLength(1);
  });

  test("fact persists across store instances (restart) and is deletable", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const fact = store.add("User prefers German explanations", "gui");

    // Simulate restart: a fresh instance reading the same file.
    const reopened = new MemoryStore(filepath);
    expect(reopened.list().map((f) => f.text)).toEqual([
      "User prefers German explanations",
    ]);

    expect(reopened.delete(fact.id)).toBe(true);
    expect(new MemoryStore(filepath).list()).toEqual([]);
    expect(reopened.delete(fact.id)).toBe(false);
  });

  test("update and query filtering", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const fact = store.add("Alienware has 8 GB VRAM");
    store.add("ai-pc has an RTX 4000 Ada");
    store.update(fact.id, "Alienware GPU has 8 GB VRAM");
    expect(store.list("alienware vram")).toHaveLength(1);
    expect(store.list("rtx")).toHaveLength(1);
    expect(store.list("nonexistent")).toEqual([]);
  });

  test("duplicate facts are not stored twice", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const first = store.add("Prefers tabs");
    const second = store.add("prefers tabs");
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  test("re-adding a corrected fact in the same clock tick does not fork history", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const store = new MemoryStore(filepath);
      store.setEnabled(true);
      const original = store.add("We use npm");
      const corrected = store.update(original.id, "We use pnpm");
      const duplicate = store.add("we use pnpm");

      expect(duplicate.id).toBe(corrected.id);
      expect(store.list()).toHaveLength(1);
      expect(store.recall("npm")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });


  test("secrets are refused and never written", () => {
    const store = new MemoryStore(filepath);
    for (const secret of [
      "my api_key = abc123supersecret",
      "token is sk-1234567890abcdefghij",
      "password: hunter2hunter2",
      "-----BEGIN PRIVATE KEY-----",
      "Authorization: Bearer abcdefghijklmnop1234",
      "google key AIza" + "A".repeat(35),
      "gitlab glpat-" + "a".repeat(20),
      "db postgres://user:hunter2pass@host/db",
      "client_secret: abc123supersecret",
    ]) {
      expect(() => store.add(secret)).toThrow(/Refusing to store/);
    }
    expect(store.list()).toEqual([]);
    expect(fs.existsSync(filepath)).toBe(false);
    expect(detectSecret("User likes dark mode")).toBeNull();
  });

  test("isolates agent and task scopes in separate local files", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const agent = store.add(
      "Worker A found the API boundary",
      "tool",
      "agent:worker-a",
      {
        evidenceStatus: "agent_inferred",
        confidence: 0.72,
        provenance: {
          kind: "worker_result",
          recordedAt: Date.now(),
          taskId: "task-17",
          runId: "run-22",
        },
      },
    );
    const task = store.add(
      "Task 17 requires a regression test",
      "tool",
      "task:task-17",
      { evidenceStatus: "user_confirmed", confidence: 1 },
    );

    expect(store.list()).toEqual([]);
    expect(store.recall(undefined, { scope: "agent:worker-a" })).toEqual([
      expect.objectContaining({
        id: agent.id,
        evidenceStatus: "agent_inferred",
        confidence: 0.72,
      }),
    ]);
    expect(store.recall(undefined, { scope: "task:task-17" })).toEqual([
      expect.objectContaining({ id: task.id }),
    ]);
    expect(fs.readdirSync(path.join(dir, "scoped"))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^agent-[a-f0-9]{32}\.json$/),
        expect.stringMatching(/^task-[a-f0-9]{32}\.json$/),
      ]),
    );

    expect(store.delete(agent.id, "agent:worker-a")).toBe(true);
    expect(store.recall(undefined, { scope: "agent:worker-a" })).toEqual([]);
    expect(store.recall(undefined, { scope: "task:task-17" })).toHaveLength(1);
  });

  test("filters memory by evidence metadata and supports bounded semantic recall", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] };
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    const query = "How does the obsolete sign-in bridge work?";
    store.add(
      "The legacy authentication adapter remains for account migration audits",
      "tool",
      "workspace",
      {
        evidenceStatus: "agent_inferred",
        confidence: 0.91,
        provenance: {
          kind: "worker_result",
          recordedAt: Date.now(),
          taskId: "task-42",
          runId: "run-8",
          repository: "akho-backend",
          commit: "a".repeat(40),
          path: "subagents/authentication.ts",
          startLine: 30,
          endLine: 47,
          quote: "The legacy adapter remains available only during migration.",
        },
      },
    );
    store.add(
      "The billing scheduler runs at midnight",
      "tool",
      "workspace",
      {
        evidenceStatus: "user_confirmed",
        provenance: {
          kind: "memory_tool",
          recordedAt: Date.now(),
          taskId: "task-99",
        },
      },
    );
    const embed = vi
      .spyOn(TransformersJsEmbeddingsProvider.prototype, "embed")
      .mockImplementation(async (texts) =>
        texts.map((text) =>
          text === query ? [1, 0] : [0.91, 0],
        ),
      );

    const result = await recallMemoryImpl(
      {
        query,
        evidenceStatus: "agent_inferred",
        taskId: "task-42",
        repository: "akho-backend",
        path: "subagents",
        source: "worker_result",
        minConfidence: "0.8",
      },
      { ide } as ToolExtras,
    );
    const output = result.map(({ content }) => content).join("\n");
    expect(embed).toHaveBeenCalledWith([
      query,
      "The legacy authentication adapter remains for account migration audits",
    ]);
    expect(output).toContain("legacy authentication adapter");
    expect(output).toContain("status=agent_inferred");
    expect(output).toContain("confidence=0.91");
    expect(output).toContain("akho-backend@");
    expect(output).toContain("subagents/authentication.ts:30-47");
    expect(output).toContain("quote=The legacy adapter remains available only during migration.");
    expect(output).not.toContain("billing scheduler");
  });

  test("keeps session proposals untrusted until accepted and scrubs provenance when forgotten", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    store.recordSession(
      {
        sessionId: "session-7",
        title: "Architecture review",
        dateCreated: new Date().toISOString(),
        workspaceDirectory: dir,
        messageCount: 12,
      },
      {
        summary: "Reviewed the architecture",
        facts: [{ text: "The service uses a local SQLite index" }],
      },
    );

    const [suggestion] = store.suggestions();
    expect(suggestion).toEqual(
      expect.objectContaining({
        evidenceStatus: "model_proposed",
        provenance: expect.objectContaining({
          kind: "model_proposal",
          sessionId: "session-7",
        }),
      }),
    );
    expect(store.recall("SQLite")).toEqual([]);

    const accepted = store.keepSuggestion(suggestion.id);
    expect(accepted).toEqual(
      expect.objectContaining({
        evidenceStatus: "user_confirmed",
        provenance: expect.objectContaining({
          kind: "session_review",
          sessionId: "session-7",
          sessionTitle: "Architecture review",
        }),
      }),
    );
    expect(store.recall("SQLite")).toHaveLength(1);

    store.forgetSession("session-7");
    const forgotten = store.list()[0];
    expect(forgotten.sessionId).toBeUndefined();
    expect(forgotten.provenance?.sessionId).toBeUndefined();
    expect(forgotten.provenance?.sessionTitle).toBeUndefined();
    expect(forgotten.provenance?.kind).toBe("session_review");
  });

  test("forgets session provenance from agent/task memory files too", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] };
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    store.add(
      "Task evidence from a reviewed session",
      "tool",
      "task:task-8",
      {
        evidenceStatus: "agent_inferred",
        provenance: {
          kind: "worker_result",
          recordedAt: Date.now(),
          sessionId: "session-private",
          sessionTitle: "Sensitive session title",
          taskId: "task-8",
        },
      },
    );

    forgetSessionMemory("session-private");
    const [remaining] = store.recall(undefined, { scope: "task:task-8" });
    expect(remaining.provenance?.sessionId).toBeUndefined();
    expect(remaining.provenance?.sessionTitle).toBeUndefined();
    expect(remaining.provenance?.taskId).toBe("task-8");
  });

  test("forgets an entire fact correction lineage", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const first = store.add("We use npm");
    const second = store.update(first.id, "We use pnpm");
    const third = store.update(second.id, "We use bun");

    expect(store.list().map(({ id }) => id)).toEqual([third.id]);
    expect(store.delete(third.id)).toBe(true);
    expect(store.list()).toEqual([]);
  });

  test("promotes an accepted proposal, keeps expired intervals expired, exact id filters", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const proposed = store.add("We use pnpm", "tool", "workspace", {
      evidenceStatus: "model_proposed",
      confidence: 0.4,
      provenance: { kind: "model_proposal", recordedAt: 1, sessionId: "session-1" },
    });
    expect(store.recall("pnpm")).toEqual([]);
    const accepted = store.add("We use pnpm", "gui", "workspace", {
      evidenceStatus: "user_confirmed",
      provenance: { kind: "settings", recordedAt: 2, sessionId: "session-1" },
    });
    expect(accepted.id).toBe(proposed.id);
    expect(store.recall("pnpm")).toHaveLength(1);
    expect(store.recall("npm")).toEqual([]);
    expect(store.recall(undefined, { sessionId: "session" })).toEqual([]);
    expect(store.recall(undefined, { sessionId: "session-1" })).toHaveLength(1);
    const raw = JSON.parse(fs.readFileSync(filepath, "utf8"));
    raw.facts[0].validFrom = 100;
    raw.facts[0].validTo = 100;
    fs.writeFileSync(filepath, JSON.stringify(raw));
    expect(store.list()).toEqual([]);
    expect(store.recall()).toEqual([]);
  });

  test("corrupt file is moved aside, not silently destroyed", () => {
    fs.writeFileSync(filepath, "{not json");
    const store = new MemoryStore(filepath);
    expect(store.list()).toEqual([]);
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.includes(".corrupt-"));
    expect(backups).toHaveLength(1);
    // Store still works afterwards.
    store.setEnabled(true);
    store.add("Recovered fact");
    expect(store.list()).toHaveLength(1);
  });
});
