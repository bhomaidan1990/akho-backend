import type { ComplexitySignals } from "../internal/subagents/decompositionPlan";
import {
  deriveOrchestrationAvailability,
  OrchestrationFeatureFlags,
} from "../internal/subagents/orchestrationAvailability";
import { planDecomposition, PlannerFn } from "./decompositionPlanner";

export interface AutoDelegationResult {
  mode: "single-agent" | "decomposed";
  notice: string;
  workersStarted: number;
  failures: string[];
  contextText?: string;
}

const MAX_CONTEXT_CHARS = 24000;

export function deriveComplexitySignals(
  requestText: string,
  context?: { contextTokens?: number; contextLimit?: number },
): ComplexitySignals {
  const text = requestText.trim();
  const paths = new Set(
    text.match(/[\w.-]+\/[\w./-]+/g)?.map((p) => p.replace(/[.,;:)]+$/, "")) ??
      [],
  );
  const dirs = new Set([...paths].map((p) => p.split("/")[0]));
  const listItems = text
    .split("\n")
    .filter((line) => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(line)).length;
  const separators =
    text.match(/\b(?:and also|additionally|separately|as well as)\b/gi)
      ?.length ?? 0;
  const semicolons = text.split(";").length - 1;
  const independentAreas = Math.min(
    4,
    Math.max(
      dirs.size,
      listItems,
      separators > 0 ? separators + 1 : 0,
      semicolons >= 2 ? semicolons + 1 : 0,
      paths.size >= 3 ? 2 : 0,
      1,
    ),
  );
  const sentences = text.split(/[.!?\n]+/).filter((s) => s.trim().length > 0);
  const acceptanceCriteria = Math.min(
    6,
    sentences.filter((s) =>
      /\b(must|should|ensure|verify|preserve|never|always|without|pass|support|handle|confirm|correct)\b/i.test(
        s,
      ),
    ).length,
  );
  const taskType =
    text.length >= 800 ||
    independentAreas >= 3 ||
    (independentAreas >= 2 && acceptanceCriteria >= 2 && text.length >= 300)
      ? "complex"
      : text.length >= 300 || independentAreas >= 2
        ? "standard"
        : "simple";
  const risk =
    /\b(delete|migration|security|payment|production|credential)\b/i.test(text)
      ? "high"
      : taskType === "simple"
        ? "low"
        : "normal";
  return {
    taskType,
    scopeFiles: paths.size,
    contextTokens: context?.contextTokens,
    contextLimit: context?.contextLimit,
    independentAreas,
    acceptanceCriteria,
    risk,
  };
}

export function buildPlannerPrompt(
  requestText: string,
  repair?: { errors: string[]; previousOutput: string },
): string {
  const lines = [
    "Decompose the user request below into 2 to 4 independent read-only research subtasks that can be investigated separately before the main agent acts.",
    "Reply with only a JSON object, no prose, matching exactly:",
    '{"schemaVersion":1,"objective":"<max 600 chars>","subtasks":[{"id":"<slug>","objective":"<max 600 chars>","acceptanceCriteria":["<evidence expected>"],"dependencies":[],"requiredReadCapabilities":["read_file","grep_search"],"risk":"low","budget":{"contextTokens":8000,"toolCalls":8,"timeSeconds":300}}]}',
    "Rules: read-only investigation only, no write subtasks, no dependencies unless truly required, each subtask names the files or area to inspect and the evidence to return.",
  ];
  if (repair) {
    lines.push(
      `Your previous plan was invalid: ${repair.errors.join("; ")}. Return a corrected JSON object only.`,
    );
  }
  lines.push(`User request:\n${requestText.slice(0, 6000)}`);
  return lines.join("\n");
}

function parseDispatch(content: string): {
  workersStarted: number;
  failures: string[];
} {
  try {
    const parsed = JSON.parse(content) as {
      workers?: { workerId?: string; status?: string }[];
      workersStarted?: number;
    };
    const workers = Array.isArray(parsed.workers) ? parsed.workers : [];
    return {
      workersStarted:
        typeof parsed.workersStarted === "number"
          ? parsed.workersStarted
          : workers.length,
      failures: workers
        .filter((w) => w.status !== "completed")
        .map((w) => `${w.workerId ?? "worker"}: ${w.status ?? "unknown"}`),
    };
  } catch {
    return { workersStarted: 0, failures: ["dispatch: unparseable result"] };
  }
}

export async function maybeAutoDelegate(args: {
  flags: OrchestrationFeatureFlags;
  requestText: string;
  contextTokens?: number;
  contextLimit?: number;
  planner: PlannerFn;
  dispatch: (plan: unknown) => Promise<{ content: string }[]>;
  onNotice?: (notice: string) => void;
}): Promise<AutoDelegationResult> {
  const availability = deriveOrchestrationAvailability(args.flags);
  if (!availability.researchPlanDecomposition.active) {
    return {
      mode: "single-agent",
      notice: availability.researchPlanDecomposition.explanation,
      workersStarted: 0,
      failures: [],
    };
  }
  const signals = deriveComplexitySignals(args.requestText, {
    contextTokens: args.contextTokens,
    contextLimit: args.contextLimit,
  });
  const decision = await planDecomposition({
    enabled: true,
    signals,
    planner: async (repair) => {
      const raw = await args.planner(repair);
      if (typeof raw !== "string") return raw;
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      return start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
    },
  });
  if (decision.mode !== "decomposed" || !decision.plan) {
    const complex = decision.assessment.decompose;
    if (complex) args.onNotice?.(decision.notice);
    return {
      mode: "single-agent",
      notice: decision.notice,
      workersStarted: 0,
      failures: [],
      contextText: complex
        ? `Automatic delegation was attempted but did not start workers: ${decision.notice} Continue as a single agent and tell the user delegation did not run.`
        : undefined,
    };
  }
  args.onNotice?.(
    `Automatic delegation: dispatching ${decision.plan.subtasks.length} read-only research workers (${decision.order?.join(", ")}).`,
  );
  let items: { content: string }[];
  try {
    items = await args.dispatch(decision.plan);
  } catch (error) {
    const notice = `Automatic delegation failed (${error instanceof Error ? error.message : String(error)}), falling back to the single-agent path.`;
    args.onNotice?.(notice);
    return {
      mode: "single-agent",
      notice,
      workersStarted: 0,
      failures: [notice],
      contextText: `${notice} Continue as a single agent and tell the user the delegated research failed.`,
    };
  }
  const content = items.map((item) => item.content).join("\n");
  const { workersStarted, failures } = parseDispatch(content);
  const notice =
    failures.length > 0
      ? `Automatic delegation finished with failed or blocked workers: ${failures.join(", ")}.`
      : `Automatic delegation completed: ${workersStarted} research workers finished.`;
  args.onNotice?.(notice);
  const truncated =
    content.length > MAX_CONTEXT_CHARS
      ? `${content.slice(0, MAX_CONTEXT_CHARS)}\n[delegated findings truncated]`
      : content;
  return {
    mode: "decomposed",
    notice,
    workersStarted,
    failures,
    contextText: [
      "Automatic delegation ran read-only research workers before this turn. Validated worker snapshot and synthesis:",
      truncated,
      failures.length > 0
        ? `Failed or blocked workers: ${failures.join(", ")}. Report these as partial or failed, never present failed or blocked work as completed, and investigate the gaps yourself.`
        : "Use these findings as evidence, cite file and line evidence, and verify anything marked unverified before relying on it.",
      "Writes were not delegated. Any file change still goes through the normal approval and Apply/Reject flow.",
    ].join("\n"),
  };
}
