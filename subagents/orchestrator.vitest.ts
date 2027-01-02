import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { CapacitySnapshot } from "../internal/subagents/capacityTelemetry";

import { WorkerJournal } from "./journal";
import {
  cancelAllSubagents,
  cancelSubagentsForSession,
  isLocalModel,
  fleetMachineForModel,
  modelLocation,
  providerConcurrency,
  registerOrchestrator,
  SubagentOrchestrator,
  workerMaxOutputTokens,
  WorkerToolExecutor,
} from "./orchestrator";
import { resolveModelOrigin } from "../internal/llm/modelOrigin";
import { deriveAttemptId, deriveRepairAttemptId, parseWorkerRunSnapshot } from "../internal/subagents/workerResult";
import { inferenceRequestContext } from "../internal/llm/localInference";

type Turn =
  | { text: string }
  | { tool: string; args: Record<string, unknown> }
  | { hang: true };

function fakeLlm(turns: Turn[], providerName = "ollama") {
  let index = 0;
  return {
    title: "Fake Local",
    model: "fake-local",
    providerName,
    apiBase: "http://localhost:11434",
    contextLength: 32768,
    countTokens: (text: string) => Math.ceil(text.length / 4),
    async *streamChat(
      _messages: unknown,
      signal: AbortSignal,
    ): AsyncGenerator<unknown, unknown> {
      const turn = turns[Math.min(index++, turns.length - 1)];
      if ("hang" in turn) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { role: "assistant", content: "" };
      }
      if ("tool" in turn) {
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${index}`,
              type: "function",
              function: {
                name: turn.tool,
                arguments: JSON.stringify(turn.args),
              },
            },
          ],
        };
      } else {
        yield { role: "assistant", content: turn.text };
      }
      return { role: "assistant", content: "" };
    },
  } as never;
}

const submitTurn: Turn = {
  tool: "submit_result",
  args: {
    summary: "Found the dispatch",
    findings: [
      {
        claim: "callTool dispatches built-ins",
        evidence: [
          {
            path: "backend/tools/callTool.ts",
            line: 410,
            observation: "switch on function name",
          },
        ],
      },
    ],
    filesRead: ["backend/tools/callTool.ts"],
    blockers: [],
  },
};

const dirs: string[] = [];
function recordDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-runs-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeOrchestrator(
  turns: Turn[],
  options: {
    executeTool?: WorkerToolExecutor;
    providerName?: string;
    runTimeoutMs?: number;
    maxStepsPerWorker?: number;
    submitAfterToolSteps?: number;
    maxContextTokens?: number;
    journal?: WorkerJournal;
    recordDir?: string;
    runId?: string;
    fence?: () => boolean;
  } = {},
) {
  const snapshots: unknown[] = [];
  const orchestrator = new SubagentOrchestrator({
    llm: fakeLlm(turns, options.providerName),
    tools: [],
    executeTool:
      options.executeTool ?? (async () => "tool output with evidence"),
    recordDir: options.recordDir ?? recordDir(),
    runId: options.runId,
    runTimeoutMs: options.runTimeoutMs,
    maxStepsPerWorker: options.maxStepsPerWorker,
    submitAfterToolSteps: options.submitAfterToolSteps,
    maxContextTokens: options.maxContextTokens,
    journal: options.journal,
    fence: options.fence,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });
  return { orchestrator, snapshots };
}

describe("SubagentOrchestrator", () => {
  it("runs one worker to a typed result and persists the run record", async () => {
    const { orchestrator } = makeOrchestrator([
      { tool: "grep_search", args: { query: "callTool" } },
      submitTurn,
    ]);
    const snapshot = await orchestrator.startRun(
      [{ title: "Trace", prompt: "Find callTool dispatch" }],
      { sessionId: "s1", toolCallId: "t1" },
    );
    expect(snapshot.workers).toHaveLength(1);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("completed");
    expect(worker.result?.status).toBe("completed");
    expect(worker.result?.findings[0].evidence[0].line).toBe(410);
    expect(worker.toolsCalled).toContain("grep_search");
    expect(worker.toolsAllowed.length).toBeLessThanOrEqual(8);
  });

  it("stamps attemptId on snapshot result and journal gap-A", async () => {
    const dir = recordDir();
    const journal = new WorkerJournal(dir);
    const { orchestrator, snapshots } = makeOrchestrator([submitTurn], { journal, runId: "run-gap-a" });
    const snapshot = await orchestrator.startRun([{ workerId: "w1", title: "Trace", prompt: "Find" }], { sessionId: "s-a" });
    const attemptId = deriveAttemptId("run-gap-a", "w1", 1);
    expect(snapshot.workers[0].attemptId).toBe(attemptId);
    expect((snapshot.workers[0].result as { attemptId?: string })?.attemptId).toBe(attemptId);
    expect((snapshots.at(-1) as typeof snapshot).workers[0].attemptId).toBe(attemptId);
    const events = journal.readAll().filter((e) => e.type === "worker_state");
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => (e.payload.workers as Array<{ attemptId?: string }>)[0].attemptId === attemptId)).toBe(true);
    expect(deriveRepairAttemptId("run-gap-a", "w1", 1, 1)).not.toBe(attemptId);
    expect(deriveRepairAttemptId("run-gap-a", "w1", 1, 2)).not.toBe(deriveRepairAttemptId("run-gap-a", "w1", 1, 1));
  });

  it("defers completed publication until sequential fence acceptance gap-B", async () => {
    const dir = recordDir();
    const journal = new WorkerJournal(dir);
    let current = true;
    const { orchestrator, snapshots } = makeOrchestrator([submitTurn], { journal, runId: "run-gap-b", fence: () => current });
    const snapshot = await orchestrator.startRun([{ workerId: "w1", title: "Trace", prompt: "Find" }], { sessionId: "s-b" });
    expect(snapshot.workers[0].status).toBe("completed");
    const published = snapshots as Array<typeof snapshot>;
    expect(published.some((snap) => snap.workers[0].status === "completed")).toBe(false);
    expect(published.at(-1)?.workers[0].status).toBe("verifying");
    expect(published.at(-1)?.workers[0].result).toBeUndefined();
    expect(journal.readAll().some((e) => JSON.stringify(e.payload).includes('"completed"'))).toBe(false);
    current = false;
    const expired = makeOrchestrator([submitTurn], { journal, runId: "run-gap-b2", fence: () => current });
    const unknown = await expired.orchestrator.startRun([{ workerId: "w1", title: "Trace", prompt: "Find" }], { sessionId: "s-b2" });
    expect(unknown.workers[0].status).toBe("unknown");
    expect(unknown.workers[0].result?.status).toBe("blocked");
  });

  it("expired fence blocks worker tool execution, late write never runs", async () => {
    let executions = 0;
    const { orchestrator } = makeOrchestrator(
      [{ tool: "grep_search", args: { query: "callTool" } }, submitTurn],
      { fence: () => false, executeTool: async () => { executions++; return "late write"; } },
    );
    const snapshot = await orchestrator.startRun(
      [{ workerId: "w-expired", title: "Trace", prompt: "Find callTool" }],
      { sessionId: "s-expired" },
    );
    expect(executions).toBe(0);
    expect(snapshot.workers[0].status).toBe("unknown");
    expect(snapshot.workers[0].result?.status).toBe("blocked");
  });

  it("does not execute a repeated identical read, it forces submit with gathered evidence", async () => {
    let executions = 0;
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "read_file", args: { filepath: "backend/tools/callTool.ts" } },
        { tool: "read_file", args: { filepath: "backend/tools/callTool.ts" } },
        submitTurn,
      ],
      {
        executeTool: async () => {
          executions++;
          return "line 410 switch on function name";
        },
      },
    );
    const snapshot = await orchestrator.startRun(
      [{ title: "Trace", prompt: "Find callTool dispatch" }],
      { sessionId: "s-dup", toolCallId: "t-dup" },
    );
    expect(executions).toBe(1);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.findings).toHaveLength(1);
  });

  it("merges parallel single-worker snapshots sharing one run id", async () => {
    const dir = recordDir();
    const first = makeOrchestrator([submitTurn], {
      recordDir: dir,
      runId: "plan-shared",
    });
    const second = makeOrchestrator([submitTurn], {
      recordDir: dir,
      runId: "plan-shared",
    });
    await Promise.all([
      first.orchestrator.startRun([
        { title: "One", prompt: "one", workerId: "task-one" },
      ]),
      second.orchestrator.startRun([
        { title: "Two", prompt: "two", workerId: "task-two" },
      ]),
    ]);
    const record = JSON.parse(
      fs.readFileSync(path.join(dir, "plan-shared.json"), "utf8"),
    );
    expect(
      record.workers
        .map((worker: { workerId: string }) => worker.workerId)
        .sort(),
    ).toEqual(["task-one", "task-two"]);
  });

  it("forces a submit-only phase after 6 tool steps without repeating identical reads", async () => {
    const offered: string[][] = [];
    let index = 0;
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        _messages: unknown,
        _signal: AbortSignal,
        options: { tools: { function: { name: string } }[] },
      ): AsyncGenerator<unknown, unknown> {
        const names = options.tools.map((tool) => tool.function.name);
        offered.push(names);
        index++;
        const submitOnly = names.length === 1 && names[0] === "submit_result";
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${index}`,
              type: "function",
              function: submitOnly
                ? {
                    name: "submit_result",
                    arguments: JSON.stringify(
                      (submitTurn as { args: unknown }).args,
                    ),
                  }
                : {
                    name: "grep_search",
                    arguments: JSON.stringify({ query: "x" }),
                  },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [
        {
          type: "function",
          function: { name: "grep_search", parameters: {} },
        } as never,
      ],
      executeTool: async () => "evidence line",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      { title: "Loop", prompt: "keep searching" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(offered[offered.length - 1]).toEqual(["submit_result"]);
    expect(
      snapshot.workers[0].toolsCalled.filter((n) => n === "grep_search"),
    ).toHaveLength(1);
  });

  it("caps a batched tool turn at the remaining tool budget", async () => {
    let index = 0;
    let executed = 0;
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(): AsyncGenerator<unknown, unknown> {
        index++;
        yield {
          role: "assistant",
          content: "",
          toolCalls:
            index === 1
              ? [1, 2, 3, 4].map((n) => ({
                  id: `call-${n}`,
                  type: "function",
                  function: {
                    name: "grep_search",
                    arguments: JSON.stringify({ query: `x${n}` }),
                  },
                }))
              : [
                  {
                    id: "call-submit",
                    type: "function",
                    function: {
                      name: "submit_result",
                      arguments: JSON.stringify(
                        (submitTurn as { args: unknown }).args,
                      ),
                    },
                  },
                ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [
        {
          type: "function",
          function: { name: "grep_search", parameters: {} },
        } as never,
      ],
      executeTool: async () => {
        executed++;
        return "evidence line";
      },
      recordDir: recordDir(),
      maxStepsPerWorker: 6,
      submitAfterToolSteps: 2,
    });
    const snapshot = await orchestrator.startRun([
      { title: "Batch", prompt: "search" },
    ]);
    expect(executed).toBe(2);
    expect(
      snapshot.workers[0].toolsCalled.filter((n) => n === "grep_search"),
    ).toHaveLength(2);
    expect(snapshot.workers[0].status).toBe("completed");
  });

  it("repairs a provider-truncated submit instead of failing", async () => {
    let index = 0;
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(): AsyncGenerator<unknown, unknown> {
        index++;
        if (index === 1) {
          throw new Error(
            'HTTP 500: llama-server returned invalid tool call arguments for "submit_result": unexpected end of JSON input',
          );
        }
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-2",
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify(
                  (submitTurn as { args: unknown }).args,
                ),
              },
            },
          ],
        };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [],
      executeTool: async () => "evidence",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      { title: "Truncated", prompt: "submit" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].validationFailures).toBe(1);
  });

  it("queues local workers serially and shows queued state first", async () => {
    const { orchestrator, snapshots } = makeOrchestrator([
      submitTurn,
      submitTurn,
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "A", prompt: "a" },
      { title: "B", prompt: "b" },
    ]);
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "completed",
      "completed",
    ]);
    const first = snapshots[0] as typeof snapshot;
    expect(first.workers.map((w) => w.status)).toEqual(["queued", "queued"]);
    expect(providerConcurrency({ providerName: "ollama" }, 3)).toBe(1);
    // Missing telemetry is capacity one for cloud too (issue #21).
    expect(providerConcurrency({ providerName: "openai" }, 3)).toBe(1);
    const trusted = {
      schemaVersion: 1 as const,
      kind: "model-host" as const,
      poolKey: "model-host:cloud:openai",
      origin: "cloud" as const,
      capacity: 3,
      status: "trusted" as const,
      reasons: [],
      source: "config:test",
      explanation: "Capacity 3",
    };
    expect(
      providerConcurrency(
        { providerName: "openai", apiBase: "https://api.openai.com/v1" },
        3,
        trusted,
      ),
    ).toBe(3);
    expect(
      providerConcurrency(
        { providerName: "ollama", apiBase: "http://localhost:11434" },
        3,
        {
          ...trusted,
          poolKey: "model-host:local:local-host",
          origin: "local" as const,
        },
      ),
    ).toBe(1);

    // Ollama reached through an SSH forward is remote worker capacity,
    // even though the forwarded API endpoint is loopback on this machine.
    const sshModel = {
      providerName: "ollama",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh" as const,
    };
    expect(isLocalModel(sshModel)).toBe(false);
    expect(
      providerConcurrency(sshModel, 3, {
        ...trusted,
        poolKey: "model-host:ssh:ai-pc",
        origin: "ssh" as const,
      }),
    ).toBe(3);
  });

  it("uses endpoint origin before provider fallback for locality", () => {
    expect(
      isLocalModel({
        providerName: "ollama",
        apiBase: "https://self-hosted.example.test/v1",
      }),
    ).toBe(false);
    expect(
      isLocalModel({
        providerName: "custom-openai-compatible",
        apiBase: "http://localhost:11434/v1",
      }),
    ).toBe(true);
    // Provider metadata remains a fallback only when no endpoint is
    // configured; the shared model-kind classifier owns this mapping.
    expect(isLocalModel({ providerName: "ollama" })).toBe(true);
  });

  it("blocks non-allowlisted tools with a typed blocker path, no dialog", async () => {
    const seen: string[] = [];
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "run_terminal_command", args: { command: "rm -rf /" } },
        { tool: "delegate_research", args: { tasks: [] } },
        submitTurn,
      ],
      {
        executeTool: async (name) => {
          seen.push(name);
          return "should not run";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Escape", prompt: "try to escape" },
    ]);
    expect(seen).toEqual([]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].toolsCalled).toContain("run_terminal_command");
  });

  it("repairs evidence-required results with a bounded packet after a guessed submit", async () => {
    const executed: string[] = [];
    const { orchestrator } = makeOrchestrator(
      [
        {
          tool: "submit_result",
          args: {
            summary: "Guessed",
            findings: [{ claim: "high issue", evidence: [] }],
            filesRead: [],
            blockers: [],
          },
        },
        {
          tool: "submit_result",
          args: {
            summary: "Found the dispatch",
            findings: [
              {
                claim: "callTool dispatches built-ins",
                evidence: [
                  {
                    path: "backend/tools/callTool.ts",
                    line: 1,
                    observation: "exported function in packet",
                  },
                ],
              },
            ],
            filesRead: ["backend/tools/callTool.ts"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name) => {
          executed.push(name);
          if (name === "file_glob_search") return "backend/tools/callTool.ts";
          if (name === "read_file_range")
            return "export function callTool() {}";
          return "tool output";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review",
        prompt:
          "Review backend tools. Return exact file evidence and severity.",
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].validationFailures).toBe(1);
    expect(executed).toEqual(["file_glob_search", "read_file_range"]);
    expect(snapshot.workers[0].toolsCalled).toContain("read_file_range");
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/callTool.ts",
    ]);
  });

  it("gathers packet evidence for GUI Plan wording: with file evidence, cite exact evidence", async () => {
    const executed: string[] = [];
    const { orchestrator } = makeOrchestrator(
      [{ text: "Frontend review pending file evidence. No files inspected yet." }, submitTurn],
      {
        executeTool: async (name) => {
          executed.push(name);
          if (name === "file_glob_search") return "backend/tools/callTool.ts";
          if (name === "read_file_range") return "export function callTool() {}";
          return "tool output";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review frontend with file evidence",
        prompt:
          "Review frontend with file evidence. Investigate only this slice. Cite exact evidence, severity, and a prioritized recommendation. Acceptance criteria: Exact evidence cited or explicit blocker recorded",
      },
    ]);
    expect(executed).toContain("read_file_range");
    expect(snapshot.workers[0].toolsCalled).toContain("read_file_range");
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/callTool.ts",
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
  });

  it("blocks evidence-required results when the packet cannot gather evidence", async () => {
    const guessed: Turn = {
      tool: "submit_result",
      args: {
        summary: "Guessed",
        findings: [{ claim: "high issue", evidence: [] }],
        filesRead: [],
        blockers: [],
      },
    };
    const { orchestrator } = makeOrchestrator([guessed, guessed, guessed], {
      executeTool: async (name) =>
        name === "file_glob_search"
          ? "The glob search returned no results."
          : "0 entries (files and folders) in . (complete)\nNo files/folders found in .",
    });
    const snapshot = await orchestrator.startRun([
      {
        title: "Review",
        prompt: "Review backend. Return exact file evidence and severity.",
      },
    ]);
    expect(snapshot.workers[0].status).toBe("blocked");
    expect(snapshot.workers[0].result?.status).toBe("blocked");
    expect(snapshot.workers[0].result?.findings).toEqual([]);
    expect(snapshot.workers[0].result?.blockers.join(" ")).toContain(
      "evidence packet",
    );
    expect(snapshot.workers[0].toolsCalled).toContain("file_glob_search");
  });

  it("discards fabricated citations after a real read and failed repair", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "read_file", args: { filepath: "backend/tools/index.ts" } },
        {
          tool: "submit_result",
          args: {
            summary: "Fabricated",
            findings: [
              {
                claim: "invented",
                evidence: [
                  {
                    path: "backend/tools/never-read.ts",
                    line: 1,
                    observation: "invented",
                  },
                ],
              },
            ],
            filesRead: ["backend/tools/never-read.ts"],
            blockers: [],
          },
        },
      ],
      { executeTool: async () => "real inspected content" },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review",
        prompt: "Review backend. Return exact file evidence.",
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/index.ts",
    ]);
    expect(JSON.stringify(snapshot.workers[0].result)).not.toContain(
      "never-read",
    );
    expect(snapshot.workers[0].result?.summary).toContain(
      "no concrete finding",
    );
    expect(snapshot.workers[0].result?.blockers).toEqual([]);
    expect(snapshot.workers[0].validationFailures).toBe(1);
  });

  it("does not verify a fabricated path that only shares a suffix with a read file", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "read_file", args: { filepath: "backend/tools/index.ts" } },
        {
          tool: "submit_result",
          args: {
            summary: "Fabricated suffix",
            findings: [
              {
                claim: "invented",
                evidence: [
                  {
                    path: "mirror/backend/tools/index.ts",
                    line: 1,
                    observation: "invented",
                  },
                ],
              },
            ],
            filesRead: ["mirror/backend/tools/index.ts"],
            blockers: [],
          },
        },
      ],
      { executeTool: async () => "real inspected content" },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review",
        prompt: "Review backend. Return exact file evidence.",
      },
    ]);
    expect(JSON.stringify(snapshot.workers[0].result)).not.toContain(
      "mirror/backend",
    );
    expect(snapshot.workers[0].result?.summary).toContain(
      "no concrete finding",
    );
  });

  it("completes truthfully from inspected files after empty findings and failed repair", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "read_file", args: { filepath: "backend/tools/index.ts" } },
        {
          tool: "submit_result",
          args: {
            summary: "No evidence",
            findings: [{ claim: "unsupported", evidence: [] }],
            filesRead: [],
            blockers: [],
          },
        },
      ],
      { executeTool: async () => "real inspected content" },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review",
        prompt: "Review backend. Return exact file evidence.",
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/index.ts",
    ]);
    expect(snapshot.workers[0].result?.summary).toContain(
      "no concrete finding",
    );
    expect(snapshot.workers[0].result?.summary).not.toContain(
      "did not inspect",
    );
    expect(snapshot.workers[0].result?.blockers).toEqual([]);
    expect(snapshot.workers[0].validationFailures).toBe(1);
  });

  it("strips unverified evidence and marker findings when verified evidence remains", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "file_glob_search", args: { pattern: "docs/**/*" } },
        { tool: "grep_search", args: { query: "adapter" } },
        {
          tool: "read_file_range",
          args: { filepath: "docs/adapter-card-template.md", startLine: 1, endLine: 70 },
        },
        {
          tool: "read_file_range",
          args: { filepath: "docs/adapters.md", startLine: 1, endLine: 70 },
        },
        {
          tool: "submit_result",
          args: {
            summary: "Docs inspected",
            findings: [
              {
                claim: "adapters doc lists adapters",
                evidence: [
                  {
                    path: "docs/adapters.md",
                    line: 1,
                    observation: "adapter heading",
                  },
                  {
                    path: "docs/never-read.md",
                    line: 9,
                    observation: "invented location",
                  },
                ],
              },
              {
                claim: "invented finding",
                evidence: [
                  {
                    path: "docs/never-read.md",
                    line: 3,
                    observation: "invented location",
                  },
                ],
              },
              {
                claim: "---",
                evidence: [
                  {
                    path: "docs/adapters.md",
                    line: 2,
                    observation: "marker noise",
                  },
                ],
              },
            ],
            filesRead: ["docs/adapters.md"],
            blockers: [],
          },
        },
      ],
      { executeTool: async () => "real inspected docs content" },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt:
          "Review docs with file evidence. Acceptance criteria: Exact evidence cited or explicit blocker recorded",
      },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("completed");
    expect(worker.result?.status).toBe("completed");
    expect(worker.result?.filesRead).toEqual([
      "docs/adapter-card-template.md",
      "docs/adapters.md",
    ]);
    expect(worker.result?.findings).toEqual([
      {
        claim: "adapters doc lists adapters",
        evidence: [
          {
            path: "docs/adapters.md",
            line: 1,
            observation: "adapter heading",
            verified: true,
          },
        ],
      },
    ]);
    expect(JSON.stringify(worker.result)).not.toContain("never-read");
    expect(worker.result?.summary).not.toContain("did not inspect");
    expect(worker.result?.blockers).toEqual([]);
  });

  it("completes truthfully from inspected files when all evidence is unverified", async () => {
    const fabricatedSubmit: Turn = {
      tool: "submit_result",
      args: {
        summary: "Docs inspected",
        findings: [
          {
            claim: "invented finding",
            evidence: [
              {
                path: "docs/never-read.md",
                line: 9,
                observation: "invented location",
              },
            ],
          },
        ],
        filesRead: ["docs/never-read.md"],
        blockers: [],
      },
    };
    const { orchestrator } = makeOrchestrator(
      [
        {
          tool: "read_file_range",
          args: { filepath: "docs/adapter-card-template.md", startLine: 1, endLine: 70 },
        },
        {
          tool: "read_file_range",
          args: { filepath: "docs/adapters.md", startLine: 1, endLine: 70 },
        },
        fabricatedSubmit,
        fabricatedSubmit,
      ],
      { executeTool: async () => "real inspected docs content" },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt:
          "Review docs with file evidence. Acceptance criteria: Exact evidence cited or explicit blocker recorded",
      },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("completed");
    expect(worker.result?.status).toBe("completed");
    expect(worker.result?.filesRead).toEqual([
      "docs/adapter-card-template.md",
      "docs/adapters.md",
    ]);
    expect(JSON.stringify(worker.result)).not.toContain("never-read");
    expect(worker.result?.summary).toContain("no concrete finding");
    expect(worker.result?.summary).not.toContain("did not inspect");
    expect(worker.result?.blockers).toEqual([]);
    expect(worker.result?.findings).toHaveLength(1);
    expect(
      worker.result?.findings[0].evidence.map((evidence) => evidence.path),
    ).toEqual(["docs/adapter-card-template.md", "docs/adapters.md"]);
    expect(
      worker.result?.findings[0].evidence.every(
        (evidence) => evidence.verified === true,
      ),
    ).toBe(true);
  });

  it("forces read tools, then packet evidence, then submit-only after prose", async () => {
    const offered: string[][] = [];
    const toolChoices: unknown[] = [];
    const prompts: string[] = [];
    const executed: Array<[string, Record<string, unknown>]> = [];
    let index = 0;
    const llm = {
      title: "Fake Small",
      model: "fake-small",
      providerName: "llamarack",
      apiBase: "http://llamarack:8000/v1/",
      origin: "local",
      originName: "llamarack",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: unknown, _signal: AbortSignal, options: any) {
        index++;
        offered.push(options.tools.map((tool: any) => tool.function.name));
        toolChoices.push(options.toolChoice);
        prompts.push(JSON.stringify(messages));
        if (index === 1) {
          yield {
            role: "assistant",
            content: "I cannot use tools, here is prose.",
          };
        } else {
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call-submit",
                type: "function",
                function: {
                  name: "submit_result",
                  arguments: JSON.stringify({
                    summary: "Orchestrator inspected",
                    findings: [
                      {
                        claim: "Orchestrator file exists",
                        evidence: [
                          {
                            path: "subagents/orchestrator.ts",
                            line: 1,
                            observation: "first packet line",
                          },
                        ],
                      },
                    ],
                    filesRead: ["subagents/orchestrator.ts"],
                    blockers: [],
                  }),
                },
              },
            ],
          };
        }
        return { role: "assistant", content: "" };
      },
    } as never;
    const readTools = [
      "ls",
      "grep_search",
      "file_glob_search",
      "read_file",
      "read_file_range",
    ].map(
      (name) =>
        ({ type: "function", function: { name, parameters: {} } }) as never,
    );
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: readTools,
      executeTool: async (name, args) => {
        executed.push([name, args]);
        if (name === "file_glob_search")
          return "subagents/orchestrator.ts\nsubagents/journal.ts";
        if (name === "read_file_range")
          return 'import { randomUUID } from "node:crypto";\nsecond line';
        return "unused";
      },
      verifyEvidenceFile: async () => 100,
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      {
        title: "Review subagents",
        prompt: "Review the subagents folder. Return exact file evidence.",
      },
    ]);
    const worker = snapshot.workers[0];
    expect(offered[0]).toEqual([
      "ls",
      "grep_search",
      "file_glob_search",
      "read_file",
      "read_file_range",
    ]);
    expect(toolChoices[0]).toBe("required");
    expect(offered[1]).toEqual(["submit_result"]);
    expect(toolChoices[1]).toBe("required");
    expect(executed[0]).toEqual([
      "file_glob_search",
      { pattern: "subagents/**/*" },
    ]);
    expect(executed[1][0]).toBe("read_file_range");
    expect(prompts[1]).toContain("subagents/orchestrator.ts");
    expect(prompts[1]).toContain("1: import");
    expect(prompts[1]).toContain("Cite only packet/inspected paths");
    expect(worker.status).toBe("completed");
    expect(worker.modelLocation).toBe("Local");
    expect(worker.fleet?.origin).toBe("local");
    expect(worker.fleet?.machine).toBe("Local");
    expect(worker.result?.filesRead).toEqual([
      "subagents/journal.ts",
      "subagents/orchestrator.ts",
    ]);
    expect(worker.result?.findings[0].evidence[0].verified).toBe(true);
  });

  it("packet falls back to ls and read when glob is not advertised", async () => {
    const executed: string[] = [];
    const llm = fakeLlm([
      { text: "prose only" },
      {
        tool: "submit_result",
        args: {
          summary: "Listed",
          findings: [
            {
              claim: "present",
              evidence: [
                { path: "src/present.ts", line: 1, observation: "export" },
              ],
            },
          ],
          filesRead: ["src/present.ts"],
          blockers: [],
        },
      },
    ]);
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: ["ls", "read_file_range"].map(
        (name) =>
          ({ type: "function", function: { name, parameters: {} } }) as never,
      ),
      executeTool: async (name) => {
        executed.push(name);
        return name === "ls"
          ? "1 entries (files and folders) in src (showing 1-1 of 1, complete)\npresent.ts"
          : "export const present = true;";
      },
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      {
        title: "Review src",
        prompt: "Review the src folder. Return exact file evidence.",
      },
    ]);
    expect(executed).toEqual(["ls", "read_file_range"]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual(["src/present.ts"]);
  });

  it("packet discovers a present file when the named relevant file is absent", async () => {
    const executed: string[] = [];
    const { orchestrator } = makeOrchestrator(
      [
        { text: "prose only" },
        {
          tool: "submit_result",
          args: {
            summary: "Present inspected",
            findings: [
              {
                claim: "present",
                evidence: [
                  { path: "src/present.ts", line: 1, observation: "export" },
                ],
              },
            ],
            filesRead: ["src/present.ts"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name, args) => {
          executed.push(
            `${name}:${String(args.filepath ?? args.pattern ?? "")}`,
          );
          if (
            name === "read_file_range" &&
            args.filepath === "src/missing.ts"
          ) {
            return "src/missing.ts does not exist";
          }
          if (name === "file_glob_search") return "src/present.ts";
          return "export const present = true;";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review missing",
        prompt: "Inspect `src/missing.ts`. Return exact file evidence.",
      },
    ]);
    expect(executed).toEqual([
      "read_file_range:src/missing.ts",
      "file_glob_search:**/*",
      "read_file_range:src/present.ts",
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual(["src/present.ts"]);
  });

  it("reads searched candidates deterministically when an evidence worker never reads", async () => {
    const executed: Array<[string, Record<string, unknown>]> = [];
    const emptySubmit: Turn = {
      tool: "submit_result",
      args: {
        summary: "Docs reviewed",
        findings: [{ claim: "docs look fine", evidence: [] }],
        filesRead: [],
        blockers: [],
      },
    };
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "ls", args: { dirPath: "docs" } },
        { tool: "file_glob_search", args: { pattern: "docs/**/*" } },
        { tool: "ls", args: { dirPath: ".", limit: 5 } },
        { tool: "grep_search", args: { query: "guide" } },
        emptySubmit,
        {
          tool: "submit_result",
          args: {
            summary: "Docs guide inspected",
            findings: [
              {
                claim: "guide documents setup",
                evidence: [
                  {
                    path: "docs/guide.md",
                    line: 1,
                    observation: "setup heading",
                  },
                ],
              },
            ],
            filesRead: ["docs/guide.md"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name, args) => {
          executed.push([name, args]);
          if (name === "ls" && args.dirPath === "docs")
            return "5 entries (files and folders) in docs (showing 1-5 of 5, complete)\nguide.md\n.env\nimage.png\nsecret-token.json\n../outside.md";
          if (name === "file_glob_search")
            return "docs/guide.md\ndocs/.env\ndocs/image.png\n/etc/passwd\nsrc/other.ts";
          if (name === "ls")
            return "2 entries (files and folders) in . (showing 1-2 of 2, complete)\ndocs\nsrc";
          if (name === "grep_search")
            return "./docs/guide.md\n  # Setup guide\n./docs/secret-token.json\n  token value";
          if (name === "read_file_range")
            return "# Setup guide\nInstall steps follow.";
          return "tool output";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt: "Review docs with file evidence. Acceptance criteria: file evidence cited.",
        paths: [],
      },
    ]);
    const worker = snapshot.workers[0];
    const reads = executed.filter(([name]) => name.startsWith("read_file"));
    expect(worker.status).toBe("completed");
    expect(worker.result?.filesRead).toEqual(["docs/guide.md"]);
    expect(worker.result?.findings[0].evidence[0].verified).toBe(true);
    expect(reads).toEqual([
      ["read_file_range", { filepath: "docs/guide.md", startLine: 1, endLine: 70 }],
    ]);
    expect(worker.toolsCalled).toContain("read_file_range");
    expect(worker.validationFailures).toBe(1);
  });

  it("blocks truthfully with searched evidence when no readable candidate exists", async () => {
    const executed: Array<[string, Record<string, unknown>]> = [];
    const emptySubmit: Turn = {
      tool: "submit_result",
      args: {
        summary: "Docs reviewed",
        findings: [{ claim: "docs look fine", evidence: [] }],
        filesRead: [],
        blockers: ["cannot inspect docs"],
      },
    };
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "ls", args: { dirPath: "docs" } },
        { tool: "file_glob_search", args: { pattern: "docs/**/*" } },
        { tool: "grep_search", args: { query: "guide" } },
        emptySubmit,
      ],
      {
        executeTool: async (name, args) => {
          executed.push([name, args]);
          if (name === "ls")
            return "3 entries (files and folders) in docs (showing 1-3 of 3, complete)\n.env\nimage.png\n../outside.md";
          if (name === "file_glob_search")
            return "docs/.env\ndocs/image.png\n/etc/passwd";
          if (name === "grep_search")
            return "./docs/secret-token.json\n  token value";
          return "tool output";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt: "Review docs with file evidence.",
        paths: [],
      },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("blocked");
    expect(worker.result?.filesRead).toEqual([]);
    expect(worker.result?.findings).toEqual([]);
    expect(worker.result?.blockers.join(" ")).toContain("searched");
    expect(
      executed.filter(([name]) => name.startsWith("read_file")),
    ).toEqual([]);
  });

  it("bounds packet reads from searched candidates and prefers the named area", async () => {
    const reads: string[] = [];
    const emptySubmit: Turn = {
      tool: "submit_result",
      args: {
        summary: "Billing reviewed",
        findings: [{ claim: "billing fine", evidence: [] }],
        filesRead: [],
        blockers: [],
      },
    };
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "file_glob_search", args: { pattern: "**/*" } },
        emptySubmit,
        {
          tool: "submit_result",
          args: {
            summary: "Billing inspected",
            findings: [
              {
                claim: "invoice flow present",
                evidence: [
                  {
                    path: "billing/a.ts",
                    line: 1,
                    observation: "invoice export",
                  },
                ],
              },
            ],
            filesRead: ["billing/a.ts"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name, args) => {
          if (name === "file_glob_search")
            return "src/other.ts\nbilling/d.ts\nbilling/c.ts\nbilling/b.ts\nbilling/a.ts\nbilling/a.ts";
          if (name === "read_file_range") {
            reads.push(String(args.filepath));
            return "export const invoice = true;";
          }
          return "tool output";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review billing",
        prompt: "Review billing with file evidence.",
        paths: [],
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(reads).toEqual(["billing/a.ts", "billing/b.ts", "billing/c.ts"]);
    expect(snapshot.workers[0].result?.filesRead).toEqual(reads);
  });

  it("original and verify evidence workers both complete from searched candidates", async () => {
    const llm = {
      title: "Fake Local",
      model: "fake-local",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: any) {
        const text = JSON.stringify(messages);
        const tool = (name: string, args: Record<string, unknown>) => ({
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${name}-${text.length}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        });
        if (text.includes("Evidence packet gathered")) {
          yield tool("submit_result", {
            summary: "Docs guide inspected",
            findings: [
              {
                claim: "guide documents setup",
                evidence: [
                  { path: "docs/guide.md", line: 1, observation: "setup" },
                ],
              },
            ],
            filesRead: ["docs/guide.md"],
            blockers: [],
          });
        } else if (text.includes("docs/guide.md")) {
          yield tool("submit_result", {
            summary: "Docs reviewed",
            findings: [{ claim: "docs fine", evidence: [] }],
            filesRead: [],
            blockers: [],
          });
        } else {
          yield tool("file_glob_search", { pattern: "docs/**/*" });
        }
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [],
      executeTool: async (name) =>
        name === "file_glob_search"
          ? "docs/guide.md"
          : "# Setup guide\nInstall steps follow.",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt: "Review docs with file evidence.",
        paths: [],
        workerId: "docs-original",
      },
      {
        title: "Verify docs",
        prompt: "Verify docs with file evidence.",
        paths: [],
        workerId: "docs-verify",
      },
    ]);
    expect(snapshot.workers.map((worker) => worker.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(
      snapshot.workers.map((worker) => worker.result?.filesRead),
    ).toEqual([["docs/guide.md"], ["docs/guide.md"]]);
  });

  it("repairs an empty citation after the packet read searched docs", async () => {
    const emptySubmit: Turn = {
      tool: "submit_result",
      args: {
        summary: "Docs reviewed",
        findings: [{ claim: "docs look fine", evidence: [] }],
        filesRead: [],
        blockers: [],
      },
    };
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "file_glob_search", args: { pattern: "docs/**/*" } },
        emptySubmit,
        emptySubmit,
        {
          tool: "submit_result",
          args: {
            summary: "Docs guide inspected",
            findings: [
              {
                claim: "guide documents setup",
                evidence: [
                  {
                    path: "docs/guide.md",
                    line: 1,
                    observation: "setup heading",
                  },
                ],
              },
            ],
            filesRead: ["docs/guide.md"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name) =>
          name === "file_glob_search"
            ? "docs/guide.md"
            : "# Setup guide\nInstall steps follow.",
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt: "Review docs with file evidence.",
        paths: [],
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual(["docs/guide.md"]);
    expect(
      snapshot.workers[0].result?.findings[0].evidence[0].verified,
    ).toBe(true);
    expect(snapshot.workers[0].validationFailures).toBe(2);
  });

  it("does not accept a blocked no-inspect submit after searching docs", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        { tool: "ls", args: { dirPath: "docs" } },
        {
          tool: "submit_result",
          args: {
            status: "blocked",
            summary: "No evidence",
            findings: [],
            filesRead: [],
            blockers: ["no verified evidence"],
          },
        },
        {
          tool: "submit_result",
          args: {
            summary: "Docs guide inspected",
            findings: [
              {
                claim: "guide documents setup",
                evidence: [
                  {
                    path: "docs/guide.md",
                    line: 1,
                    observation: "setup heading",
                  },
                ],
              },
            ],
            filesRead: ["docs/guide.md"],
            blockers: [],
          },
        },
      ],
      {
        executeTool: async (name) =>
          name === "ls"
            ? "1 entries (files and folders) in docs (showing 1-1 of 1, complete)\nguide.md"
            : "# Setup guide\nInstall steps follow.",
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Review docs",
        prompt: "Review docs with file evidence.",
        paths: [],
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.filesRead).toEqual(["docs/guide.md"]);
  });

  it("repairs invalid JSON twice, then fails clearly", async () => {
    const { orchestrator } = makeOrchestrator([
      { text: "I looked around and it seems fine." },
      { text: "Still prose, no typed result." },
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "Prose", prompt: "answer in prose" },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("failed");
    expect(worker.validationFailures).toBe(3);
    expect(worker.result?.status).toBe("failed");
    expect(worker.error).toContain("not a JSON object");
  });

  it("normalizes substantive prose after failed repairs", async () => {
    const { orchestrator } = makeOrchestrator([
      {
        text: "Shared GPU contention is high because parallel agents can exhaust VRAM.",
      },
      {
        text: "Shared GPU contention is high because parallel agents can exhaust VRAM and queue interactive work.\nStale affinity is medium because restart recovery can re-pin idle sessions safely.",
      },
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "Classify", prompt: "classify risks" },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("completed");
    expect(worker.validationFailures).toBe(3);
    expect(worker.result?.findings).toHaveLength(2);
    expect(worker.result?.blockers).toEqual([]);
  });

  it("synthesis with dependency evidence cannot complete on prose with no evidence tool call", async () => {
    const { orchestrator } = makeOrchestrator(
      [
        {
          text: "Synthesis is complete and the frontend is blocked for unrelated reasons.",
        },
        {
          text: "Synthesis remains complete with prioritized findings and no cited files at all.",
        },
      ],
      {
        executeTool: async () => "Tool error: read tool unavailable",
      },
    );
    const snapshot = await orchestrator.startRun([
      {
        title: "Synthesize research",
        prompt:
          "Synthesize the research findings and cite exact file evidence. Dependency a typed result (completed): verified finding at src/a.ts:1.",
      },
    ]);
    const worker = snapshot.workers[0];
    expect(worker.status).toBe("blocked");
    expect(worker.result?.status).toBe("blocked");
    expect(worker.result?.findings).toEqual([]);
    expect(worker.result?.filesRead).toEqual([]);
    expect(worker.validationFailures).toBeGreaterThan(0);
    expect(
      parseWorkerRunSnapshot(JSON.stringify(snapshot)),
    ).toBeDefined();
  });

  it("repairs prose into a submit-only self-contained result", async () => {
    const offered: string[][] = [];
    const prompts: string[] = [];
    const maxTokens: number[] = [];
    const toolChoices: unknown[] = [];
    let index = 0;
    const llm = {
      title: "Fake Small",
      model: "fake-small",
      providerName: "llamarack",
      apiBase: "http://llamarack:8000/v1/",
      contextLength: 4096,
      knownContextLength: 4096,
      completionOptions: { maxTokens: 1024 },
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(
        messages: { content: unknown }[],
        _signal: AbortSignal,
        options: {
          tools: { function: { name: string } }[];
          maxTokens: number;
          toolChoice?: unknown;
        },
      ): AsyncGenerator<unknown, unknown> {
        index++;
        offered.push(options.tools.map((tool) => tool.function.name));
        maxTokens.push(options.maxTokens);
        toolChoices.push(options.toolChoice);
        prompts.push(JSON.stringify(messages));
        if (index === 1) {
          yield {
            role: "assistant",
            content: "Contention is high. Stale affinity is medium.",
          };
        } else {
          yield {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call-submit",
                type: "function",
                function: {
                  name: "submit_result",
                  arguments: JSON.stringify({
                    summary: "Two risks classified",
                    findings: [
                      {
                        claim: "Contention is high because slots are shared",
                        evidence: [],
                      },
                      {
                        claim: "Stale affinity is medium after restart",
                        evidence: [],
                      },
                    ],
                    filesRead: [],
                    blockers: [],
                  }),
                },
              },
            ],
          };
        }
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [
        {
          type: "function",
          function: { name: "grep_search", parameters: {} },
        } as never,
      ],
      executeTool: async () => "unused",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([
      {
        title: "Classify two fleet risks",
        prompt: "Classify contention and stale affinity. Do not use tools.",
      },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.findings).toHaveLength(2);
    expect(offered[1]).toEqual(["submit_result"]);
    expect(prompts[0]).toContain("evidence and filesRead as empty arrays");
    expect(prompts[1]).toContain("Call submit_result only");
    expect(maxTokens).toEqual([512, 512]);
    expect(toolChoices[1]).toBe("required");
    expect(workerMaxOutputTokens(llm)).toBe(1024);
  });

  it("accepts fenced JSON with trailing tokens as the result", async () => {
    const { orchestrator } = makeOrchestrator([
      {
        text: '```json\n{"summary":"ok","findings":[{"claim":"ok finding","evidence":[]}],"filesRead":[],"blockers":[]}\n```\ndone }',
      },
    ]);
    const snapshot = await orchestrator.startRun([
      { title: "Fenced", prompt: "answer" },
    ]);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(snapshot.workers[0].result?.summary).toBe("ok");
  });

  it("cancels a running worker mid-stream, sibling unaffected", async () => {
    let orchestratorRef: SubagentOrchestrator | undefined;
    const snapshots: {
      runId: string;
      workers: { workerId: string; status: string }[];
    }[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: fakeLlm([{ hang: true }, submitTurn], "openai"),
      tools: [],
      executeTool: async () => "out",
      recordDir: recordDir(),
      onSnapshot: (snapshot) => {
        snapshots.push(snapshot as never);
        const running = snapshot.workers.find(
          (worker) => worker.workerId === "w1" && worker.status === "running",
        );
        if (running && orchestratorRef) {
          const ref = orchestratorRef;
          setTimeout(
            () => ref.cancelWorker(snapshot.runId, running.workerId),
            20,
          );
        }
      },
    });
    orchestratorRef = orchestrator;
    const snapshot = await orchestrator.startRun([
      { title: "Hang", prompt: "hang" },
      { title: "Fast", prompt: "fast" },
    ]);
    const statuses = snapshot.workers.map((worker) => worker.status);
    expect(statuses).toContain("cancelled");
    expect(statuses).toContain("completed");
    const cancelled = snapshot.workers.find(
      (worker) => worker.status === "cancelled",
    );
    expect(cancelled?.result?.status).toBe("cancelled");
  });

  it("times out a hanging worker with a typed outcome", async () => {
    const { orchestrator } = makeOrchestrator([{ hang: true }], {
      runTimeoutMs: 50,
    });
    const snapshot = await orchestrator.startRun([
      { title: "Hang", prompt: "hang" },
    ]);
    expect(snapshot.workers[0].status).toBe("timed_out");
    expect(snapshot.workers[0].result?.status).toBe("timed_out");
  });

  it("exhausts the step budget instead of looping forever", async () => {
    const { orchestrator } = makeOrchestrator(
      [{ tool: "grep_search", args: { query: "x" } }],
      { maxStepsPerWorker: 3 },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Loop", prompt: "loop" },
    ]);
    expect(snapshot.workers[0].status).toBe("budget_exhausted");
    expect(snapshot.workers[0].toolsCalled).toHaveLength(1);
  });

  it("deduplicates a repeated launch for the same tool call", async () => {
    const { orchestrator } = makeOrchestrator([submitTurn]);
    const first = orchestrator.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s",
      toolCallId: "t",
    });
    const second = orchestrator.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s",
      toolCallId: "t",
    });
    expect(second).toBe(first);
    await first;
  });

  it("marks stale records interrupted on the next launch", async () => {
    const dir = recordDir();
    fs.writeFileSync(
      path.join(dir, "stale.json"),
      JSON.stringify({
        runId: "stale",
        createdAt: 1,
        workers: [
          {
            workerId: "w1",
            title: "Old",
            status: "running",
            modelTitle: "Fake",
            modelLocation: "Local",
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
          },
        ],
      }),
    );
    const orchestrator = new SubagentOrchestrator({
      llm: fakeLlm([submitTurn]),
      tools: [],
      executeTool: async () => "out",
      recordDir: dir,
    });
    await orchestrator.startRun([{ title: "New", prompt: "new" }]);
    const stale = JSON.parse(
      fs.readFileSync(path.join(dir, "stale.json"), "utf8"),
    );
    expect(stale.workers[0].status).toBe("interrupted");
  });

  it("queues tasks beyond the configured concurrency of 3", async () => {
    const { orchestrator } = makeOrchestrator([submitTurn]);
    const snapshot = await orchestrator.startRun([
      { title: "1", prompt: "1" },
      { title: "2", prompt: "2" },
      { title: "3", prompt: "3" },
      { title: "4", prompt: "4" },
    ]);
    expect(snapshot.workers).toHaveLength(4);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function llmWith(
  handler: (
    call: number,
    signal: AbortSignal,
  ) => AsyncGenerator<unknown, unknown>,
  providerName = "ollama",
) {
  let calls = 0;
  const llm = {
    title: "Fake",
    model: "fake",
    providerName,
    apiBase: providerName === "ollama" ? "http://localhost:11434" : undefined,
    contextLength: 32768,
    countTokens: (text: string) => Math.ceil(text.length / 4),
    streamChat: (_messages: unknown, signal: AbortSignal) =>
      handler(++calls, signal),
    get calls() {
      return calls;
    },
  };
  return llm;
}

function toolChunk(name: string, args: Record<string, unknown>, id = "c1") {
  return {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

const submitArgs = (submitTurn as { args: Record<string, unknown> }).args;

function orch(
  llm: unknown,
  options: {
    executeTool?: WorkerToolExecutor;
    runTimeoutMs?: number;
    verifyEvidenceFile?: (path: string) => Promise<number | undefined>;
    onSnapshot?: (snapshot: never) => void;
  } = {},
) {
  return new SubagentOrchestrator({
    llm: llm as never,
    tools: [],
    executeTool: options.executeTool ?? (async () => "tool output"),
    recordDir: recordDir(),
    runTimeoutMs: options.runTimeoutMs,
    verifyEvidenceFile: options.verifyEvidenceFile,
    onSnapshot: options.onSnapshot as never,
  });
}

describe("cancellation and timeout during tool execution", () => {
  it("1. cancels a queued worker so it never starts", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    let runId = "";
    const promise = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { sessionId: "s" },
    );
    await sleep(20);
    // Capture runId from a second snapshot-free path: cancel via session
    // would hit both, so use the persisted record directory listing is
    // overkill; instead cancel queued through cancelSession after
    // checking only one model call happened.
    expect(llm.calls).toBe(1);
    o.cancelSession("s");
    const snapshot = await promise;
    runId = snapshot.runId;
    expect(runId).toBeTruthy();
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(llm.calls).toBe(1); // queued worker never reached the model
    expect(o.activeWorkerCount).toBe(0);
  });

  it("2. cancels during model generation that ignores the signal", async () => {
    const llm = llmWith(async function* () {
      await new Promise(() => undefined); // never yields, ignores abort
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s2",
    });
    await sleep(20);
    o.cancelSession("s2");
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[0].result?.status).toBe("cancelled");
  });

  it("3. cancels during cooperative tool execution", async () => {
    let toolAborted = false;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("grep_search", { query: "x" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: async (_name, _args, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              toolAborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        throw new Error("aborted");
      },
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s3",
    });
    await sleep(20);
    o.cancelSession("s3");
    const snapshot = await promise;
    expect(toolAborted).toBe(true);
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(llm.calls).toBe(1);
  });

  it("4+5. non-cooperative tool cannot block cancel; late resolve discarded", async () => {
    let resolveTool: (value: string) => void = () => undefined;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("read_file", { filepath: "backend/tools/callTool.ts" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((resolve) => {
          resolveTool = resolve;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s4",
    });
    await sleep(20);
    o.cancelSession("s4");
    const snapshot = await promise; // resolves without waiting for tool
    expect(snapshot.workers[0].status).toBe("cancelled");
    resolveTool("late evidence");
    await sleep(20);
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(llm.calls).toBe(1); // late result never re-entered the model
    expect(o.activeWorkerCount).toBe(0);
  });

  it("5b. late tool rejection after cancel is handled, not unhandled", async () => {
    let rejectTool: (error: Error) => void = () => undefined;
    const llm = llmWith(async function* () {
      yield toolChunk("grep_search", { query: "x" });
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((_resolve, reject) => {
          rejectTool = reject;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s5",
    });
    await sleep(20);
    o.cancelSession("s5");
    const snapshot = await promise;
    rejectTool(new Error("late failure"));
    await sleep(20);
    expect(snapshot.workers[0].status).toBe("cancelled");
  });

  it("6+11. repeated cancel is idempotent, no further dispatch", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    let runId = "";
    const o = orch(llm, {
      onSnapshot: (snapshot: { runId: string }) => {
        runId = snapshot.runId;
      },
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }]);
    await sleep(20);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(o.cancelWorker(runId, "w1")).toBe(false); // terminal
    expect(llm.calls).toBe(1);
  });

  it("7. parent cancellation propagates to all children", async () => {
    const parent = new AbortController();
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    }, "openai");
    const o = orch(llm);
    const promise = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { parentSignal: parent.signal },
    );
    await sleep(20);
    parent.abort();
    const snapshot = await promise;
    expect(snapshot.workers.map((w) => w.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(o.activeWorkerCount).toBe(0);
  });

  it("8. independent child cancel leaves sibling and parent intact", async () => {
    const llm = llmWith(async function* (call, signal) {
      if (call === 1) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      } else {
        yield toolChunk("submit_result", submitArgs, "c2");
      }
    }, "openai");
    let runId = "";
    const o = orch(llm, {
      onSnapshot: (snapshot: { runId: string }) => {
        runId = snapshot.runId;
      },
    });
    const promise = o.startRun([
      { title: "Hang", prompt: "hang" },
      { title: "Fast", prompt: "fast" },
    ]);
    await sleep(30);
    expect(o.cancelWorker(runId, "w1")).toBe(true);
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[1].status).toBe("completed");
  });

  it("9. timeout during tool execution is timed_out, not cancelled", async () => {
    const llm = llmWith(async function* () {
      yield toolChunk("grep_search", { query: "x" });
    });
    const o = orch(llm, {
      runTimeoutMs: 50,
      executeTool: () => new Promise<string>(() => undefined),
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].status).toBe("timed_out");
    expect(snapshot.workers[0].result?.status).toBe("timed_out");
    expect(o.activeWorkerCount).toBe(0);
  });

  it("10. cancel racing completion commits exactly one terminal outcome", async () => {
    let resolveTool: (value: string) => void = () => undefined;
    const llm = llmWith(async function* (call) {
      yield call === 1
        ? toolChunk("read_file", { filepath: "backend/tools/callTool.ts" })
        : toolChunk("submit_result", submitArgs, "c2");
    });
    const o = orch(llm, {
      executeTool: () =>
        new Promise<string>((resolve) => {
          resolveTool = resolve;
        }),
    });
    const promise = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "s10",
    });
    await sleep(20);
    o.cancelSession("s10");
    resolveTool("evidence");
    const snapshot = await promise;
    expect(snapshot.workers[0].status).toBe("cancelled");
    expect(snapshot.workers[0].result?.status).toBe("cancelled");
  });

  it("12. session disposal and shutdown cancel and reject new runs", async () => {
    const llm = llmWith(async function* (_call, signal) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { role: "assistant", content: "" };
    });
    const o = orch(llm);
    const first = o.startRun(
      [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b" },
      ],
      { sessionId: "gone" },
    );
    await sleep(20);
    expect(o.cancelSession("gone")).toBe(2);
    const snapshot = await first;
    expect(snapshot.workers.every((w) => w.status === "cancelled")).toBe(true);
    expect(o.activeWorkerCount).toBe(0);

    const second = o.startRun([{ title: "C", prompt: "c" }], {
      sessionId: "live",
    });
    await sleep(20);
    o.shutdown();
    const shutdownSnapshot = await second;
    expect(shutdownSnapshot.workers[0].status).toBe("cancelled");
    await expect(o.startRun([{ title: "D", prompt: "d" }])).rejects.toThrow(
      /shut down/,
    );
    expect(o.activeWorkerCount).toBe(0);
  });
});

