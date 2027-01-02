import { z } from "zod";

import type { PlanDocument } from "../index";

/**
 * Bounded decomposition planning contracts (issue #16, M2.S2).
 *
 * Pure module: deterministic complexity assessment, a versioned
 * subtask schema, and validation that runs before any worker starts.
 * Planner output is untrusted. Strict objects reject unknown fields,
 * so a planner cannot smuggle permissions or extra capabilities
 * past validation. Write subtasks (issue #25, M5.S2) exist in the
 * schema but validation rejects them unless the caller explicitly
 * passes allowWriteTasks after presenting the plan for approval:
 * declaring a write kind never grants write permission by itself.
 */

export const DECOMPOSITION_PLAN_SCHEMA_VERSION = 1;

export const DECOMPOSITION_CAPS = {
  maxTasks: 24,
  maxConcurrentTasks: 8,
  minTasks: 2,
  maxDependenciesPerTask: 4,
  maxDependencyDepth: 4,
  maxAcceptanceCriteria: 6,
  objectiveChars: 600,
  maxTaskContextChars: 12000,
  acceptanceChars: 300,
  idChars: 64,
  maxPlannerOutputChars: 96000,
} as const;

/** Read capabilities a subtask may request. Mirrors the Phase A allowlist. */
export const READ_CAPABILITIES = [
  "ls",
  "grep_search",
  "file_glob_search",
  "read_file",
  "read_file_range",
] as const;
export type ReadCapability = (typeof READ_CAPABILITIES)[number];

export function activeReadCapabilities(
  activeToolNames?: readonly string[],
): ReadCapability[] {
  if (!activeToolNames) return [...READ_CAPABILITIES];
  const active = new Set(activeToolNames);
  return READ_CAPABILITIES.filter((name) => active.has(name));
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim().slice(0, max);
  return text || undefined;
}

function slugId(value: unknown, fallback: string, used: Set<string>): string {
  let base = (typeof value === "string" ? value : fallback)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, DECOMPOSITION_CAPS.idChars)
    .replace(/-+$/, "");
  if (!base) base = fallback;
  let id = base;
  let n = 2;
  while (used.has(id)) {
    const suffix = `-${n++}`;
    id = `${base.slice(0, DECOMPOSITION_CAPS.idChars - suffix.length)}${suffix}`;
  }
  used.add(id);
  return id;
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" ? Math.floor(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

