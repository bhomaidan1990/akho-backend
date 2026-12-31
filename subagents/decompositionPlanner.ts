import {
  ComplexityAssessment,
  DECOMPOSITION_CAPS,
  DecompositionBudgetLimits,
  DecompositionPlan,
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
  onNotice?: (notice: string) => void;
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
    previousOutput = (
      typeof raw === "string" ? raw : JSON.stringify(raw) ?? ""
    ).slice(0, DECOMPOSITION_CAPS.maxPlannerOutputChars);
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
    const result =
      verdict.kind === "invalid"
        ? { ok: false as const, errors: verdict.errors }
        : validateDecompositionPlan(verdict.plan, args.limits);
    if (result.ok) {
      const notice = `Decomposed into ${result.plan.subtasks.length} read-only subtasks: ${result.order.join(", ")}.`;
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
