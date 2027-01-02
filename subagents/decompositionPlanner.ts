import {
  ComplexityAssessment,
  DECOMPOSITION_CAPS,
  DecompositionBudgetLimits,
  DecompositionPlan,
  prepareDecompositionPlan,
  validateDecompositionPlan,
} from "../internal/subagents/decompositionPlan";

export type PlannerFn = (repair?: {
  errors: string[];
  previousOutput: string;
}) => Promise<unknown>;

export interface DecompositionDecision {
  mode: "single-agent" | "decomposed";
  decision: "single" | "decomposed" | "fallback";
  assessment: ComplexityAssessment;
  plan?: DecompositionPlan;
  continuationPlans?: unknown[];
  rejectedSubtasks?: { id: string; reason: string }[];
  order?: string[];
  planHash?: string;
  notice: string;
  workersStarted: 0;
  repairAttempted: boolean;
}

function parsePlannerOutput(raw: unknown): { value?: unknown; error?: string } {
  if (typeof raw !== "string") return { value: raw };
  if (raw.length > DECOMPOSITION_CAPS.maxPlannerOutputChars) {
    return { error: "planner output exceeds size limit" };
  }
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { error: "planner output is not valid JSON" };
  }
}

function boundedReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const reason = value.replace(/\s+/g, " ").trim().slice(0, 300);
  return reason || undefined;
}

type PlannerVerdict =
  | { kind: "single"; reason: string }
  | { kind: "plan"; plan: unknown }
  | { kind: "invalid"; errors: string[] };

function plannerVerdict(value: unknown): PlannerVerdict {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "invalid", errors: ["planner output is not an object"] };
  }
  const record = value as Record<string, unknown>;
  if (record.mode === "single") {
    const extra = Object.keys(record).filter(
      (key) => key !== "mode" && key !== "reason",
    );
    const reason = boundedReason(record.reason);
    if (extra.length > 0) {
      return {
        kind: "invalid",
        errors: [`single decision has unexpected fields: ${extra.join(", ")}`],
      };
    }
    if (!reason) {
      return { kind: "invalid", errors: ["single decision needs a reason"] };
    }
    return { kind: "single", reason };
  }
  if (record.mode !== undefined && record.mode !== "decomposed") {
    return { kind: "invalid", errors: ["planner mode must be single or decomposed"] };
  }
  const { mode: _mode, reason: _reason, ...plan } = record;
  return { kind: "plan", plan };
}