// Deterministic repair is enforced before validation.
export function repairDecompositionPlan(
  input: unknown,
  options: {
    activeToolNames?: readonly string[];
    minContextTokens?: number;
    objective?: string;
    allowSingleReadTask?: boolean;
    allowDeterministicSplit?: boolean;
  } = {},
): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const record = input as Record<string, unknown>;
  const rawSubtasks = Array.isArray(record.subtasks) ? record.subtasks : [];
  const active = activeReadCapabilities(options.activeToolNames);
  const floor =
    options.minContextTokens !== undefined &&
    Number.isSafeInteger(options.minContextTokens) &&
    options.minContextTokens > 0
      ? options.minContextTokens
      : 32768;
  const used = new Set<string>();
  const idMap = new Map<string, string>();
  const subtasks: Record<string, unknown>[] = [];
  const plainReadSubtasks: boolean[] = [];
  for (const [index, raw] of rawSubtasks.slice(0, DECOMPOSITION_CAPS.maxTasks).entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const task = raw as Record<string, unknown>;
    const objective = boundedText(task.objective, DECOMPOSITION_CAPS.objectiveChars);
    if (!objective) continue;
    const originalId = typeof task.id === "string" ? task.id : "";
    const id = slugId(task.id, `subtask-${index + 1}`, used);
    if (originalId && !idMap.has(originalId)) idMap.set(originalId, id);
    const rawCapabilities = Array.isArray(task.requiredReadCapabilities)
      ? task.requiredReadCapabilities
      : [];
    const escalated =
      (task.requiredReadCapabilities !== undefined &&
        !Array.isArray(task.requiredReadCapabilities)) ||
      rawCapabilities.some(
        (name) =>
          typeof name !== "string" ||
          !(READ_CAPABILITIES as readonly string[]).includes(name),
      );
    const plainRead =
      !escalated &&
      (task.kind === undefined || task.kind === "read") &&
      (task.mode === undefined || task.mode === "read-only") &&
      (task.writeCapabilities === undefined ||
        (Array.isArray(task.writeCapabilities) &&
          task.writeCapabilities.length === 0)) &&
      task.localDelegation === undefined;
    const requested = rawCapabilities.filter(
      (name): name is ReadCapability =>
        typeof name === "string" && active.includes(name as ReadCapability),
    );
    const capabilities = [...new Set(requested)];
    if (capabilities.length === 0) {
      capabilities.push(
        ...active.filter((name) =>
          ["ls", "grep_search", "read_file"].includes(name),
        ),
      );
    }
    if (capabilities.length === 0) continue;
    const criteriaRaw = Array.isArray(task.acceptanceCriteria)
      ? task.acceptanceCriteria
      : [];
    const criteria = [
      ...new Set(
        criteriaRaw
          .map((item) => boundedText(item, DECOMPOSITION_CAPS.acceptanceChars))
          .filter((item): item is string => Boolean(item)),
      ),
    ].slice(0, DECOMPOSITION_CAPS.maxAcceptanceCriteria);
    const budgetRaw =
      task.budget && typeof task.budget === "object" && !Array.isArray(task.budget)
        ? (task.budget as Record<string, unknown>)
        : {};
    const filesRaw = Array.isArray(task.files) ? task.files : undefined;
    const files = filesRaw
      ? [
          ...new Set(
            filesRaw.filter(
              (file): file is string =>
                typeof file === "string" && file.trim().length > 0 && file.length <= 300,
            ),
          ),
        ].slice(0, 40)
      : undefined;
    subtasks.push({
      id,
      objective,
      ...(boundedText(task.context, DECOMPOSITION_CAPS.maxTaskContextChars)
        ? { context: boundedText(task.context, DECOMPOSITION_CAPS.maxTaskContextChars) }
        : {}),
      ...(files && files.length > 0 ? { files } : {}),
      acceptanceCriteria:
        criteria.length > 0 ? criteria : [`${id} findings cite exact evidence`],
      dependencies: Array.isArray(task.dependencies)
        ? task.dependencies.filter(
            (dep): dep is string => typeof dep === "string" && dep.length > 0,
          )
        : [],
      requiredReadCapabilities: escalated
        ? rawCapabilities
        : capabilities,
      requiresVision: task.requiresVision === true,
      kind:
        task.kind === "write" &&
        Array.isArray(task.writeCapabilities) &&
        task.writeCapabilities.length > 0
          ? "write"
          : "read",
      writeCapabilities:
        task.kind === "write" && Array.isArray(task.writeCapabilities)
          ? task.writeCapabilities
          : [],
      risk: ["low", "normal", "high"].includes(String(task.risk))
        ? task.risk
        : "low",
      budget: {
        contextTokens: Math.max(
          floor,
          positiveInt(budgetRaw.contextTokens, floor, 200000),
        ),
        toolCalls: Math.max(6, positiveInt(budgetRaw.toolCalls, 8, 100)),
        timeSeconds: Math.max(60, positiveInt(budgetRaw.timeSeconds, 300, 3600)),
        ...(typeof budgetRaw.costUsd === "number" &&
        Number.isFinite(budgetRaw.costUsd) &&
        budgetRaw.costUsd >= 0
          ? { costUsd: Math.min(budgetRaw.costUsd, 1000) }
          : {}),
      },
      status: "pending",
      mode:
        task.kind === "write" &&
        Array.isArray(task.writeCapabilities) &&
        task.writeCapabilities.length > 0
          ? "write"
          : "read-only",
    });
    plainReadSubtasks.push(plainRead);
  }
  const ids = new Set(subtasks.map((task) => task.id as string));
  for (const task of subtasks) {
    task.dependencies = [
      ...new Set(
        (task.dependencies as string[])
          .map((dep) => idMap.get(dep) ?? dep)
          .filter((dep) => ids.has(dep) && dep !== task.id),
      ),
    ].slice(0, DECOMPOSITION_CAPS.maxDependenciesPerTask);
  }
  // Deterministic cycle repair for plain read-only plans only: keep
  // each dependency in planner order unless keeping it would close a
  // cycle through dependencies already kept. Write or escalated plans
  // keep their cycle so validation still rejects them.
  if (subtasks.length >= 2 && plainReadSubtasks.every(Boolean)) {
    const keptDependencies = new Map<string, string[]>();
    const reaches = (from: string, target: string): boolean => {
      const stack = [from];
      const visited = new Set<string>();
      while (stack.length > 0) {
        const current = stack.pop() as string;
        if (current === target) return true;
        if (visited.has(current)) continue;
        visited.add(current);
        stack.push(...(keptDependencies.get(current) ?? []));
      }
      return false;
    };
    for (const task of subtasks) {
      const kept = (task.dependencies as string[]).filter(
        (dep) => !reaches(dep, task.id as string),
      );
      task.dependencies = kept;
      keptDependencies.set(task.id as string, kept);
    }
  }
  const objective =
    boundedText(record.objective, DECOMPOSITION_CAPS.objectiveChars) ??
    boundedText(options.objective, DECOMPOSITION_CAPS.objectiveChars);
  const preferredCapabilities = active.filter((name) =>
    ["ls", "grep_search", "read_file"].includes(name),
  );
  const synthesisCapabilities =
    preferredCapabilities.length > 0 ? preferredCapabilities : [...active];
  const verificationBudget = (source?: Record<string, unknown>) => {
    const sourceBudget =
      source?.budget && typeof source.budget === "object"
        ? (source.budget as Record<string, unknown>)
        : undefined;
    return {
      contextTokens: floor,
      toolCalls: 8,
      timeSeconds: 300,
      ...(typeof sourceBudget?.costUsd === "number"
        ? { costUsd: sourceBudget.costUsd }
        : {}),
    };
  };
  const verificationSubtask = (
    sourceObjective: string,
    source?: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id: slugId("evidence-verification", "evidence-verification", used),
    objective: boundedText(
      `Independently verify with exact read-only evidence: ${sourceObjective}`,
      DECOMPOSITION_CAPS.objectiveChars,
    ) as string,
    ...(typeof source?.context === "string" ? { context: source.context } : {}),
    ...(Array.isArray(source?.files)
      ? { files: [...(source.files as string[])] }
      : {}),
    acceptanceCriteria: Array.isArray(source?.acceptanceCriteria)
      ? [...(source.acceptanceCriteria as string[])]
      : ["Independent findings cite exact evidence and note any disagreement"],
    dependencies: [],
    requiredReadCapabilities: Array.isArray(source?.requiredReadCapabilities)
      ? [...(source.requiredReadCapabilities as string[])]
      : [...synthesisCapabilities],
    requiresVision: source?.requiresVision === true,
    kind: "read",
    writeCapabilities: [],
    risk: typeof source?.risk === "string" ? source.risk : "low",
    budget: verificationBudget(source),
    status: "pending",
    mode: "read-only",
  });
  // A plan with no subtasks but a real objective, or one plain
  // read-only subtask, would fail the at-least-two rule and fall back
  // to a single agent with no workers. Split deterministically into
  // parallel read-only investigation plus independent evidence
  // verification instead. Write, escalated, or capability-free plans
  // are never repaired this way and stay invalid. An explicit resume
  // of one read subtask keeps exactly that subtask.
  if (
    options.allowDeterministicSplit !== false &&
    subtasks.length === 0 &&
    rawSubtasks.length === 0 &&
    (record.subtasks === undefined || Array.isArray(record.subtasks)) &&
    objective &&
    active.length > 0
  ) {
    subtasks.push(
      {
        id: slugId("investigate", "investigate", used),
        objective: boundedText(
          `Investigate with exact read-only evidence: ${objective}`,
          DECOMPOSITION_CAPS.objectiveChars,
        ) as string,
        acceptanceCriteria: ["Findings cite exact evidence for the objective"],
        dependencies: [],
        requiredReadCapabilities: [...synthesisCapabilities],
        requiresVision: false,
        kind: "read",
        writeCapabilities: [],
        risk: "low",
        budget: verificationBudget(),
        status: "pending",
        mode: "read-only",
      },
      verificationSubtask(objective),
    );
  } else if (
    options.allowDeterministicSplit !== false &&
    subtasks.length === 1 &&
    options.allowSingleReadTask !== true &&
    plainReadSubtasks[0] &&
    active.length > 0
  ) {
    const original = subtasks[0];
    subtasks.push(verificationSubtask(original.objective as string, original));
  }
  const overflow = rawSubtasks
    .slice(DECOMPOSITION_CAPS.maxTasks)
    .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === "object")
    .map((t) => boundedText(t.objective, DECOMPOSITION_CAPS.objectiveChars))
    .filter((o): o is string => Boolean(o));
  return {
    ...(overflow.length > 0 ? { continuationObjectives: overflow } : {}),
    schemaVersion: DECOMPOSITION_PLAN_SCHEMA_VERSION,
    objective:
      objective ?? "Investigate the request in independent read-only subtasks",
    subtasks,
  };
}



