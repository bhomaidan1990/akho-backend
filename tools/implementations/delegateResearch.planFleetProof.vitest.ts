import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LLMConfigurationStatuses } from "../../internal/llm/constants";
import { modelSelectionKey } from "../../internal/llm/modelSelection";
import { snapshotProviderModels } from "../../internal/subagents/multiMachineInference";
import { SubagentOrchestrator } from "../../subagents/orchestrator";
import {
  buildActHandoff,
  delegateResearchImpl,
  withGuiPlanAutoFleet,
} from "./delegateResearch";

const dirs: string[] = [];
afterEach(() => {
  snapshotProviderModels([]);
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function submit(id: string, args: Record<string, unknown>) {
  return {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name: "submit_result", arguments: JSON.stringify(args) },
      },
    ],
  };
}

describe("GUI Plan fleet proof #42 #44 #120 #128", () => {
  it("autoFleet with no hint gathers packet evidence, no Resume, reload claims once", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "akho-plan-proof-"),
    );
    dirs.push(workspace);
    fs.writeFileSync(
      path.join(workspace, "alpha.ts"),
      "export const alpha = 1;\n",
    );
    fs.writeFileSync(
      path.join(workspace, "beta.ts"),
      "export const beta = 2;\n",
    );
    const calls: string[] = [];
    const makeModel = (overrides: Record<string, unknown>) => ({
      title: "Local proof model",
      model: "proof-local",
      providerName: "llamarack",
      apiBase: "http://127.0.0.1:8888/v1/",
      origin: "local",
      originName: "Local",
      trainedContextLength: 32768,
      knownContextLength: 32768,
      effectiveContextLength: 32768,
      capabilities: { tools: true, uploadImage: false },
      routing: {
        parallelSlots: 1,
        contextPerSlot: 32768,
        devices: [{ id: "gpu0", vramFreeMiB: 7000, vramTotalMiB: 8192 }],
      },
      getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
      countTokens: (text: string) => Math.ceil(text.length / 4),
      async *streamChat(messages: { content: unknown }[]) {
        const text = JSON.stringify(messages);
        calls.push(String(overrides.model ?? "proof-local"));
        const packetFile = /Packet files: ([^\\n",]+)/.exec(text)?.[1]?.trim();
        if (packetFile) {
          yield submit(`submit-${calls.length}`, {
            status: "completed",
            summary: "Packet evidence verified.",
            findings: [
              {
                claim: "Packet file inspected.",
                evidence: [
                  { path: packetFile, line: 1, observation: "seen in packet" },
                ],
              },
            ],
            filesRead: [packetFile],
            blockers: [],
          });
        } else {
          yield submit(`guess-${calls.length}`, {
            status: "completed",
            summary: "Guessed without reading.",
            findings: [{ claim: "Guessed.", evidence: [] }],
            filesRead: [],
            blockers: [],
          });
        }
        return { role: "assistant", content: "" };
      },
      ...overrides,
    });
    const local = makeModel({});
    const ssh = makeModel({
      title: "SSH proof model",
      model: "proof-ssh",
      apiBase: "http://127.0.0.1:18251/v1/",
      origin: "ssh",
      originName: "proof-host",
    });
    const plan = {
      schemaVersion: 1,
      objective: "Review alpha and beta areas with exact file evidence.",
      subtasks: ["alpha", "beta"].map((id) => ({
        id: `review-${id}`,
        objective: `Review ${id} area with exact file evidence. Do not edit.`,
        acceptanceCriteria: ["exact file evidence"],
        dependencies: [],
        requiredReadCapabilities: ["read_file"],
        risk: "low",
        budget: { contextTokens: 32768, toolCalls: 8, timeSeconds: 300 },
      })),
    };
    const suffix = Math.random().toString(36).slice(2, 10);
    const internalOptions = withGuiPlanAutoFleet(
      "delegate_research",
      { plan },
      { waitForCompletion: true } as {
        autoFleet?: boolean;
        waitForCompletion: boolean;
      },
    );
    expect(internalOptions).toEqual({
      waitForCompletion: true,
      autoFleet: true,
    });
    const state = {
      config: {
        modelsByRole: { chat: [local, ssh] },
        selectedModelByRole: { chat: local },
        tools: [
          "ls",
          "grep_search",
          "file_glob_search",
          "read_file",
          "read_file_range",
          "delegate_research",
        ].map((name) => ({ function: { name } })),
        experimental: {
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableSubagentsPhaseC: true,
        },
      },
      sessionId: `plan-proof-${suffix}`,
      toolCallId: `plan-proof-tool-${suffix}`,
      abortSignal: new AbortController().signal,
      internalOptions,
      onPartialOutput: () => {},
      ide: {
        getWorkspaceDirs: async () => [workspace],
        readFile: async (uri: string) =>
          fs.readFileSync(
            uri.startsWith("/") ? uri : path.join(workspace, uri),
            "utf8",
          ),
        readRangeInFile: async (uri: string) =>
          fs.readFileSync(
            uri.startsWith("/") ? uri : path.join(workspace, uri),
            "utf8",
          ),
        fileExists: async (uri: string) =>
          fs.existsSync(uri.startsWith("/") ? uri : path.join(workspace, uri)),
        listDir: async () => [
          ["alpha.ts", 1],
          ["beta.ts", 1],
        ],
        getFileResults: async () => ["alpha.ts", "beta.ts"],
        showToast: async () => "Deny",
      },
      llm: local,
    } as never;
    snapshotProviderModels(
      [local, ssh] as never[],
      undefined,
      Date.now(),
      (model) => modelSelectionKey(model as never),
    );
    const items = await delegateResearchImpl({ plan }, state);
    const parsed = JSON.parse(items[0].content);
    expect(parsed.workersStarted).toBe(2);
    expect(parsed.synthesis).toContain("Act handoff packet");
    expect(parsed.synthesis).not.toContain("Use Resume");
    expect(
      new Set(parsed.workers.map((worker: any) => worker.fleet.machine)),
    ).toEqual(new Set(["Local", "proof-host"]));
    for (const worker of parsed.workers) {
      expect(worker.fleet.context.allocatedTokens).toBe(32768);
      expect(worker.toolsCalled.length).toBeGreaterThan(0);
      if (worker.status === "completed") {
        expect(worker.result.filesRead.length).toBeGreaterThan(0);
        expect(worker.result.findings[0].evidence[0].verified).toBe(true);
        expect(parsed.synthesis).toContain("verified:");
        expect(parsed.synthesis).toContain("toolsCalled:");
      } else {
        expect(worker.status).toBe("blocked");
        expect(worker.result.blockers.join(" ")).toContain("evidence packet");
      }
    }
    expect(
      parsed.workers.some((worker: any) => worker.status === "completed"),
    ).toBe(true);
    const callCount = calls.length;
    const reload = await delegateResearchImpl({ plan }, {
      ...(state as object),
      toolCallId: `plan-proof-reload-${suffix}`,
    } as never);
    expect(JSON.parse(reload[0].content).runId).toBe(parsed.runId);
    expect(calls).toHaveLength(callCount);
    const journalFile = path.join(
      process.env.CONTINUE_GLOBAL_DIR ?? "",
      "subagent-journal",
      "events.jsonl",
    );
    const claims = fs
      .readFileSync(journalFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(
        (event: any) =>
          event.type === "dispatch_claim" &&
          event.payload?.runRef === parsed.runId,
      );
    expect(claims.length).toBeGreaterThan(0);
    expect(
      new Set(claims.map((event: any) => event.payload.idempotencyKey)).size,
    ).toBe(claims.length);
  });

  it("Act handoff keeps verified and blocked provenance under truncation", () => {
    const packet = buildActHandoff({
      objective: `Long objective ${"x".repeat(2000)}`,
      maxChars: 700,
      records: [
        {
          id: "done",
          status: "completed",
          toolsCalled: ["read_file_range"],
          result: {
            summary: "done",
            filesRead: ["alpha.ts"],
            findings: [
              {
                claim: "alpha exists",
                evidence: [
                  {
                    path: "alpha.ts",
                    line: 1,
                    verified: true,
                    observation: "o".repeat(900),
                  },
                ],
              },
            ],
            blockers: [],
          },
        },
        {
          id: "stuck",
          status: "blocked",
          toolsCalled: ["file_glob_search"],
          result: {
            summary: "stuck",
            filesRead: [],
            findings: [],
            blockers: ["evidence packet gathered no readable file"],
          },
        },
      ],
    });
    expect(packet.length).toBeLessThanOrEqual(700);
    expect(packet).toContain("verified: alpha.ts:1");
    expect(packet).toContain("open/blocked: stuck [blocked]");
    expect(packet).toContain("evidence packet gathered no readable file");
    expect(packet).toContain("ACT HANDOFF TRUNCATED");
  });

  it("queues excess workers at the 32768 floor instead of shrinking context", async () => {
    const snapshots: any[] = [];
    const llm = {
      title: "Local proof model",
      model: "proof-local",
      providerName: "llamarack",
      apiBase: "http://127.0.0.1:8888/v1/",
      origin: "local",
      originName: "Local",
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
      async *streamChat() {
        yield submit("submit-queue", {
          status: "completed",
          summary: "done",
          findings: [{ claim: "done", evidence: [] }],
          filesRead: [],
          blockers: [],
        });
        return { role: "assistant", content: "" };
      },
    } as never;
    const orchestrator = new SubagentOrchestrator({
      llm,
      tools: [],
      executeTool: async () => "ok",
      maxWorkers: 2,
      onSnapshot: (snapshot: any) => snapshots.push(structuredClone(snapshot)),
    } as never);
    const snapshot = await orchestrator.startRun(
      [
        { workerId: "a", title: "A", prompt: "alpha only" },
        { workerId: "b", title: "B", prompt: "beta only" },
      ],
      { sessionId: "plan-proof-queue", toolCallId: "plan-proof-queue-tool" },
    );
    for (const worker of snapshot.workers) {
      expect(worker.fleet?.context?.allocatedTokens).toBe(32768);
    }
    const queued = snapshots
      .flatMap((entry) => entry.workers)
      .find((worker: any) => worker.workerId === "b" && worker.waitingReason);
    expect(queued?.waitingReason).toContain("32768 token slot");
    expect(queued?.fleet?.context?.queued).toBe(true);
  });
});
