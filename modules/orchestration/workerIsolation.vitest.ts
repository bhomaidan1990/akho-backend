import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildExecutorPacket } from "../../internal/llm/modelRouter";
import { bindSessionToolAuthorization, forgetSessionToolAuthorization } from "../../internal/tools/permissions/permissionModes";
import { WorkerJournal } from "../../subagents/journal";
import type { SubtaskRunner } from "../../subagents/sequentialExecutor";
import { createPlanActCaller, PlanExecutionService } from "./planAct";
import {
  assertDelegationAllowed,
  buildWorkerIsolationEnvelope,
  childDelegationGrant,
  createArtifactOffloader,
  createMemoryArtifactStore,
  EXCLUDED_PARENT_STATE_KEYS,
  filterParentStateForWorker,
  isolateWorkerResponse,
  issueDelegationGrant,
  validateWorkerFileAccess,
} from "./workerIsolation";

const dirs: string[] = [];
function issuedGrant(maxDepth = 1, capabilities: string[] = ["delegate", "read_file"], sessionId = "parent-session") {
  bindSessionToolAuthorization(sessionId, {
    permissionMode: "autonomous",
    autonomousOptedIn: true,
    effectiveTools: ["delegate_research", "delegate_write"],
    toolPolicies: { delegate_research: "allowedWithoutPermission", delegate_write: "allowedWithoutPermission" },
  });
  return issueDelegationGrant({ sessionId, maxDepth, capabilities });
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function packet() {
  return buildExecutorPacket({
    ledger: { runId: "run-1", planId: "plan-1", planVersion: 2 },
    approvedObjective: "Isolate the worker",
    task: {
      id: "a",
      objective: "Read the scoped file",
      filesInScope: ["src"],
      acceptanceCriteria: ["evidence cited"],
      requiredCapabilities: ["read_file"],
      dependencies: [],
    },
    executor: {
      role: "executor",
      sessionId: "executor-session",
      modelId: "executor-model",
      contextLength: 65536,
      toolUse: true,
      healthy: true,
    },
  });
}

describe("parent state filtering", () => {
  it.each([...EXCLUDED_PARENT_STATE_KEYS])(
    "excludes %s from worker state",
    (key) => {
      const filtered = filterParentStateForWorker(
        {
          [key]: "parent-only-value",
          declaredFact: "kept",
        },
        ["declaredFact", key],
      );
      expect(filtered).toEqual({ declaredFact: "kept" });
      expect(JSON.stringify(filtered)).not.toContain("parent-only-value");
    },
  );

  it("excludes secrets, session, and tool grants at any depth", () => {
    const filtered = filterParentStateForWorker({
      apiKey: "secret-value",
      parentSessionId: "session-value",
      toolGrants: ["write_file"],
      nested: {
        password: "nested-secret",
        authorization: "Bearer nested",
        messages: ["nested-history"],
        fact: "kept",
      },
      list: [{ credential: "listed-secret", fact: "kept-too" }],
    }, ["nested", "list", "apiKey", "parentSessionId", "toolGrants"]);
    const text = JSON.stringify(filtered);
    for (const leaked of [
      "secret-value",
      "session-value",
      "write_file",
      "nested-secret",
      "nested-history",
      "listed-secret",
    ])
      expect(text).not.toContain(leaked);
    expect(filtered).toEqual({
      nested: { fact: "kept" },
      list: [{ fact: "kept-too" }],
    });
  });

  it("declared keys form the only slice, excluded keys never pass", () => {
    const filtered = filterParentStateForWorker(
      { fact: "kept", other: "dropped", messages: ["history"], todos: [] },
      ["fact", "messages", "todos"],
    );
    expect(filtered).toEqual({ fact: "kept" });
  });

  it("leak test: envelope carries packet identity and no parent-only state", () => {
    const envelope = buildWorkerIsolationEnvelope({
      packet: packet(),
      parentState: {
        messages: ["parent conversation"],
        todos: ["parent todo"],
        structuredResponse: { answer: "parent" },
        _summarizationEvent: { cutoffIndex: 9 },
        threadToolCallCount: 42,
        apiKey: "parent-secret",
        declaredFact: "scoped fact",
      },
      declaredStateKeys: ["declaredFact"],
      delegation: issuedGrant(1, ["delegate"]),
    });
    expect(envelope.ledger).toEqual({
      runId: "run-1",
      planId: "plan-1",
      planVersion: 2,
    });
    expect(envelope.taskId).toBe("a");
    expect(envelope.scopeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(envelope.filteredState).toEqual({ declaredFact: "scoped fact" });
    expect(envelope.childGrant.depth).toBe(1);
    const text = JSON.stringify(envelope);
    for (const leaked of [
      "parent conversation",
      "parent todo",
      "parent-secret",
    ])
      expect(text).not.toContain(leaked);
  });
});

describe("recursive delegation prevention", () => {
  const grant = issuedGrant();

  it("worker at maxDepth cannot create a delegation tree", () => {
    const child = childDelegationGrant(grant, "delegate");
    expect(child.depth).toBe(1);
    expect(() => assertDelegationAllowed(child, "delegate")).toThrow(
      /recursive delegation/,
    );
    expect(() => childDelegationGrant(child, "delegate")).toThrow(
      /delegation tree/,
    );
  });

  it("fails closed without registry authorization or capability", () => {
    expect(() =>
      assertDelegationAllowed({ ...grant }, "delegate"),
    ).toThrow(/registry/);
    expect(() => assertDelegationAllowed(undefined, "delegate")).toThrow(
      /fails closed/,
    );
    expect(() => assertDelegationAllowed(grant, "write_file")).toThrow(
      /not in the authorized grant/,
    );
    expect(() =>
      assertDelegationAllowed({ ...grant, depth: -1 }, "delegate"),
    ).toThrow(/registry|non-negative/);
  });

  it("explicit authorized deeper delegation works, widening does not", () => {
    const deep = issuedGrant(2);
    const child = childDelegationGrant(deep, "delegate", ["delegate"]);
    expect(child).toMatchObject({ depth: 1, maxDepth: 2 });
    expect(() =>
      childDelegationGrant(deep, "delegate", ["delegate", "terminal"]),
    ).toThrow(/widens/);
  });
});

describe("response isolation", () => {
  it("only declared result and evidence return, raw history is stripped", () => {
    const { result, strippedKeys } = isolateWorkerResponse(
      {
        taskId: "a",
        attemptId: "attempt:run-1:a:1",
        schemaVersion: 1,
        status: "completed",
        summary: "done",
        findings: [
          {
            claim: "claim",
            evidence: [
              {
                path: "src/a.ts",
                line: 3,
                observation: "seen",
                verified: true,
              },
            ],
            rawToolOutput: "finding-raw",
          },
        ],
        filesRead: ["src/a.ts"],
        blockers: [],
        messages: ["worker history"],
        history: ["more history"],
        rawToolOutputs: ["raw output"],
        transcript: "full transcript",
        parentState: { messages: ["parent"] },
      },
      { taskId: "a", attemptId: "attempt:run-1:a:1" },
    );
    expect(strippedKeys).toEqual(
      expect.arrayContaining([
        "messages",
        "history",
        "rawToolOutputs",
        "transcript",
        "parentState",
      ]),
    );
    expect(result.taskId).toBe("a");
    expect(result.attemptId).toBe("attempt:run-1:a:1");
    expect(result.findings[0].evidence[0]).toMatchObject({
      path: "src/a.ts",
      verified: true,
    });
    const text = JSON.stringify(result);
    for (const leaked of ["worker history", "raw output", "full transcript"])
      expect(text).not.toContain(leaked);
  });

  it("identity mismatch and unknown status fail closed", () => {
    const base = {
      taskId: "a",
      attemptId: "attempt:run-1:a:1",
      schemaVersion: 1,
      status: "completed",
      summary: "done",
      findings: [],
      filesRead: [],
      blockers: [],
    };
    expect(() =>
      isolateWorkerResponse({ ...base, taskId: "b" }, { taskId: "a", attemptId: "attempt:run-1:a:1" }),
    ).toThrow(/identity mismatch/);
    expect(() =>
      isolateWorkerResponse(
        { ...base, attemptId: "attempt:run-1:a:2" },
        { taskId: "a", attemptId: "attempt:run-1:a:1" },
      ),
    ).toThrow(/identity mismatch/);
    expect(() =>
      isolateWorkerResponse({ ...base, status: "done" }, { taskId: "a", attemptId: "attempt:run-1:a:1" }),
    ).toThrow(/unknown status/);
  });
});

describe("filesystem permission validation", () => {
  function workspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-isolation-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "worker-outside-"));
    dirs.push(root, outside);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export {};\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
    fs.symlinkSync(outside, path.join(root, "src", "escape"));
    const policy = {
      authorize: (target: string) => path.join(root, target),
    };
    return { root, policy };
  }

  it("read inside packet scope passes the existing workspace policy", () => {
    const { root, policy } = workspace();
    const authorized = validateWorkerFileAccess({
      policy,
      path: "src/a.ts",
      intent: "read",
      kind: "read",
      filesInScope: ["src"],
    });
    expect(authorized).toBe(path.join(root, "src", "a.ts"));
  });

  it("read and write stay separated, write scope is packet limited", () => {
    const { policy } = workspace();
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "src/a.ts",
        intent: "write",
        kind: "read",
        filesInScope: ["src"],
      }),
    ).toThrow(/separated/);
    expect(
      validateWorkerFileAccess({
        policy,
        path: "src/new.ts",
        intent: "write",
        kind: "write",
        filesInScope: ["src"],
      }),
    ).toContain("new.ts");
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "other/new.ts",
        intent: "write",
        kind: "write",
        filesInScope: ["src"],
      }),
    ).toThrow(/outside the packet filesInScope/);
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "src/new.ts",
        intent: "write",
        kind: "write",
        filesInScope: [],
      }),
    ).toThrow(/filesInScope is empty/);
  });

  it("traversal and absolute paths are rejected before the policy", () => {
    const { policy } = workspace();
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "../outside.txt",
        intent: "read",
        kind: "read",
        filesInScope: ["src"],
      }),
    ).toThrow(/workspace relative/);
    expect(() =>
      validateWorkerFileAccess({
        policy,
        path: "/etc/passwd",
        intent: "read",
        kind: "read",
        filesInScope: ["src"],
      }),
    ).toThrow(/workspace relative/);
  });
});

