import { describe, expect, it } from "vitest";

import {
  assessDecomposition,
  decompositionToPlanDocument,
  prepareDecompositionPlan,
  repairDecompositionPlan,
  validateDecompositionPlan,
} from "./decompositionPlan";

const task = (id: string, dependencies: string[] = [], extra = {}) => ({
  id,
  objective: `Investigate ${id}`,
  acceptanceCriteria: [`${id} answered with evidence`],
  dependencies,
  requiredReadCapabilities: ["read_file", "grep_search"],
  risk: "normal",
  budget: { contextTokens: 10000, toolCalls: 10, timeSeconds: 120 },
  ...extra,
});

const plan = (subtasks: unknown[]) => ({
  schemaVersion: 1,
  objective: "Understand the system",
  subtasks,
});

describe("assessDecomposition", () => {
  it("bypasses simple tasks", () => {
    const result = assessDecomposition({
      taskType: "simple",
      scopeFiles: 2,
      independentAreas: 1,
      acceptanceCriteria: 1,
      risk: "low",
    });
    expect(result.decompose).toBe(false);
  });

  it("multi-file scope alone never triggers", () => {
    const result = assessDecomposition({
      taskType: "complex",
      scopeFiles: 200,
      contextTokens: 90000,
      contextLimit: 100000,
      independentAreas: 1,
      acceptanceCriteria: 1,
      risk: "high",
    });
    expect(result.decompose).toBe(false);
  });

  it("triggers on independent areas, criteria and context pressure", () => {
    const result = assessDecomposition({
      taskType: "complex",
      scopeFiles: 30,
      contextTokens: 80000,
      contextLimit: 100000,
      independentAreas: 3,
      acceptanceCriteria: 4,
      risk: "normal",
    });
    expect(result.decompose).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(4);
  });

  it("unknown context pressure does not invent a score", () => {
    const result = assessDecomposition({
      taskType: "standard",
      scopeFiles: 5,
      independentAreas: 2,
      acceptanceCriteria: 2,
      risk: "low",
    });
    expect(result.decompose).toBe(false);
  });
});