export async function planDecomposition(args: {
  enabled: boolean;
  planner: PlannerFn;
  limits?: DecompositionBudgetLimits;
  activeToolNames?: readonly string[];
  minContextTokens?: number;
  objective?: string;
  onNotice?: (notice: string) => void;
  onEvent?: (event: string, detail: Record<string, unknown>) => void;
}): Promise<DecompositionDecision> {
  const fallback = (
    notice: string,
    repairAttempted: boolean,
  ): DecompositionDecision => {
    args.onNotice?.(notice);
    return {
      mode: "single-agent",
      decision: "fallback",
      assessment: { decompose: false, score: 0, reasons: [notice] },
      notice,
      workersStarted: 0,
      repairAttempted,
    };
  };

  if (!args.enabled) {
    return fallback(
      "Decomposition planning is disabled, using the single-agent path.",
      false,
    );
  }

  let repairAttempted = false;
  let lastErrors: string[] = [];
  let previousOutput = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: unknown;
    try {
      raw = await args.planner(
        attempt === 0 ? undefined : { errors: lastErrors, previousOutput },
      );
    } catch {
      return fallback(
        "Decomposition planner unavailable, falling back to the single-agent path.",
        repairAttempted,
      );
    }
    if (raw === undefined || raw === null) {
      return fallback(
        "Decomposition planner returned no decision, falling back to the single-agent path.",
        repairAttempted,
      );
    }
    const rawText = (
      typeof raw === "string" ? raw : JSON.stringify(raw) ?? ""
    ).slice(0, DECOMPOSITION_CAPS.maxPlannerOutputChars);
    if (attempt > 0 && rawText === previousOutput) {
      args.onEvent?.("decomposition.planner.identical-retry-blocked", {
        attempt: attempt + 1,
        errors: lastErrors,
      });
      return fallback(
        `Decomposition planner repeated the identical invalid decision (${lastErrors.join("; ")}), so it was not retried again. Deterministic fallback applies, falling back to the single-agent path if no fallback plan applies. No workers started by the planner.`,
        repairAttempted,
      );
    }
    previousOutput = rawText;
    const parsed = parsePlannerOutput(raw);
    const verdict = parsed.error
      ? ({ kind: "invalid", errors: [parsed.error] } as PlannerVerdict)
      : plannerVerdict(parsed.value);
    if (verdict.kind === "single") {
      const notice = `Task stays single-agent: ${verdict.reason}`;
      return {
        mode: "single-agent",
        decision: "single",
        assessment: { decompose: false, score: 0, reasons: [verdict.reason] },
        notice,
        workersStarted: 0,
        repairAttempted,
      };
    }
    const prepared =
      verdict.kind === "plan"
        ? prepareDecompositionPlan(verdict.plan, {
            activeToolNames: args.activeToolNames,
            minContextTokens: args.minContextTokens,
            objective: args.objective,
            allowDeterministicSplit: false,
          })
        : undefined;
    const repaired = prepared?.plans[0];
    const repairedCount =
      repaired &&
      typeof repaired === "object" &&
      Array.isArray((repaired as { subtasks?: unknown }).subtasks)
        ? ((repaired as { subtasks: unknown[] }).subtasks.length)
        : 0;
    const floor =
      args.minContextTokens !== undefined &&
      Number.isSafeInteger(args.minContextTokens) &&
      args.minContextTokens > 0
        ? args.minContextTokens
        : 32768;
    const limits: DecompositionBudgetLimits = {
      maxContextTokens: Math.max(
        args.limits?.maxContextTokens ?? 200000,
        repairedCount * floor,
      ),
      maxToolCalls: Math.max(args.limits?.maxToolCalls ?? 120, repairedCount * 10),
      maxTimeSeconds: Math.max(
        args.limits?.maxTimeSeconds ?? 1800,
        repairedCount * 300,
      ),
      ...(args.limits?.maxCostUsd === undefined
        ? {}
        : { maxCostUsd: args.limits.maxCostUsd }),
    };
    const result =
      verdict.kind === "invalid"
        ? { ok: false as const, errors: verdict.errors }
        : validateDecompositionPlan(repaired, limits);
    args.onEvent?.(
      result.ok
        ? "decomposition.planner.valid"
        : "decomposition.planner.invalid",
      {
        attempt: attempt + 1,
        subtasks: repairedCount,
        budgets:
          repaired &&
          typeof repaired === "object" &&
          Array.isArray((repaired as { subtasks?: unknown }).subtasks)
            ? (repaired as { subtasks: { budget?: { contextTokens?: number } }[] }).subtasks.map(
                (task) => task.budget?.contextTokens,
              )
            : [],
        capabilities:
          repaired &&
          typeof repaired === "object" &&
          Array.isArray((repaired as { subtasks?: unknown }).subtasks)
            ? [
                ...new Set(
                  (repaired as { subtasks: { requiredReadCapabilities?: string[] }[] }).subtasks.flatMap(
                    (task) => task.requiredReadCapabilities ?? [],
                  ),
                ),
              ]
            : [],
        ...(result.ok ? {} : { errors: result.errors }),
      },
    );
    if (result.ok) {
      const queued = prepared && prepared.plans.length > 1 ? ` ${prepared.plans.length - 1} continuation batch(es) queued.` : "";
      const rejected = prepared?.rejectedSubtasks.length ? ` Rejected isolated subtasks: ${prepared.rejectedSubtasks.map((t) => t.id).join(", ")}.` : "";
      const notice = `Decomposed into ${result.plan.subtasks.length} read-only subtasks: ${result.order.join(", ")}.${queued}${rejected}`;
      args.onNotice?.(notice);
      return {
        mode: "decomposed",
        decision: "decomposed",
        assessment: {
          decompose: true,
          score: result.plan.subtasks.length,
          reasons: ["selected model chose decomposition"],
        },
        plan: result.plan,
        continuationPlans: prepared?.plans.slice(1),
        rejectedSubtasks: prepared?.rejectedSubtasks,
        order: result.order,
        planHash: result.planHash,
        notice,
        workersStarted: 0,
        repairAttempted,
      };
    }
    lastErrors = result.errors;
    if (attempt === 0) repairAttempted = true;
  }
  return fallback(
    `Decomposition decision invalid after one repair (${lastErrors.join("; ")}), falling back to the single-agent path. No workers started.`,
    repairAttempted,
  );
}