describe("context offloading", () => {
  it("small output stays inline, large output becomes a capped hash ref", () => {
    const store = createMemoryArtifactStore(4);
    const offloader = createArtifactOffloader(store, {
      maxInlineChars: 16,
      maxArtifactBytes: 4096,
    });
    expect(offloader.offload("small", "short")).toEqual({ inline: "short" });
    const large = "x".repeat(1000);
    const offloaded = offloader.offload("worker a raw", large);
    expect(offloaded.inline).toBeUndefined();
    expect(offloaded.ref?.artifactId).toMatch(/^artifact:worker-a-raw:/);
    expect(offloaded.ref?.bytes).toBe(1000);
    expect(offloaded.ref?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(offloaded.ref?.preview.length).toBeLessThanOrEqual(200);
    expect(offloader.retrieve(offloaded.ref!.artifactId)).toBe(large);
  });

  it("caps fail closed and retrieval verifies the hash", () => {
    const store = createMemoryArtifactStore(1);
    const offloader = createArtifactOffloader(store, {
      maxInlineChars: 4,
      maxArtifactBytes: 64,
    });
    expect(() => offloader.offload("big", "y".repeat(100))).toThrow(/cap 64/);
    const first = offloader.offload("one", "12345678");
    expect(() => offloader.offload("two", "87654321")).toThrow(/store cap/);
    store.put(first.ref!.artifactId, "tampered-content");
    expect(() => offloader.retrieve(first.ref!.artifactId)).toThrow(
      /hash mismatch/,
    );
    expect(() => offloader.retrieve("artifact:missing:0")).toThrow(/unknown/);
  });
});

describe("planAct packet dispatch consumer", () => {
  it("prompt gets filtered slice only and raw worker output is offloaded by ref", async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-isolation-plan-"),
    );
    dirs.push(dir);
    const prompts: string[] = [];
    const runner: SubtaskRunner = async ({ subtask, prompt, attemptId }) => {
      prompts.push(prompt);
      return {
        result: {
          taskId: subtask.id,
          attemptId,
          schemaVersion: 1,
          status: "completed",
          summary: `done-${subtask.id}`,
          findings: [
            {
              claim: `claim-${subtask.id}`,
              evidence: [
                {
                  path: `${subtask.id}.ts`,
                  line: 1,
                  observation: `evidence-${subtask.id}`,
                  verified: true,
                },
              ],
            },
          ],
          filesRead: [`${subtask.id}.ts`],
          blockers: [],
          rawToolOutputs: ["r".repeat(500)],
          messages: ["worker history must not return"],
        } as never,
        usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
      };
    };
    const identity = (role: "planner" | "executor") => ({
      role,
      sessionId: `${role}-session`,
      modelId: `${role}-model`,
      origin: "local" as const,
      contextLength: 65536,
      toolUse: true,
      healthy: true,
    });
    const store = createMemoryArtifactStore(8);
    const result = await createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    ).submit({
      planInput: {
        schemaVersion: 1,
        objective: "Trace isolation",
        subtasks: [
          {
            id: "a",
            objective: "Objective a",
            acceptanceCriteria: ["evidence for a"],
            dependencies: [],
            requiredReadCapabilities: ["read_file"],
            risk: "low",
            budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          },
          {
            id: "b",
            objective: "Objective b",
            acceptanceCriteria: ["evidence for b"],
            dependencies: [],
            requiredReadCapabilities: ["read_file"],
            risk: "low",
            budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          },
        ],
      },
      runSubtask: runner,
      idempotencyKey: "session:plan:run-isolation:v1:hash",
      runId: "run-isolation",
      plannerExecutor: {
        planner: identity("planner"),
        executor: identity("executor"),
      },
      isolation: {
        parentState: {
          messages: ["parent conversation"],
          apiKey: "parent-secret",
          declaredFact: "scoped fact",
        },
        declaredStateKeys: ["declaredFact"],
        delegation: issuedGrant(1, ["delegate"]),
        workspacePolicy: { authorize: (target: string) => target },
        artifactStore: store,
        maxInlineChars: 64,
      },
    }).promise;
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("scoped fact");
    expect(prompts[0]).not.toContain("parent conversation");
    expect(prompts[0]).not.toContain("parent-secret");
    const record = result.records[0];
    expect(record.result?.summary).toBe("done-a");
    expect(JSON.stringify(record.result)).not.toContain("worker history");
    expect(JSON.stringify(record.result)).not.toContain("r".repeat(100));
    const ref = record.result?.artifacts?.find((entry) =>
      entry.startsWith("artifact:worker-a-raw:"),
    );
    expect(ref).toBeDefined();
    expect(store.get(ref!)).toContain("worker history must not return");
  });

  it("recursive delegation grant blocks dispatch before the worker runs", async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "worker-isolation-deny-"),
    );
    dirs.push(dir);
    let calls = 0;
    const runner: SubtaskRunner = async () => {
      calls += 1;
      throw new Error("must not run");
    };
    const identity = (role: "planner" | "executor") => ({
      role,
      sessionId: `${role}-session`,
      modelId: `${role}-model`,
      origin: "local" as const,
      contextLength: 65536,
      toolUse: true,
      healthy: true,
    });
    const result = await createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(dir) }),
    ).submit({
      planInput: {
        schemaVersion: 1,
        objective: "Trace isolation",
        subtasks: [
          {
            id: "a",
            objective: "Objective a",
            acceptanceCriteria: ["evidence for a"],
            dependencies: [],
            requiredReadCapabilities: ["read_file"],
            risk: "low",
            budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          },
          {
            id: "b",
            objective: "Objective b",
            acceptanceCriteria: ["evidence for b"],
            dependencies: [],
            requiredReadCapabilities: ["read_file"],
            risk: "low",
            budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
          },
        ],
      },
      runSubtask: runner,
      idempotencyKey: "session:plan:run-isolation-deny:v1:hash",
      runId: "run-isolation-deny",
      plannerExecutor: {
        planner: identity("planner"),
        executor: identity("executor"),
      },
      isolation: {
        workspacePolicy: { authorize: (target: string) => target },
        delegation: childDelegationGrant(issuedGrant(1, ["delegate"]), "delegate"),
      },
    }).promise;
    expect(calls).toBe(0);
    expect(result.records[0].status).not.toBe("completed");
  });
});