describe("validateDecompositionPlan", () => {
  it("accepts a valid plan and orders sequentially by dependency", () => {
    const result = validateDecompositionPlan(
      plan([task("synthesis", ["a", "b"]), task("a"), task("b", ["a"])]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.order).toEqual(["a", "b", "synthesis"]);
      expect(result.planHash).toMatch(/^[0-9a-f]{8}$/);
      const doc = decompositionToPlanDocument(result.plan, {
        id: "plan-1",
        title: "Decomposition",
        now: 123,
      });
      expect(doc.tasks.map((t) => t.id)).toEqual(["a", "b", "synthesis"]);
      expect(doc.tasks[2].dependencies).toEqual(["a", "b"]);
      expect(doc.tasks[0].status).toBe("pending");
    }
  });

  it("preserves explicit vision requirements and defaults them off", () => {
    const withVision = validateDecompositionPlan(
      plan([task("a", [], { requiresVision: true }), task("b")]),
    );
    expect(withVision.ok).toBe(true);
    if (withVision.ok) {
      expect(withVision.plan.subtasks[0].requiresVision).toBe(true);
      expect(withVision.plan.subtasks[1].requiresVision).toBe(false);
    }
    const malformed = validateDecompositionPlan(
      plan([task("a", [], { requiresVision: "yes" }), task("b")]),
    );
    expect(malformed.ok).toBe(false);
  });

  it("preserves bounded task context and required file scope through validation and PlanDocument conversion", () => {
    const context =
      "Original request constraints and relevant workspace file paths.";
    const files = ["src/a.ts", "test/a.test.ts"];
    const result = validateDecompositionPlan(
      plan([
        task("a", [], { context, files }),
        task("b", [], {
          context: "Inspect related tests.",
          files: ["src/b.ts"],
        }),
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.plan.subtasks[0].context).toBe(context);
      expect(result.plan.subtasks[0].files).toEqual(files);
      const doc = decompositionToPlanDocument(result.plan, {
        id: "plan-context",
        title: "Context handoff",
        now: 123,
      });
      expect(doc.tasks[0].description).toBe("Investigate a");
      expect(doc.tasks[0].context).toBe(context);
      expect(doc.tasks[0].files).toEqual(files);
    }
    const tooLong = validateDecompositionPlan(
      plan([task("a", [], { context: "x".repeat(12001) }), task("b")]),
    );
    expect(tooLong.ok).toBe(false);
  });

  it("bounds and validates the required workspace file list", () => {
    const valid = validateDecompositionPlan(
      plan([
        task("a", [], { files: ["src/a.ts", "test/a.test.ts"] }),
        task("b"),
      ]),
    );
    expect(valid.ok).toBe(true);
    expect(
      validateDecompositionPlan(
        plan([
          task("a", [], {
            files: Array.from({ length: 41 }, () => "src/a.ts"),
          }),
          task("b"),
        ]),
      ).ok,
    ).toBe(false);
    expect(
      validateDecompositionPlan(
        plan([task("a", [], { files: [""] }), task("b")]),
      ).ok,
    ).toBe(false);
  });

  it("rejects malformed output", () => {
    expect(validateDecompositionPlan("nope").ok).toBe(false);
    expect(validateDecompositionPlan(plan([task("only")])).ok).toBe(false);
    expect(
      validateDecompositionPlan({
        ...plan([task("a"), task("b")]),
        schemaVersion: 2,
      }).ok,
    ).toBe(false);
  });

  it("allows exactly one write task only for an explicitly approved Plan dispatch", () => {
    const singleWrite = plan([
      task("single-write", [], {
        objective: "Implement the reviewed change",
        kind: "write",
        mode: "write",
        writeCapabilities: ["edit_file"],
        risk: "normal",
      }),
    ]);

    expect(validateDecompositionPlan(singleWrite).ok).toBe(false);
    expect(
      validateDecompositionPlan(singleWrite, undefined, {
        allowWriteTasks: true,
      }).ok,
    ).toBe(false);
    const approved = validateDecompositionPlan(singleWrite, undefined, {
      allowWriteTasks: true,
      allowSingleWriteTask: true,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.order).toEqual(["single-write"]);
      expect(approved.plan.subtasks).toHaveLength(1);
    }

    const singleRead = plan([task("single-read")]);
    expect(
      validateDecompositionPlan(singleRead, undefined, {
        allowWriteTasks: true,
        allowSingleWriteTask: true,
      }).ok,
    ).toBe(false);
  });

  it("allows exactly one read task only for an explicit resume dispatch", () => {
    const singleRead = plan([task("docs")]);
    expect(validateDecompositionPlan(singleRead).ok).toBe(false);
    const resumed = validateDecompositionPlan(singleRead, undefined, {
      allowSingleReadTask: true,
    });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(resumed.order).toEqual(["docs"]);

    const singleWrite = plan([
      task("write", [], {
        kind: "write",
        mode: "write",
        writeCapabilities: ["edit_file"],
      }),
    ]);
    expect(
      validateDecompositionPlan(singleWrite, undefined, {
        allowSingleReadTask: true,
      }).ok,
    ).toBe(false);
    expect(
      validateDecompositionPlan(
        plan([task("docs", [], { writeCapabilities: ["edit_file"] })]),
        undefined,
        { allowSingleReadTask: true },
      ).ok,
    ).toBe(false);
    expect(
      validateDecompositionPlan(
        plan([
          task("docs", [], {
            requiredReadCapabilities: ["run_terminal_command"],
          }),
        ]),
        undefined,
        { allowSingleReadTask: true },
      ).ok,
    ).toBe(false);
    expect(
      validateDecompositionPlan(
        plan([task("docs", [], { shell: true })]),
        undefined,
        { allowSingleReadTask: true },
      ).ok,
    ).toBe(false);
  });

  it("rejects nested subtasks and unknown fields (issue #8)", () => {
    const nested = validateDecompositionPlan(
      plan([task("a", [], { subtasks: [task("inner")] }), task("b")]),
    );
    expect(nested.ok).toBe(false);
    const smuggled = validateDecompositionPlan(
      plan([task("a", [], { terminal: true }), task("b")]),
    );
    expect(smuggled.ok).toBe(false);
    const planLevel = validateDecompositionPlan({
      ...plan([task("a"), task("b")]),
      workers: 4,
    });
    expect(planLevel.ok).toBe(false);
  });

  it("rejects duplicate ids and unknown dependencies", () => {
    const dup = validateDecompositionPlan(plan([task("a"), task("a")]));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join(" ")).toContain("duplicate");
    const unknown = validateDecompositionPlan(
      plan([task("a", ["ghost"]), task("b")]),
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors.join(" ")).toContain("unknown");
  });

  it("rejects cycles and self dependencies", () => {
    const cycle = validateDecompositionPlan(
      plan([task("a", ["b"]), task("b", ["a"])]),
    );
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.errors.join(" ")).toContain("cycle");
    expect(
      validateDecompositionPlan(plan([task("a", ["a"]), task("b")])).ok,
    ).toBe(false);
  });

  it("rejects over-limit task counts and string limits", () => {
    const many = Array.from({ length: 25 }, (_, i) => task(`t${i}`));
    expect(validateDecompositionPlan(plan(many)).ok).toBe(false);
    const long = task("a", [], { objective: "x".repeat(601) });
    expect(validateDecompositionPlan(plan([long, task("b")])).ok).toBe(false);
  });

  it("rejects capability escalation and write mode attempts", () => {
    const write = task("a", [], { requiredReadCapabilities: ["edit_file"] });
    expect(validateDecompositionPlan(plan([write, task("b")])).ok).toBe(false);
    const terminal = task("a", [], {
      requiredReadCapabilities: ["run_terminal_command"],
    });
    expect(validateDecompositionPlan(plan([terminal, task("b")])).ok).toBe(
      false,
    );
    const mode = task("a", [], { mode: "write" });
    expect(validateDecompositionPlan(plan([mode, task("b")])).ok).toBe(false);
    const smuggled = task("a", [], { permissions: ["write"] });
    expect(validateDecompositionPlan(plan([smuggled, task("b")])).ok).toBe(
      false,
    );
    const claimed = task("a", [], { status: "completed" });
    expect(validateDecompositionPlan(plan([claimed, task("b")])).ok).toBe(
      false,
    );
  });

  it("rejects aggregate budget exhaustion", () => {
    const big = (id: string) =>
      task(id, [], {
        budget: { contextTokens: 150000, toolCalls: 80, timeSeconds: 1000 },
      });
    const result = validateDecompositionPlan(plan([big("a"), big("b")]));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("aggregate");
  });

  it("unknown cost cannot bypass a configured cost cap", () => {
    const result = validateDecompositionPlan(plan([task("a"), task("b")]), {
      maxContextTokens: 200000,
      maxToolCalls: 120,
      maxTimeSeconds: 1800,
      maxCostUsd: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("cost");
  });

  it("rejects dependency depth beyond the limit", () => {
    const chain = [
      task("a"),
      task("b", ["a"]),
      task("c", ["b"]),
      task("d", ["c"]),
      task("e", ["d"]),
    ];
    const result = validateDecompositionPlan(plan(chain));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("depth");
  });
});

describe("repairDecompositionPlan deterministic split", () => {
  const repaired = (input: unknown, options = {}) =>
    repairDecompositionPlan(input, options) as {
      objective: string;
      subtasks: Record<string, any>[];
    };

  it("splits zero subtasks with an objective into parallel investigate and verify read-only subtasks", () => {
    const result = repaired({
      schemaVersion: 1,
      objective: "Trace the resume path",
      subtasks: [],
    });
    expect(result.objective).toBe("Trace the resume path");
    expect(result.subtasks.map((subtask) => subtask.id)).toEqual([
      "investigate",
      "evidence-verification",
    ]);
    for (const subtask of result.subtasks) {
      expect(subtask.dependencies).toEqual([]);
      expect(subtask.kind).toBe("read");
      expect(subtask.mode).toBe("read-only");
      expect(subtask.writeCapabilities).toEqual([]);
      expect(subtask.requiredReadCapabilities.length).toBeGreaterThan(0);
      expect(subtask.objective).toContain("Trace the resume path");
    }
    expect(result.subtasks[1].objective).toContain("Independently verify");
    const validation = validateDecompositionPlan(result);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.order).toEqual([
        "investigate",
        "evidence-verification",
      ]);
    }
  });

  it("uses the caller objective for zero subtasks and stays invalid without any objective or active read capability", () => {
    const fromCaller = repaired(
      { schemaVersion: 1, subtasks: [] },
      { objective: "Review the queue" },
    );
    expect(fromCaller.subtasks).toHaveLength(2);
    expect(validateDecompositionPlan(fromCaller).ok).toBe(true);

    const noObjective = repaired({ schemaVersion: 1, subtasks: [] });
    expect(noObjective.subtasks).toHaveLength(0);
    expect(validateDecompositionPlan(noObjective).ok).toBe(false);

    const noActiveCaps = repaired(
      { schemaVersion: 1, objective: "Review the queue", subtasks: [] },
      { activeToolNames: ["run_terminal_command", "edit_file"] },
    );
    expect(noActiveCaps.subtasks).toHaveLength(0);
    expect(validateDecompositionPlan(noActiveCaps).ok).toBe(false);

    const droppedWrite = repaired({
      schemaVersion: 1,
      objective: "Change the queue",
      subtasks: [{ kind: "write", writeCapabilities: ["edit_file"] }],
    });
    expect(droppedWrite.subtasks).toHaveLength(0);
    expect(validateDecompositionPlan(droppedWrite).ok).toBe(false);
  });

  it("preserves one read subtask and adds a parallel independent evidence verification subtask", () => {
    const original = {
      id: "review-docs",
      objective: "Review docs with exact file evidence",
      context: "Only the resume documentation is in scope.",
      files: ["docs/resume.md"],
      acceptanceCriteria: ["exact file evidence"],
      dependencies: [],
      requiredReadCapabilities: ["read_file"],
      risk: "normal",
      budget: { contextTokens: 40000, toolCalls: 9, timeSeconds: 400 },
    };
    const result = repaired(
      {
        schemaVersion: 1,
        objective: "Resume docs review",
        subtasks: [original],
      },
      { activeToolNames: ["ls", "grep_search", "read_file"] },
    );
    expect(result.subtasks).toHaveLength(2);
    expect(result.subtasks[0]).toMatchObject({
      id: "review-docs",
      objective: original.objective,
      context: original.context,
      files: original.files,
      acceptanceCriteria: original.acceptanceCriteria,
      requiredReadCapabilities: ["read_file"],
      budget: original.budget,
    });
    const verification = result.subtasks[1];
    expect(verification.id).toBe("evidence-verification");
    expect(verification.dependencies).toEqual([]);
    expect(verification.objective).toContain("Independently verify");
    expect(verification.objective).toContain(original.objective);
    expect(verification.context).toBe(original.context);
    expect(verification.files).toEqual(original.files);
    expect(verification.acceptanceCriteria).toEqual(
      original.acceptanceCriteria,
    );
    expect(verification.requiredReadCapabilities).toEqual(["read_file"]);
    expect(verification.kind).toBe("read");
    expect(verification.mode).toBe("read-only");
    expect(verification.writeCapabilities).toEqual([]);
    expect(verification.budget.contextTokens).toBe(32768);
    expect(validateDecompositionPlan(result).ok).toBe(true);
  });

  it("preserves zero and one subtask when the caller opts out of deterministic split", () => {
    const empty = repaired(
      { schemaVersion: 1, objective: "Review the queue", subtasks: [] },
      { allowDeterministicSplit: false },
    );
    expect(empty.subtasks).toHaveLength(0);
    const single = repaired(plan([task("docs")]), {
      allowDeterministicSplit: false,
    });
    expect(single.subtasks.map((subtask) => subtask.id)).toEqual(["docs"]);
  });

  it("keeps exactly one read subtask for an explicit resume", () => {
    const result = repaired(plan([task("docs")]), {
      allowSingleReadTask: true,
    });
    expect(result.subtasks.map((subtask) => subtask.id)).toEqual(["docs"]);
    expect(
      validateDecompositionPlan(result, undefined, {
        allowSingleReadTask: true,
      }).ok,
    ).toBe(true);
  });

  it("never splits or grants write and never repairs escalated capabilities", () => {
    const write = repaired(
      plan([
        task("write", [], {
          kind: "write",
          mode: "write",
          writeCapabilities: ["edit_file"],
        }),
      ]),
    );
    expect(write.subtasks).toHaveLength(1);
    expect(write.subtasks[0].kind).toBe("write");
    expect(validateDecompositionPlan(write).ok).toBe(false);

    const escalated = repaired(
      plan([task("a", [], { requiredReadCapabilities: ["edit_file"] })]),
    );
    expect(escalated.subtasks).toHaveLength(1);
    expect(validateDecompositionPlan(escalated).ok).toBe(false);

    const readWithWriteCaps = repaired(
      plan([task("a", [], { writeCapabilities: ["edit_file"] })]),
    );
    expect(readWithWriteCaps.subtasks).toHaveLength(1);
    expect(validateDecompositionPlan(readWithWriteCaps).ok).toBe(false);

    const noActiveCaps = repaired(plan([task("a")]), {
      activeToolNames: [],
    });
    expect(noActiveCaps.subtasks).toHaveLength(0);
    expect(validateDecompositionPlan(noActiveCaps).ok).toBe(false);
  });

  it("deterministically removes only the cycle-closing dependency edge in plain read-only plans", () => {
    const result = repaired(
      plan([task("a", ["b"]), task("b", ["c"]), task("c", ["a"])]),
    );
    expect(
      result.subtasks.map((subtask) => [subtask.id, subtask.dependencies]),
    ).toEqual([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", []],
    ]);
    const validation = validateDecompositionPlan(result);
    expect(validation.ok).toBe(true);
    if (validation.ok) expect(validation.order).toEqual(["c", "b", "a"]);
  });

  it("does not remove cycle edges from write or escalated plans", () => {
    const writeCycle = repaired(
      plan([
        task("a", ["b"], {
          kind: "write",
          mode: "write",
          writeCapabilities: ["edit_file"],
        }),
        task("b", ["a"]),
      ]),
    );
    expect(writeCycle.subtasks[1].dependencies).toEqual(["a"]);
    const writeValidation = validateDecompositionPlan(writeCycle, undefined, {
      allowWriteTasks: true,
    });
    expect(writeValidation.ok).toBe(false);
    if (!writeValidation.ok) {
      expect(writeValidation.errors.join(" ")).toContain("cycle");
    }

    const escalatedCycle = repaired(
      plan([
        task("a", ["b"], { requiredReadCapabilities: ["edit_file"] }),
        task("b", ["a"]),
      ]),
    );
    expect(escalatedCycle.subtasks[1].dependencies).toEqual(["a"]);
    expect(validateDecompositionPlan(escalatedCycle).ok).toBe(false);
  });
});