export interface PreparedDecompositionPlan {
  plans: unknown[];
  rejectedSubtasks: { id: string; reason: string }[];
  repairs: string[];
}

const CAPABILITY_ALIASES: Record<string, ReadCapability> = {
  read: "read_file",
  search: "grep_search",
  grep: "grep_search",
  list: "ls",
  glob: "file_glob_search",
};

export function prepareDecompositionPlan(
  input: unknown,
  options: {
    activeToolNames?: readonly string[];
    minContextTokens?: number;
    objective?: string;
    allowSingleReadTask?: boolean;
    allowDeterministicSplit?: boolean;
    allowWriteTasks?: boolean;
  } = {},
): PreparedDecompositionPlan {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { plans: [input], rejectedSubtasks: [], repairs: [] };
  }
  const record = input as Record<string, unknown>;
  const declaredObjective =
    boundedText(record.objective, DECOMPOSITION_CAPS.objectiveChars) ??
    boundedText(options.objective, DECOMPOSITION_CAPS.objectiveChars);
  const raw = Array.isArray(record.subtasks) ? record.subtasks : [];
  // No objective and no subtasks is not a plan: never invent work.
  if (!declaredObjective && raw.length === 0) {
    return { plans: [input], rejectedSubtasks: [], repairs: [] };
  }
  const objective = declaredObjective ?? "Investigate the request";
  const repairs: string[] = [];
  const normalized: Record<string, unknown>[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const task = { ...(item as Record<string, unknown>) };
    const softObjective =
      boundedText(task.objective, DECOMPOSITION_CAPS.objectiveChars) ??
      boundedText(task.title, DECOMPOSITION_CAPS.objectiveChars) ??
      boundedText(task.prompt, DECOMPOSITION_CAPS.objectiveChars) ??
      boundedText(task.description, DECOMPOSITION_CAPS.objectiveChars) ??
      boundedText(task.name, DECOMPOSITION_CAPS.objectiveChars);
    if (!softObjective) continue;
    if (task.objective === undefined) repairs.push(`subtask ${index + 1}: objective repaired from soft planner fields`);
    task.objective =
      softObjective.length < 32
        ? boundedText(`${softObjective} for: ${objective}. Return exact file evidence.`, DECOMPOSITION_CAPS.objectiveChars)
        : softObjective;
    if (typeof task.id !== "string" || !task.id) {
      task.id = slugId(softObjective, `subtask-${index + 1}`, new Set(normalized.map((t) => String(t.id))));
      repairs.push(`subtask ${index + 1}: id repaired as ${task.id}`);
    }
    if (Array.isArray(task.requiredReadCapabilities)) {
      task.requiredReadCapabilities = task.requiredReadCapabilities.map((name) =>
        typeof name === "string" ? (CAPABILITY_ALIASES[name] ?? name) : name,
      );
    }
    delete task.title;
    delete task.prompt;
    delete task.description;
    delete task.name;
    normalized.push(task);
  }
  const rejected = new Map<string, string>();
  const isWrite = (task: Record<string, unknown>) =>
    task.kind === "write" ||
    task.mode === "write" ||
    (Array.isArray(task.writeCapabilities) && task.writeCapabilities.length > 0);
  const isEscalated = (task: Record<string, unknown>) =>
    Array.isArray(task.requiredReadCapabilities) &&
    task.requiredReadCapabilities.some(
      (name) => typeof name !== "string" || !(READ_CAPABILITIES as readonly string[]).includes(name),
    );
  for (const task of normalized) {
    if (!options.allowWriteTasks && isWrite(task)) {
      rejected.set(String(task.id), "write subtask isolated: explicit write plan approval required, read-only plan continues");
    } else if (isEscalated(task)) {
      rejected.set(String(task.id), "escalated capability isolated: subtask rejected, read-only plan continues");
    }
  }
  const knownIds = new Set(normalized.map((task) => String(task.id)));
  for (const task of normalized) {
    const id = String(task.id);
    if (rejected.has(id)) continue;
    const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
    const invalidDep = deps.find(
      (dep) => typeof dep !== "string" || !dep || dep === id || !knownIds.has(dep),
    );
    if (invalidDep !== undefined) {
      rejected.set(
        id,
        invalidDep === id
          ? `depends on itself: subtask blocked`
          : `depends on missing subtask ${String(invalidDep)}: subtask blocked`,
      );
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of normalized) {
      const id = String(task.id);
      if (rejected.has(id)) continue;
      const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
      const blockedDep = deps.find((dep) => typeof dep === "string" && rejected.has(dep));
      if (blockedDep) {
        rejected.set(id, `depends on rejected subtask ${String(blockedDep)}`);
        changed = true;
      }
    }
  }
  const keptUnordered = normalized.filter((task) => !rejected.has(String(task.id)));
  // Dependencies first, so a dependent never lands in an earlier
  // continuation batch than the subtask it depends on. Unplaced tasks
  // are in or downstream of a cycle: reject them here, because batch
  // slicing would otherwise drop cross-batch cycle edges and let
  // validation pass on the remainder.
  const kept: Record<string, unknown>[] = [];
  const keptById = new Map(keptUnordered.map((t) => [String(t.id), t]));
  const placed = new Set<string>();
  let progressed = true;
  while (kept.length < keptUnordered.length && progressed) {
    progressed = false;
    for (const task of keptUnordered) {
      const id = String(task.id);
      if (placed.has(id)) continue;
      const deps = (Array.isArray(task.dependencies) ? task.dependencies : [])
        .filter((dep): dep is string => typeof dep === "string" && keptById.has(dep));
      if (deps.every((dep) => placed.has(dep))) {
        kept.push(task);
        placed.add(id);
        progressed = true;
      }
    }
  }
  for (const task of keptUnordered) {
    const id = String(task.id);
    if (!placed.has(id)) {
      rejected.set(id, "dependency cycle: subtask rejected, acyclic plan continues");
    }
  }
  if (kept.length === 0) {
    return {
      // All subtasks rejected (write or escalated): no executable plan,
      // and no replacement investigate workers may spawn for them.
      plans:
        rejected.size > 0
          ? []
          : [repairDecompositionPlan({ ...record, objective, subtasks: [] }, options)],
      rejectedSubtasks: [...rejected].map(([id, reason]) => ({ id, reason })),
      repairs,
    };
  }
  const plans: unknown[] = [];
  for (let start = 0; start < kept.length; start += DECOMPOSITION_CAPS.maxTasks) {
    const batch = kept.slice(start, start + DECOMPOSITION_CAPS.maxTasks).map((task) => {
      const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
      const earlier = deps.filter((dep) => kept.slice(0, start).some((t) => t.id === dep));
      return {
        ...task,
        dependencies: deps.filter((dep) => kept.slice(start, start + DECOMPOSITION_CAPS.maxTasks).some((t) => t.id === dep)),
        ...(earlier.length
          ? { context: `${typeof task.context === "string" ? `${task.context}\n` : ""}Continuation batch: use accumulated evidence from earlier subtasks ${earlier.join(", ")}.` }
          : {}),
      };
    });
    plans.push(
      repairDecompositionPlan(
        { schemaVersion: DECOMPOSITION_PLAN_SCHEMA_VERSION, objective, subtasks: batch },
        { ...options, allowDeterministicSplit: batch.length === 1 ? options.allowDeterministicSplit : false },
      ),
    );
  }
  if (plans.length > 1) repairs.push(`queued ${kept.length} subtasks in ${plans.length} continuation batches`);
  return {
    plans,
    rejectedSubtasks: [...rejected].map(([id, reason]) => ({ id, reason })),
    repairs,
  };
}