describe("review fixes stage6 fail-closed", () => {
  it("declared keys empty or absent means empty parent state slice", () => {
    expect(filterParentStateForWorker({ fact: "x" })).toEqual({});
    expect(filterParentStateForWorker({ fact: "x" }, [])).toEqual({});
    expect(filterParentStateForWorker({ fact: "x" }, ["fact"])).toEqual({ fact: "x" });
  });

  it("exact response identity is required", () => {
    const base = { schemaVersion: 1, status: "completed", summary: "done", findings: [], filesRead: [], blockers: [] };
    expect(() => isolateWorkerResponse({ ...base, attemptId: "att-1" }, { taskId: "a", attemptId: "att-1" })).toThrow(/identity/);
    expect(() => isolateWorkerResponse({ ...base, taskId: "a" }, { taskId: "a", attemptId: "att-1" })).toThrow(/identity/);
    expect(isolateWorkerResponse({ ...base, taskId: "a", attemptId: "att-1" }, { taskId: "a", attemptId: "att-1" }).result.taskId).toBe("a");
    expect(() => isolateWorkerResponse({ ...base, taskId: "a", attemptId: "att-1" }, { taskId: "a" } as never)).toThrow(/identity/);
  });

  it("no synthetic delegation grant and workspace policy is mandatory at dispatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-isolation-mandatory-"));
    dirs.push(dir);
    let calls = 0;
    const runner: SubtaskRunner = async () => { calls += 1; throw new Error("must not run"); };
    const identity = (role: "planner" | "executor") => ({
      role, sessionId: `${role}-session`, modelId: `${role}-model`,
      origin: "local" as const, contextLength: 65536, toolUse: true, healthy: true,
    });
    const planInput = {
      schemaVersion: 1, objective: "Mandatory isolation",
      subtasks: ["a", "b"].map((id) => ({ id, objective: `Objective ${id}`, acceptanceCriteria: ["evidence"], dependencies: [], requiredReadCapabilities: ["read_file"], risk: "low", budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 } })),
    };
    const submit = (runId: string, isolation?: Record<string, unknown>) =>
      createPlanActCaller(new PlanExecutionService({ journal: new WorkerJournal(path.join(dir, runId)) })).submit({
        planInput, runSubtask: runner, idempotencyKey: runId, runId,
        plannerExecutor: { planner: identity("planner"), executor: identity("executor") },
        isolation: isolation as never,
      }).promise;
    const noGrant = await submit("run-no-grant", { workspacePolicy: { authorize: (target: string) => target } });
    expect(noGrant.records[0].status).not.toBe("completed");
    const noPolicy = await submit("run-no-policy", { delegation: issuedGrant(1, ["delegate"]) });
    expect(noPolicy.records[0].status).not.toBe("completed");
    const isolationOnly = await createPlanActCaller(new PlanExecutionService({ journal: new WorkerJournal(path.join(dir, "run-isolation-only")) })).submit({
      planInput, runSubtask: runner, idempotencyKey: "run-isolation-only", runId: "run-isolation-only",
      isolation: { delegation: issuedGrant(1, ["delegate"]), workspacePolicy: { authorize: (target: string) => target } },
    }).promise;
    expect(isolationOnly.records[0].status).not.toBe("completed");
    expect(calls).toBe(0);
  });
});