describe("prepareDecompositionPlan queue continuation", () => {
  it("repairs soft tasks, isolates accidental write, and queues over cap", () => {
    const subtasks = [
      { title: "Check routing", prompt: "Trace routing" },
      { id: "write-it", objective: "Implement routing", kind: "write", mode: "write", writeCapabilities: ["edit_file"] },
      { id: "after-write", objective: "Verify implementation", dependencies: ["write-it"] },
      ...Array.from({ length: 9 }, (_, i) => task(`area-${i}`)),
    ];
    const prepared = prepareDecompositionPlan({ schemaVersion: 1, objective: "Understand routing", subtasks });
    expect(prepared.rejectedSubtasks.map((t) => t.id)).toEqual(expect.arrayContaining(["write-it", "after-write"]));
    expect(prepared.plans).toHaveLength(1);
    const all = prepared.plans.flatMap((p: any) => p.subtasks);
    expect(all).toHaveLength(10);
    expect(all[0].objective).toContain("Understand routing");
    for (const batch of prepared.plans) {
      expect(validateDecompositionPlan(batch, { maxContextTokens: 1000000, maxToolCalls: 500, maxTimeSeconds: 10000 }).ok).toBe(true);
    }
  });
});

describe("prepareDecompositionPlan continuation batches", () => {
  it("queues tasks beyond the plan cap instead of dropping them", () => {
    const prepared = prepareDecompositionPlan(plan(Array.from({length:30},(_,i)=>task(`t-${i}`))));
    expect(prepared.plans.map((p:any)=>p.subtasks.length)).toEqual([24,6]);
  });
});