/** Write capabilities a write subtask may request. Phase B allowlist subset. */
export const WRITE_CAPABILITIES = [
  "write_file",
  "edit_file",
  "delete_file",
] as const;
export type WriteCapability = (typeof WRITE_CAPABILITIES)[number];

const budgetSchema = z
  .object({
    contextTokens: z.number().int().min(0).max(200000),
    toolCalls: z.number().int().min(0).max(100),
    timeSeconds: z.number().int().min(0).max(3600),
    costUsd: z.number().min(0).max(1000).optional(),
  })
  .strict();
export type SubtaskBudget = z.infer<typeof budgetSchema>;

export const decompositionSubtaskSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(DECOMPOSITION_CAPS.idChars)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
    objective: z.string().min(1).max(DECOMPOSITION_CAPS.objectiveChars),
    context: z.string().max(DECOMPOSITION_CAPS.maxTaskContextChars).optional(),
    files: z.array(z.string().min(1).max(300)).max(40).optional(),
    acceptanceCriteria: z
      .array(z.string().min(1).max(DECOMPOSITION_CAPS.acceptanceChars))
      .min(1)
      .max(DECOMPOSITION_CAPS.maxAcceptanceCriteria),
    dependencies: z
      .array(z.string().min(1).max(DECOMPOSITION_CAPS.idChars))
      .max(DECOMPOSITION_CAPS.maxDependenciesPerTask)
      .default([]),
    requiredReadCapabilities: z
      .array(z.enum(READ_CAPABILITIES))
      .max(READ_CAPABILITIES.length),
    requiresVision: z.boolean().default(false),
    // Explicit task kind (issue #25). Default read: a planner that
    // omits kind gets read-only work, never write access.
    kind: z.enum(["read", "write"]).default("read"),
    writeCapabilities: z
      .array(z.enum(WRITE_CAPABILITIES))
      .max(WRITE_CAPABILITIES.length)
      .default([]),
    risk: z.enum(["low", "normal", "high"]),
    budget: budgetSchema,
    // A planner may only propose pending work. Claiming any other
    // status is a validation failure. Mode must agree with kind,
    // checked in validateDecompositionPlan.
    status: z.literal("pending").default("pending"),
    mode: z.enum(["read-only", "write"]).default("read-only"),
    localDelegation: z
      .object({
        kind: z.enum([
          "summarization",
          "formatting",
          "transformation",
          "structured-extraction",
          "lightweight-analysis",
          "classification",
          "code-edit",
          "code-review",
          "testing",
          "verification",
          "workspace",
          "architecture",
          "security",
          "other",
        ]),
        expectedFormat: z.enum(["text", "json"]).optional(),
        requiredJsonKeys: z.array(z.string().min(1).max(80)).max(20).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type DecompositionSubtask = z.infer<typeof decompositionSubtaskSchema>;

export const decompositionPlanSchema = z
  .object({
    schemaVersion: z.literal(DECOMPOSITION_PLAN_SCHEMA_VERSION),
    objective: z.string().min(1).max(DECOMPOSITION_CAPS.objectiveChars),
    subtasks: z
      .array(decompositionSubtaskSchema)
      .min(1)
      .max(DECOMPOSITION_CAPS.maxTasks),
  })
  .strict();
export type DecompositionPlan = z.infer<typeof decompositionPlanSchema>;

export interface DecompositionBudgetLimits {
  maxContextTokens: number;
  maxToolCalls: number;
  maxTimeSeconds: number;
  /** Undefined means no configured cost cap. Unknown cost never bypasses a cap. */
  maxCostUsd?: number;
}

export const DEFAULT_DECOMPOSITION_LIMITS: DecompositionBudgetLimits = {
  maxContextTokens: 200000,
  maxToolCalls: 120,
  maxTimeSeconds: 1800,
};

export type PlanValidationResult =
  | {
      ok: true;
      plan: DecompositionPlan;
      /** Subtask ids in stable sequential execution order. */
      order: string[];
      totals: Required<Omit<SubtaskBudget, "costUsd">> & { costUsd?: number };
      planHash: string;
    }
  | { ok: false; errors: string[] };

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Validate untrusted planner output. Every check runs before any
 * worker could start: schema shape, string and count limits,
 * duplicate ids, unknown or self dependencies, cycles, dependency
 * depth, capability escalation (strict schema plus read-only enum),
 * and aggregate budgets.
 */
export interface DecompositionValidationOptions {
  /**
   * Permit write subtasks in the validated plan. Default false:
   * planner output alone can never grant write permission. Only a
   * caller that presents the complete write plan for explicit
   * human approval before dispatch may pass true (issue #25).
   */
  allowWriteTasks?: boolean;
  allowSingleWriteTask?: boolean;
  allowSingleReadTask?: boolean;
}

export function validateDecompositionPlan(
  input: unknown,
  limits: DecompositionBudgetLimits = DEFAULT_DECOMPOSITION_LIMITS,
  options: DecompositionValidationOptions = {},
): PlanValidationResult {
  const parsed = decompositionPlanSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, 12)
        .map((issue) => `${issue.path.join(".") || "plan"}: ${issue.message}`),
    };
  }
  const plan = parsed.data;
  const errors: string[] = [];
  if (plan.subtasks.length < DECOMPOSITION_CAPS.minTasks) {
    const single = plan.subtasks.length === 1 ? plan.subtasks[0] : undefined;
    const isApprovedSingleWrite =
      options.allowSingleWriteTask === true &&
      single?.kind === "write" &&
      options.allowWriteTasks === true;
    const isResumeSingleRead =
      options.allowSingleReadTask === true &&
      single?.kind === "read" &&
      single.mode === "read-only" &&
      single.writeCapabilities.length === 0;
    if (!isApprovedSingleWrite && !isResumeSingleRead) {
      errors.push(
        `plan needs at least ${DECOMPOSITION_CAPS.minTasks} subtasks; a single task is allowed only for an explicitly approved isolated write dispatch or an explicit resume of one read-only subtask`,
      );
    }
  }
  const ids = new Set<string>();
  for (const task of plan.subtasks) {
    if (ids.has(task.id)) errors.push(`duplicate subtask id: ${task.id}`);
    ids.add(task.id);
    if (!task.localDelegation && task.requiredReadCapabilities.length === 0) {
      errors.push(
        `subtask ${task.id} needs at least one read capability unless it declares localDelegation`,
      );
    }
    if (task.localDelegation) {
      const eligibleKinds = new Set([
        "summarization",
        "formatting",
        "transformation",
        "structured-extraction",
        "lightweight-analysis",
        "classification",
      ]);
      if (
        task.requiredReadCapabilities.length === 0 &&
        (!eligibleKinds.has(task.localDelegation.kind) ||
          task.risk !== "low" ||
          task.kind !== "read" ||
          task.mode !== "read-only" ||
          (task.files?.length ?? 0) > 0 ||
          task.writeCapabilities.length > 0)
      ) {
        errors.push(
          `subtask ${task.id} localDelegation without read capabilities must be explicitly low-risk bounded read-only work`,
        );
      }
      const requiredKeys = task.localDelegation.requiredJsonKeys ?? [];
      if (
        new Set(requiredKeys).size !== requiredKeys.length ||
        (requiredKeys.length > 0 &&
          task.localDelegation.expectedFormat !== "json")
      ) {
        errors.push(
          `subtask ${task.id} localDelegation requiredJsonKeys must be unique JSON keys`,
        );
      }
    }
    const caps = new Set(task.requiredReadCapabilities);
    if (caps.size !== task.requiredReadCapabilities.length) {
      errors.push(`duplicate read capability in subtask ${task.id}`);
    }
    const deps = new Set(task.dependencies);
    if (deps.size !== task.dependencies.length) {
      errors.push(`duplicate dependency in subtask ${task.id}`);
    }
    const writeCaps = new Set(task.writeCapabilities);
    if (writeCaps.size !== task.writeCapabilities.length) {
      errors.push(`duplicate write capability in subtask ${task.id}`);
    }
    if (task.kind === "write") {
      if (task.mode !== "write") {
        errors.push(`write subtask ${task.id} must declare mode write`);
      }
      if (task.writeCapabilities.length === 0) {
        errors.push(`write subtask ${task.id} must declare writeCapabilities`);
      }
      if (!options.allowWriteTasks) {
        errors.push(
          `write subtask ${task.id} is not permitted without explicit write plan approval`,
        );
      }
    } else {
      if (task.mode !== "read-only") {
        errors.push(`read subtask ${task.id} must declare mode read-only`);
      }
      if (task.writeCapabilities.length > 0) {
        errors.push(
          `read subtask ${task.id} cannot request write capabilities`,
        );
      }
    }
  }
  for (const task of plan.subtasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id) {
        errors.push(`subtask ${task.id} depends on itself`);
      } else if (!ids.has(dep)) {
        errors.push(`subtask ${task.id} depends on unknown subtask ${dep}`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // Stable topological order: ready tasks keep planner order.
  const byId = new Map(plan.subtasks.map((task) => [task.id, task]));
  const depth = new Map<string, number>();
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (order.length < plan.subtasks.length && progressed) {
    progressed = false;
    for (const task of plan.subtasks) {
      if (done.has(task.id)) continue;
      if (task.dependencies.every((dep) => done.has(dep))) {
        const taskDepth =
          task.dependencies.length === 0
            ? 1
            : Math.max(...task.dependencies.map((dep) => depth.get(dep) ?? 1)) +
              1;
        depth.set(task.id, taskDepth);
        done.add(task.id);
        order.push(task.id);
        progressed = true;
      }
    }
  }
  if (order.length < plan.subtasks.length) {
    const cyclic = plan.subtasks
      .filter((task) => !done.has(task.id))
      .map((task) => task.id);
    return {
      ok: false,
      errors: [`dependency cycle involving: ${cyclic.join(", ")}`],
    };
  }
  const maxDepth = Math.max(...depth.values());
  if (maxDepth > DECOMPOSITION_CAPS.maxDependencyDepth) {
    errors.push(
      `dependency depth ${maxDepth} exceeds limit ${DECOMPOSITION_CAPS.maxDependencyDepth}`,
    );
  }

  const totals = {
    contextTokens: plan.subtasks.reduce(
      (sum, t) => sum + t.budget.contextTokens,
      0,
    ),
    toolCalls: plan.subtasks.reduce((sum, t) => sum + t.budget.toolCalls, 0),
    timeSeconds: plan.subtasks.reduce(
      (sum, t) => sum + t.budget.timeSeconds,
      0,
    ),
    costUsd: plan.subtasks.every((t) => t.budget.costUsd !== undefined)
      ? plan.subtasks.reduce((sum, t) => sum + (t.budget.costUsd ?? 0), 0)
      : undefined,
  };
  if (totals.contextTokens > limits.maxContextTokens) {
    errors.push(
      `aggregate context budget ${totals.contextTokens} exceeds limit ${limits.maxContextTokens}`,
    );
  }
  if (totals.toolCalls > limits.maxToolCalls) {
    errors.push(
      `aggregate tool budget ${totals.toolCalls} exceeds limit ${limits.maxToolCalls}`,
    );
  }
  if (totals.timeSeconds > limits.maxTimeSeconds) {
    errors.push(
      `aggregate time budget ${totals.timeSeconds} exceeds limit ${limits.maxTimeSeconds}`,
    );
  }
  if (limits.maxCostUsd !== undefined) {
    if (totals.costUsd === undefined) {
      errors.push("aggregate cost is unknown and cannot bypass the cost cap");
    } else if (totals.costUsd > limits.maxCostUsd) {
      errors.push(
        `aggregate cost budget ${totals.costUsd} exceeds limit ${limits.maxCostUsd}`,
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const orderedPlan: DecompositionPlan = {
    ...plan,
    subtasks: order.map((id) => byId.get(id) as DecompositionSubtask),
  };
  return {
    ok: true,
    plan: orderedPlan,
    order,
    totals,
    planHash: stableHash(JSON.stringify(orderedPlan)),
  };
}

export interface ComplexitySignals {
  taskType: "simple" | "standard" | "complex";
  /** Files in scope. Alone this never triggers decomposition. */
  scopeFiles: number;
  /** Estimated context tokens for the request, when known. */
  contextTokens?: number;
  /** Usable context limit, when known. */
  contextLimit?: number;
  /** Independent areas that can be investigated separately. */
  independentAreas: number;
  /** Distinct acceptance criteria in the request. */
  acceptanceCriteria: number;
  risk: "low" | "normal" | "high";
}

export interface ComplexityAssessment {
  decompose: boolean;
  score: number;
  reasons: string[];
}

/**
 * Deterministic threshold. Decomposition needs independent areas and
 * distinct acceptance criteria plus a score from task type, context
 * pressure, areas and criteria. Multi-file scope alone scores zero.
 */
export function assessDecomposition(
  signals: ComplexitySignals,
): ComplexityAssessment {
  const reasons: string[] = [];
  let score = 0;
  if (signals.taskType === "complex") {
    score += 2;
    reasons.push("complex task type");
  } else if (signals.taskType === "standard") {
    score += 1;
    reasons.push("standard task type");
  }
  const pressure =
    signals.contextTokens !== undefined &&
    signals.contextLimit !== undefined &&
    signals.contextLimit > 0 &&
    Number.isFinite(signals.contextTokens) &&
    Number.isFinite(signals.contextLimit)
      ? signals.contextTokens / signals.contextLimit
      : undefined;
  if (pressure !== undefined && pressure >= 0.7) {
    score += 2;
    reasons.push("high context pressure");
  } else if (pressure !== undefined && pressure >= 0.5) {
    score += 1;
    reasons.push("moderate context pressure");
  }
  if (signals.independentAreas >= 3) {
    score += 2;
    reasons.push("three or more independent areas");
  } else if (signals.independentAreas === 2) {
    score += 1;
    reasons.push("two independent areas");
  }
  if (signals.acceptanceCriteria >= 4) {
    score += 2;
    reasons.push("four or more acceptance criteria");
  } else if (signals.acceptanceCriteria >= 2) {
    score += 1;
    reasons.push("multiple acceptance criteria");
  }
  if (signals.scopeFiles >= 10 && signals.independentAreas >= 2) {
    score += 1;
    reasons.push("wide scope across independent areas");
  }
  const decompose =
    score >= 4 &&
    signals.independentAreas >= 2 &&
    signals.acceptanceCriteria >= 2;
  if (!decompose) {
    reasons.push("below decomposition threshold, single-agent path");
  }
  return { decompose, score, reasons };
}

/** Map a validated plan onto the existing PLAN.md task contract. */
export function decompositionToPlanDocument(
  plan: DecompositionPlan,
  meta: { id: string; title: string; now: number },
): PlanDocument {
  return {
    id: meta.id,
    title: meta.title,
    objective: plan.objective,
    summary: `Sequential decomposition, schema v${plan.schemaVersion}, ${plan.subtasks.length} subtasks, ${plan.subtasks.filter((task) => task.kind === "write").length} write.`,
    tasks: plan.subtasks.map((task) => ({
      id: task.id,
      title: task.objective.slice(0, 120),
      description: task.objective,
      context: task.context,
      files: [...(task.files ?? [])],
      status: "pending" as const,
      execution: task.kind === "read" ? "research" : "agent",
      dependencies: task.dependencies,
      acceptanceCriteria: task.acceptanceCriteria,
    })),
    risks: plan.subtasks
      .filter((task) => task.risk === "high")
      .map((task) => `High risk subtask ${task.id}: ${task.objective}`),
    testStrategy: [],
    status: "draft",
    createdAt: meta.now,
    updatedAt: meta.now,
  };
}