describe("review2 unforgeable grant and packet tool scope", () => {
  it("forged or revoked grants fail closed, autonomous issued grant needs no prompt", () => {
    const grant = issuedGrant(1, ["delegate"], "review2-session");
    expect(() => assertDelegationAllowed(grant, "delegate")).not.toThrow();
    expect(() => assertDelegationAllowed({ ...grant }, "delegate")).toThrow(/not issued/);
    expect(() => assertDelegationAllowed(JSON.parse(JSON.stringify(grant)), "delegate")).toThrow(/not issued/);
    forgetSessionToolAuthorization("review2-session");
    expect(() => assertDelegationAllowed(grant, "delegate")).toThrow(/no central registry/);
    expect(() => issueDelegationGrant({ sessionId: "missing-session" })).toThrow(/no central registry/);
  });

  it("permission resolver integration: session mode, user override, deny, ask, autonomous", () => {
    const bind = (sessionId: string, extra: Record<string, unknown>) =>
      bindSessionToolAuthorization(sessionId, {
        permissionMode: "autonomous", autonomousOptedIn: true,
        effectiveTools: ["delegate_research", "delegate_write"],
        toolPolicies: { delegate_research: "allowedWithPermission", delegate_write: "allowedWithPermission" },
        ...extra,
      } as never);
    bind("perm-chat", { sessionMode: "chat" });
    expect(() => issueDelegationGrant({ sessionId: "perm-chat", capability: "delegate_write", capabilities: ["delegate_write"] })).toThrow(/disables delegate_write/);
    bind("perm-chat-override", { sessionMode: "chat", toolModeAccess: { chat: ["read", "write"] } });
    expect(issueDelegationGrant({ sessionId: "perm-chat-override", capability: "delegate_write", capabilities: ["delegate_write"] }).toolName).toBe("delegate_write");
    bind("perm-deny", { sessionMode: "agent", permissionRules: [{ id: "r1", createdAt: 1, toolName: "delegate_research", decision: "deny" }] });
    expect(() => issueDelegationGrant({ sessionId: "perm-deny" })).toThrow(/remembered-deny/);
    bind("perm-manual", { sessionMode: "agent", permissionMode: "manual" });
    expect(() => issueDelegationGrant({ sessionId: "perm-manual" })).toThrow(/requires approval/);
    bind("perm-auto", { sessionMode: "agent" });
    expect(issueDelegationGrant({ sessionId: "perm-auto" }).toolName).toBe("delegate_research");
    bind("perm-inactive", { sessionMode: "agent", effectiveTools: [] });
    expect(() => issueDelegationGrant({ sessionId: "perm-inactive" })).toThrow(/inactive/);
    for (const s of ["perm-chat", "perm-chat-override", "perm-deny", "perm-manual", "perm-auto", "perm-inactive"]) forgetSessionToolAuthorization(s);
  });

  it("empty packet scope denies read write list and delete at the tool boundary", async () => {
    const { createPacketFileAccess } = await import("./workerIsolation");
    const { guardWorkerPacketScope } = await import("../../subagents/toolExecutor");
    const access = createPacketFileAccess({
      policy: { authorize: (target: string) => target },
      kind: "write",
      filesInScope: [],
      scopeHash: "sha256:test",
    });
    for (const intent of ["read", "write", "list", "delete"] as const)
      expect(() => access.authorize(intent, "src/a.ts")).toThrow(/empty/);
    expect(guardWorkerPacketScope(access, "read_file", { filepath: "src/a.ts" })).toContain("Blocked");
    expect(guardWorkerPacketScope(access, "ls", { dirPath: "src" })).toContain("Blocked");
    expect(guardWorkerPacketScope(access, "write_file", { filepath: "src/a.ts" })).toContain("Blocked");
    expect(guardWorkerPacketScope(access, "delete_file", { filepath: "src/a.ts" })).toContain("Blocked");
    const scoped = createPacketFileAccess({
      policy: { authorize: (target: string) => target },
      kind: "write",
      filesInScope: ["src/a.ts"],
      scopeHash: "sha256:test",
    });
    expect(guardWorkerPacketScope(scoped, "read_file", { filepath: "src/a.ts" })).toBeUndefined();
    expect(guardWorkerPacketScope(scoped, "ls", { dirPath: "src" })).toBeUndefined();
    expect(guardWorkerPacketScope(scoped, "write_file", { filepath: "src/b.ts" })).toContain("outside");
    expect(guardWorkerPacketScope(scoped, "delete_file", { filepath: "src/a.ts" })).toBeUndefined();
    expect(guardWorkerPacketScope(scoped, "grep_search", {})).toContain("Blocked");
  });

  it("write subtask dispatches through isolation and writes only in packet scope", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-write-e2e-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "src"));
    const identity = (role: "planner" | "executor") => ({
      role, sessionId: `${role}-session`, modelId: `${role}-model`,
      origin: "local" as const, contextLength: 65536, toolUse: true, healthy: true,
    });
    let calls = 0;
    const runner: SubtaskRunner = async ({ subtask, attemptId, fileAccess }) => {
      calls += 1;
      expect(fileAccess).toBeDefined();
      expect(() => fileAccess!.authorize("write", "src/outside.ts")).toThrow(/outside/);
      const target = fileAccess!.authorize("write", "src/a.ts");
      fs.writeFileSync(path.join(dir, target), "written through packet scope\n");
      return {
        result: {
          taskId: subtask.id, attemptId, schemaVersion: 1 as const, status: "completed" as const,
          summary: "wrote src/a.ts",
          findings: [{ claim: "written", evidence: [{ path: "src/a.ts", line: 1, observation: "written through packet scope", verified: true }] }],
          filesRead: ["src/a.ts"], blockers: [],
        },
        usage: { contextTokens: 10, toolCalls: 1, tokens: 5, wallMs: 1 },
      };
    };
    const writeTask = (id: string) => ({
      id, objective: "Write " + id, acceptanceCriteria: ["file written"], dependencies: [],
      requiredReadCapabilities: ["read_file"], writeCapabilities: ["edit_file"],
      kind: "write" as const, mode: "write" as const, files: ["src/a.ts"], risk: "low",
      budget: { contextTokens: 8000, toolCalls: 8, timeSeconds: 300 },
    });
    const result = await createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(path.join(dir, "journal")) }),
    ).submit({
      planInput: { schemaVersion: 1, objective: "Write e2e", subtasks: [writeTask("w1"), writeTask("w2")] },
      validationOptions: { allowWriteTasks: true },
      runSubtask: runner,
      idempotencyKey: "write-e2e", runId: "run-write-e2e",
      plannerExecutor: { planner: identity("planner"), executor: identity("executor") },
      isolation: {
        delegation: issuedGrant(1, ["delegate"]),
        workspacePolicy: { authorize: (target: string) => target },
      },
    }).promise;
    expect(calls).toBe(2);
    expect(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8")).toContain("packet scope");
    expect(result.records.every((record) => record.status === "completed")).toBe(true);
    const noIsolation = await createPlanActCaller(
      new PlanExecutionService({ journal: new WorkerJournal(path.join(dir, "journal2")) }),
    ).submit({
      planInput: { schemaVersion: 1, objective: "Write e2e", subtasks: [writeTask("w1"), writeTask("w2")] },
      validationOptions: { allowWriteTasks: true },
      runSubtask: runner,
      idempotencyKey: "write-e2e-denied", runId: "run-write-e2e-denied",
    }).promise;
    expect(calls).toBe(2);
    expect(noIsolation.workersStarted).toBe(0);
    expect(noIsolation.notice).toContain("mandatory isolation");
  });
});