describe("#133 repair caps and accidental write", () => {
  it("isolates accidental write kind and queues overflow as continuation", () => {
    const tasks = Array.from({length:10},(_,i)=>({id:`t${i}`,objective:`task ${i}`,kind: i===0?"write":"read",requiredReadCapabilities:["read_file"]}));
    const r:any = repairDecompositionPlan({schemaVersion:1,objective:"x",subtasks:tasks});
    expect(r.subtasks[0].kind).toBe("read");
    expect(r.subtasks).toHaveLength(10);
    expect(r.continuationObjectives).toBeUndefined();
  });
});

describe("#133 continuation batch dependency order", () => {
  it("orders dependencies before dependents across batches", () => {
    const subtasks = [
      task("dependent", ["foundation"]),
      ...Array.from({ length: 24 }, (_, i) => task(`filler-${i}`)),
      task("foundation"),
    ];
    const prepared = prepareDecompositionPlan(plan(subtasks));
    const all = prepared.plans.flatMap((p: any) => p.subtasks);
    const ids = all.map((t: any) => t.id);
    expect(ids.indexOf("foundation")).toBeLessThan(ids.indexOf("dependent"));
    expect(all.find((t: any) => t.id === "dependent")).toBeDefined();
  });

  it("rejects a cycle spanning continuation batches instead of dropping its edges", () => {
    const subtasks = [
      task("cycle-a", ["cycle-b"]),
      ...Array.from({ length: 24 }, (_, i) => task("filler-" + i)),
      task("cycle-b", ["cycle-a"]),
      task("after-cycle", ["cycle-a"]),
    ];
    const prepared = prepareDecompositionPlan(plan(subtasks));
    expect(prepared.rejectedSubtasks.map((t) => t.id)).toEqual(
      expect.arrayContaining(["cycle-a", "cycle-b", "after-cycle"]),
    );
    const all = prepared.plans.flatMap((p: any) => p.subtasks);
    expect(all.map((t: any) => t.id)).not.toEqual(
      expect.arrayContaining(["cycle-a", "cycle-b", "after-cycle"]),
    );
    for (const batch of prepared.plans) {
      expect(validateDecompositionPlan(batch, { maxContextTokens: 1000000, maxToolCalls: 500, maxTimeSeconds: 10000 }).ok).toBe(true);
    }
  });
  it("propagates rejected and missing prerequisites through multi-level chains", () => {
    const subtasks = [
      task("write-root", [], { kind: "write", mode: "write", writeCapabilities: ["edit_file"] }),
      task("after-write", ["write-root"]),
      task("after-after-write", ["after-write"]),
      task("missing-root", ["does-not-exist"]),
      task("after-missing", ["missing-root"]),
      task("after-after-missing", ["after-missing"]),
      task("self-dep", ["self-dep"]),
      task("independent-a"),
      task("independent-b"),
    ];
    const prepared = prepareDecompositionPlan(plan(subtasks));
    expect(prepared.rejectedSubtasks.map((t) => t.id)).toEqual(
      expect.arrayContaining([
        "write-root",
        "after-write",
        "after-after-write",
        "missing-root",
        "after-missing",
        "after-after-missing",
        "self-dep",
      ]),
    );
    expect(
      prepared.rejectedSubtasks.find((t) => t.id === "missing-root")?.reason,
    ).toContain("missing subtask does-not-exist");
    const all = prepared.plans.flatMap((p: any) => p.subtasks);
    expect(all.map((t: any) => t.id)).toEqual(
      expect.arrayContaining(["independent-a", "independent-b"]),
    );
    expect(all.map((t: any) => t.id)).not.toEqual(
      expect.arrayContaining(["after-write", "after-missing", "self-dep"]),
    );
  });

  it("blocks dependents of a rejected prerequisite across continuation batches", () => {
    const subtasks = [
      ...Array.from({ length: 24 }, (_, i) => task(`filler-${i}`)),
      task("late-write", [], { kind: "write", mode: "write", writeCapabilities: ["edit_file"] }),
      task("late-dependent", ["late-write"]),
      task("late-dependent-2", ["late-dependent"]),
    ];
    const prepared = prepareDecompositionPlan(plan(subtasks));
    expect(prepared.rejectedSubtasks.map((t) => t.id)).toEqual(
      expect.arrayContaining(["late-write", "late-dependent", "late-dependent-2"]),
    );
    const all = prepared.plans.flatMap((p: any) => p.subtasks);
    expect(all).toHaveLength(24);
    expect(all.map((t: any) => t.id)).not.toContain("late-dependent");
  });
});