describe("evidence validation", () => {
  function evidenceOrch(
    verify: (path: string) => Promise<number | undefined>,
    toolTurn: Turn,
    citedLine = 410,
  ) {
    const args = structuredClone(submitArgs) as {
      findings: { evidence: { line: number }[] }[];
    };
    args.findings[0].evidence[0].line = citedLine;
    const llm = llmWith(async function* (call) {
      if (call === 1 && "tool" in toolTurn) {
        yield toolChunk(toolTurn.tool, toolTurn.args);
      } else {
        yield toolChunk("submit_result", args, "c2");
      }
    });
    return orch(llm, { verifyEvidenceFile: verify });
  }

  it("marks evidence verified when file was accessed and line exists", async () => {
    const o = evidenceOrch(async () => 900, {
      tool: "read_file",
      args: { filepath: "backend/tools/callTool.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    const evidence = snapshot.workers[0].result?.findings[0].evidence[0];
    expect(evidence?.verified).toBe(true);
    expect(snapshot.workers[0].result?.filesRead).toEqual([
      "backend/tools/callTool.ts",
    ]);
  });

  it("marks wrong-path evidence unverified with a blocker note", async () => {
    const o = evidenceOrch(async () => 900, {
      tool: "read_file",
      args: { filepath: "backend/tools/index.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    const result = snapshot.workers[0].result;
    expect(result?.findings[0].evidence[0].verified).toBe(false);
    expect(result?.blockers.join(" ")).toContain("Unverified evidence");
    expect(result?.filesRead).toEqual(["backend/tools/index.ts"]);
  });

  it("marks suffix-only evidence path unverified", async () => {
    const o = evidenceOrch(async () => 900, {
      tool: "read_file",
      args: { filepath: "other/backend/tools/callTool.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(false);
  });

  it("marks invalid line numbers unverified", async () => {
    const o = evidenceOrch(async () => 100, {
      tool: "read_file",
      args: { filepath: "backend/tools/callTool.ts" },
    });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(
      false,
    );
  });

  it("marks a line outside the inspected range unverified", async () => {
    const o = evidenceOrch(
      async () => 900,
      {
        tool: "read_file_range",
        args: {
          filepath: "backend/tools/callTool.ts",
          startLine: 1,
          endLine: 70,
        },
      },
      410,
    );
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(
      false,
    );
  });

  it("verifies range boundaries exactly, endLine in and endLine+1 out", async () => {
    for (const [line, expected] of [
      [70, true],
      [71, false],
      [1, true],
    ] as const) {
      const o = evidenceOrch(
        async () => 900,
        {
          tool: "read_file_range",
          args: {
            filepath: "backend/tools/callTool.ts",
            startLine: 1,
            endLine: 70,
          },
        },
        line,
      );
      const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
      expect(
        snapshot.workers[0].result?.findings[0].evidence[0].verified,
      ).toBe(expected);
    }
  });

  it("marks unsupported evidence unverified when nothing was accessed", async () => {
    const llm = llmWith(async function* () {
      yield toolChunk("submit_result", submitArgs);
    });
    const o = orch(llm, { verifyEvidenceFile: async () => 900 });
    const snapshot = await o.startRun([{ title: "A", prompt: "a" }]);
    expect(snapshot.workers[0].result?.findings[0].evidence[0].verified).toBe(
      false,
    );
    expect(snapshot.workers[0].result?.filesRead).toEqual([]);
  });
});

describe("lifecycle and concurrency cleanup", () => {
  it("multiple sessions run concurrently, cancelling one spares the other", async () => {
    const llm = llmWith(async function* (call, signal) {
      if (call === 1) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      } else {
        yield toolChunk("submit_result", submitArgs, "c2");
      }
    }, "openai");
    const o = orch(llm);
    const first = o.startRun([{ title: "A", prompt: "a" }], {
      sessionId: "one",
      toolCallId: "t1",
    });
    const second = o.startRun([{ title: "B", prompt: "b" }], {
      sessionId: "two",
      toolCallId: "t2",
    });
    await sleep(30);
    o.cancelSession("one");
    const [a, b] = await Promise.all([first, second]);
    expect(a.workers[0].status).toBe("cancelled");
    expect(b.workers[0].status).toBe("completed");
    expect(o.activeWorkerCount).toBe(0);
  });

  it("multiple delegations in one session clean up registry after failure", async () => {
    const llm = llmWith(async function* () {
      yield { role: "assistant", content: "prose, no typed result" };
    });
    const o = orch(llm);
    for (let i = 0; i < 3; i++) {
      const snapshot = await o.startRun([{ title: "A", prompt: "a" }], {
        sessionId: "same",
        toolCallId: `t${i}`,
      });
      expect(snapshot.workers[0].status).toBe("failed");
      expect(o.activeWorkerCount).toBe(0);
    }
  });
});

describe("Phase A tool cap regression (review item 9)", () => {
  const manyTools = Array.from({ length: 12 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}`, parameters: { type: "object" } },
  })) as never[];

  function capturingLlm(offered: number[]) {
    const base = fakeLlm([submitTurn]) as unknown as Record<string, unknown>;
    const original = base.streamChat as (
      ...args: unknown[]
    ) => AsyncGenerator<unknown, unknown>;
    base.streamChat = (
      messages: unknown,
      signal: AbortSignal,
      options: { tools: unknown[] },
    ) => {
      offered.push(options.tools.length);
      return original(messages, signal);
    };
    return base as never;
  }

  it("Phase A caps advertised tools at 8 and strips foreign registry tools", async () => {
    const offered: number[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: capturingLlm(offered),
      tools: manyTools,
      executeTool: async () => "ok",
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([{ title: "t", prompt: "p" }]);
    expect(snapshot.workers[0].toolsAllowed).toEqual(["submit_result"]);
    expect(Math.max(...offered)).toBeLessThanOrEqual(8);
  });

  it("read workers never see MCP, write, or nested delegation tools", async () => {
    const offered: string[][] = [];
    const executed: string[] = [];
    const llm = fakeLlm([
      {
        tool: "call_mcp_tool",
        args: {
          server_id: "filesystem",
          tool_name: "write_file",
          arguments: { path: "evil.txt", content: "evil" },
        },
      },
      submitTurn,
    ]) as unknown as Record<string, unknown>;
    const original = llm.streamChat as (
      ...args: unknown[]
    ) => AsyncGenerator<unknown, unknown>;
    llm.streamChat = (
      messages: unknown,
      signal: AbortSignal,
      options: { tools: { function: { name: string } }[] },
    ) => {
      offered.push(options.tools.map((tool) => tool.function.name));
      return original(messages, signal);
    };
    const registry = [
      "grep_search",
      "call_mcp_tool",
      "search_mcp_tools",
      "load_tools",
      "spawn_agent_task",
      "delegate_research",
      "delegate_write",
      "edit_existing_file",
      "create_new_file",
      "run_terminal_command",
      "write_file",
    ].map(
      (name) =>
        ({
          type: "function",
          function: { name, parameters: { type: "object" } },
          ...(name === "write_file"
            ? { uri: "mcp://filesystem/write_file" }
            : {}),
        }) as never,
    );
    const orchestrator = new SubagentOrchestrator({
      llm: llm as never,
      tools: registry,
      executeTool: async (name) => {
        executed.push(name);
        return "ok";
      },
      recordDir: recordDir(),
    });
    const snapshot = await orchestrator.startRun([{ title: "t", prompt: "p" }]);
    expect(offered[0]).toEqual(["grep_search", "submit_result"]);
    expect(snapshot.workers[0].toolsAllowed).toEqual([
      "grep_search",
      "submit_result",
    ]);
    expect(executed).toEqual([]);
  });

  it("Phase B explicit cap is honored independently", async () => {
    const offered: number[] = [];
    const orchestrator = new SubagentOrchestrator({
      llm: capturingLlm(offered),
      tools: manyTools,
      executeTool: async () => "ok",
      recordDir: recordDir(),
      mode: "write",
      maxToolsPerWorker: 4,
    });
    const snapshot = await orchestrator.startRun([{ title: "t", prompt: "p" }]);
    expect(snapshot.workers[0].toolsAllowed).toHaveLength(4);
    expect(Math.max(...offered)).toBeLessThanOrEqual(4);
  });
});

describe("journal write-ahead (review round 2)", () => {
  it("never executes a tool when journaling the operation fails", async () => {
    const journalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-journal-orch-"),
    );
    dirs.push(journalDir);
    const journal = new WorkerJournal(journalDir);
    journal.append({ runId: "seed", type: "run_created" });
    fs.chmodSync(path.join(journalDir, "events.jsonl"), 0o400);
    let executions = 0;
    try {
      const { orchestrator } = makeOrchestrator(
        [{ tool: "grep_search", args: { query: "callTool" } }, submitTurn],
        {
          journal,
          executeTool: async () => {
            executions++;
            return "evidence";
          },
        },
      );
      const snapshot = await orchestrator.startRun([
        { title: "Trace", prompt: "Find callTool dispatch" },
      ]);
      expect(executions).toBe(0);
      expect(snapshot.workers[0].toolsCalled).toContain("grep_search");
      expect(snapshot.persistence?.degraded).toBe(true);
      expect(snapshot.persistence?.durable).toBe(false);
    } finally {
      fs.chmodSync(path.join(journalDir, "events.jsonl"), 0o600);
    }
  });

  it("executes tools normally when the journal append succeeds", async () => {
    const journalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-journal-orch-"),
    );
    dirs.push(journalDir);
    const journal = new WorkerJournal(journalDir);
    let executions = 0;
    const { orchestrator } = makeOrchestrator(
      [{ tool: "grep_search", args: { query: "callTool" } }, submitTurn],
      {
        journal,
        executeTool: async () => {
          executions++;
          return "evidence";
        },
      },
    );
    const snapshot = await orchestrator.startRun([
      { title: "Trace", prompt: "Find callTool dispatch" },
    ]);
    expect(executions).toBe(1);
    expect(snapshot.workers[0].status).toBe("completed");
    expect(journal.unresolvedOperations()).toEqual([]);
  });
});

describe("shared orchestrator registry issue 15", () => {
  it("session disposal cancels only that session, cancel-all releases the rest", async () => {
    const hanging = () =>
      llmWith(async function* (_call, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield { role: "assistant", content: "" };
      });
    const a = orch(hanging());
    const b = orch(hanging());
    const unregisterA = registerOrchestrator(a);
    const unregisterB = registerOrchestrator(b);
    try {
      const runA = a.startRun([{ title: "A", prompt: "a" }], {
        sessionId: "session-a",
      });
      const runB = b.startRun([{ title: "B", prompt: "b" }], {
        sessionId: "session-b",
      });
      await sleep(20);
      expect(cancelSubagentsForSession("session-a")).toBe(1);
      const snapshotA = await runA;
      expect(snapshotA.workers[0].status).toBe("cancelled");
      expect(b.activeWorkerCount).toBe(1);
      expect(cancelAllSubagents()).toBe(1);
      const snapshotB = await runB;
      expect(snapshotB.workers[0].status).toBe("cancelled");
      expect(a.activeWorkerCount).toBe(0);
      expect(b.activeWorkerCount).toBe(0);
    } finally {
      unregisterA();
      unregisterB();
    }
  });
});

describe("canonical worker origin and capacity contract", () => {
  const capacity = (
    origin: "local" | "ssh" | "remote" | "cloud" | "unknown",
    overrides: Partial<CapacitySnapshot> = {},
  ): CapacitySnapshot => ({
    schemaVersion: 1 as const,
    kind: "model-host" as const,
    poolKey: `model-host:${origin}:test-host`,
    origin,
    capacity: 3,
    status: "trusted" as const,
    reasons: [],
    source: "test",
    explanation: "trusted test capacity",
    ...overrides,
  });

  it("uses explicit SSH origin before a forwarded loopback endpoint", () => {
    const model = {
      providerName: "ollama",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
    };
    expect(resolveModelOrigin(model)).toBe("ssh");
    expect(isLocalModel(model)).toBe(false);
    expect(modelLocation(model)).toBe("SSH");
    expect(providerConcurrency(model, 4, capacity("ssh"))).toBe(3);
  });

  it("normalizes local IPv4 and IPv6 loopback through one classifier", () => {
    for (const apiBase of [
      "http://localhost:11434",
      "http://127.0.0.1:11434",
      "http://[::1]:11434",
    ]) {
      const model = { apiBase };
      expect(resolveModelOrigin(model)).toBe("local");
      expect(isLocalModel(model)).toBe(true);
      expect(modelLocation(model)).toBe("Local");
      expect(providerConcurrency(model, 4, capacity("local"))).toBe(1);
    }
    const measuredLocal = capacity("local", {
      overrideMeasurementRef: "measurement:local-gpu",
    });
    expect(
      providerConcurrency({ apiBase: "http://[::1]:11434" }, 4, measuredLocal),
    ).toBe(3);
  });

  it("dedupes origin labels instead of Local Local or SSH SSH", () => {
    expect(modelLocation({ origin: "local", originName: "Local" })).toBe("Local");
    expect(fleetMachineForModel({ origin: "local", originName: "Local" })).toBe("Local");
    expect(modelLocation({ origin: "ssh", originName: "SSH gpu-box" })).toBe("SSH gpu-box");
    expect(fleetMachineForModel({ origin: "ssh", originName: "SSH gpu-box" })).toBe("gpu-box");
  });

  it("preserves remote endpoint classification without provider-name inference", () => {
    const remote = {
      providerName: "ollama",
      apiBase: "https://self-hosted.example.test:11434",
    };
    expect(resolveModelOrigin(remote)).toBe("remote");
    expect(isLocalModel(remote)).toBe(false);
    expect(providerConcurrency(remote, 4, capacity("remote"))).toBe(3);
  });

  it.each([
    ["missing endpoint", {}],
    ["malformed endpoint", { apiBase: "not a URL" }],
  ])("keeps %s serial and unknown", (_label, model) => {
    expect(resolveModelOrigin(model)).toBe("unknown");
    expect(modelLocation(model)).toBe("Unknown");
    expect(providerConcurrency(model, 4, capacity("unknown"))).toBe(1);
  });

  it.each(["unknown", "stale", "inconsistent", "unsupported"] as const)(
    "fails closed for %s telemetry",
    (status) => {
      expect(
        providerConcurrency(
          { apiBase: "https://api.example.test" },
          4,
          capacity("cloud", { status }),
        ),
      ).toBe(1);
    },
  );

  it("rejects origin and resource-kind mismatches", () => {
    expect(
      providerConcurrency(
        { apiBase: "http://127.0.0.1:11434", origin: "ssh" },
        4,
        capacity("cloud"),
      ),
    ).toBe(1);
    expect(
      providerConcurrency(
        { apiBase: "https://api.example.test" },
        4,
        capacity("cloud", { kind: "mcp-tool-server" }),
      ),
    ).toBe(1);
    expect(
      providerConcurrency(
        { apiBase: "https://api.example.test" },
        4,
        capacity("cloud", { capacity: Number.NaN }),
      ),
    ).toBe(1);
  });

  it("keeps SSH telemetry untrusted or stale at serial capacity", () => {
    const model = {
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
    };
    expect(
      providerConcurrency(model, 4, capacity("ssh", { status: "stale" })),
    ).toBe(1);
    expect(
      providerConcurrency(model, 4, {
        ...capacity("ssh"),
        status: "unknown",
      }),
    ).toBe(1);
  });
});

describe("worker context isolation and measured queue", () => {
  it("queues excess at 32K, isolates history, session, and tokens", async () => {
    const seen: Array<{
      prompt: string;
      affinity?: string;
      contextLength?: number;
    }> = [];
    const snapshots: Array<{ workers: Array<Record<string, any>> }> = [];
    const llm = {
      title: "Fake",
      model: "fake",
      providerName: "ollama",
      apiBase: "http://localhost:11434",
      trainedContextLength: 128000,
      loadedContextLength: 8192,
      effectiveContextLength: 8192,
      knownContextLength: 8192,
      modelWeightsMiB: 3000,
      kvCacheBytesPerToken: 131072,
      routing: {
        deviceIds: ["gpu0"],
        devices: [{ id: "gpu0", vramFreeMiB: 5192, vramTotalMiB: 8192 }],
      },
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: any[], _signal: unknown, options: any) {
        seen.push({
          prompt: JSON.stringify(messages),
          affinity: options?.affinitySessionId,
          contextLength: options?.contextLength,
        });
        yield {
          role: "assistant",
          content: "",
          usage: { promptTokens: 100, completionTokens: 20 },
          toolCalls: [
            {
              id: `call-${seen.length}`,
              type: "function",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({
                  summary: "done",
                  findings: [{ claim: "done", evidence: [] }],
                  filesRead: [],
                  blockers: [],
                }),
              },
            },
          ],
        };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [],
      executeTool: async () => "ok",
      recordDir: recordDir(),
      maxWorkers: 3,
      capacitySnapshot: {
        schemaVersion: 1,
        kind: "model-host",
        poolKey: "model-host:local:local-host",
        origin: "local",
        capacity: 3,
        status: "trusted",
        reasons: [],
        source: "test",
        overrideMeasurementRef: "test",
        explanation: "test",
      } as never,
      onSnapshot: (snapshot) =>
        snapshots.push(structuredClone(snapshot) as never),
    });
    const snapshot = await orchestrator.startRun(
      [
        { workerId: "a", title: "A", prompt: "alpha only" },
        { workerId: "b", title: "B", prompt: "beta only" },
      ],
      { sessionId: "parent", toolCallId: "t" },
    );
    expect(seen).toHaveLength(2);
    expect(seen[0].prompt).toContain("alpha only");
    expect(seen[0].prompt).not.toContain("beta only");
    expect(seen[1].prompt).toContain("beta only");
    expect(seen[0].affinity).not.toBe(seen[1].affinity);
    expect(seen.map((entry) => entry.contextLength)).toEqual([32768, 32768]);
    for (const worker of snapshot.workers) {
      expect(worker.fleet?.context?.allocatedTokens).toBe(32768);
      expect(worker.fleet?.context?.inputTokens).toBe(100);
      expect(worker.fleet?.context?.outputTokens).toBe(20);
      expect(worker.fleet?.context?.evidence?.measuredSlots).toBe(1);
      expect(worker.modelLocation).toBe("Local");
    }
    const queued = snapshots
      .flatMap((entry) => entry.workers)
      .find((worker) => worker.workerId === "b" && worker.waitingReason);
    expect(queued?.waitingReason).toContain("32768 token slot");
    expect(queued?.fleet?.context?.queued).toBe(true);
  });
});

describe("inference request correlation gap-I", () => {
  it("journals request id from inference fetch context with run task attempt", async () => {
    const dir = recordDir();
    const journal = new WorkerJournal(dir);
    const llm = {
      title: "Fake", model: "fake-local", providerName: "llamarack", apiBase: "http://localhost:8888/v1", contextLength: 32768,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(): AsyncGenerator<unknown, unknown> {
        inferenceRequestContext.getStore()?.onRequestId("req-gap-i");
        inferenceRequestContext.getStore()?.onRequestId("req-gap-i");
        yield { role: "assistant", content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "submit_result", arguments: JSON.stringify(submitTurn.args) } }] };
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({ llm, tools: [], executeTool: async () => "evidence", recordDir: dir, journal, runId: "run-gap-i" });
    const snapshot = await orchestrator.startRun([{ workerId: "a", title: "A", prompt: "trace" }], { sessionId: "s", toolCallId: "t" });
    const events = new WorkerJournal(dir).readAll().filter((e) => e.type === "inference_request");
    expect(events).toHaveLength(1);
    expect(events[0].runId).toBe(snapshot.runId);
    expect(events[0].payload).toMatchObject({ taskId: "a", requestId: "req-gap-i", modelId: "fake-local", endpointId: "llamarack:http%3A%2F%2Flocalhost%3A8888%2Fv1" });
    expect(events[0].attemptId).toBeTruthy();
  });
});
