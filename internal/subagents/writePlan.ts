import type { DecompositionPlan, SubtaskBudget } from "./decompositionPlan";

/**
 * Approved sequential write-task planning (issue #25, M5.S2).
 *
 * Pure module: builds the complete approval presentation for a
 * validated plan that contains write subtasks, and checks that
 * every required approval was granted for the exact plan hash.
 * Approvals are separate by kind. Approval to execute a write plan
 * never implies Apply approval: Apply stays a separate human action
 * on each pending diff, and this module cannot grant it.
 */

export const WRITE_PLAN_SCHEMA_VERSION = 1;

export type WritePlanApprovalKind =
  "write-plan" | "paid-cloud" | "test-execution";

export interface WritePlanSequenceEntry {
  id: string;
  kind: "read" | "write";
  objective: string;
  dependencies: string[];
  writeCapabilities: string[];
  budget: SubtaskBudget;
}

export interface WritePlanApprovalRequest {
  schemaVersion: typeof WRITE_PLAN_SCHEMA_VERSION;
  planHash: string;
  objective: string;
  modelTitle: string;
  /** local, ssh, cloud, or unknown. Unknown is treated as paid. */
  origin: string;
  sequence: WritePlanSequenceEntry[];
  totals: {
    contextTokens: number;
    toolCalls: number;
    timeSeconds: number;
    /** Undefined means unknown cost, never zero. */
    costUsd?: number;
  };
  requiredApprovals: WritePlanApprovalKind[];
  /** Test execution runs repository code with host permissions. */
  testExecution: "blocked" | "host-approval-required";
  /** Apply is never granted by plan approval. */
  applyApproval: "separate-human-action";
}

export interface WritePlanApprovalDecision {
  kind: WritePlanApprovalKind;
  planHash: string;
  approved: boolean;
}

export function buildWritePlanApprovalRequest(args: {
  plan: DecompositionPlan;
  order: string[];
  planHash: string;
  totals: WritePlanApprovalRequest["totals"];
  modelTitle: string;
  origin: string;
  /** True only when the user enabled host test execution in settings. */
  testExecutionEnabled: boolean;
}): WritePlanApprovalRequest {
  const byId = new Map(args.plan.subtasks.map((task) => [task.id, task]));
  const sequence = args.order.map((id) => {
    const task = byId.get(id) as DecompositionPlan["subtasks"][number];
    return {
      id: task.id,
      kind: task.kind,
      objective: task.objective.slice(0, 300),
      dependencies: [...task.dependencies],
      writeCapabilities: [...task.writeCapabilities],
      budget: { ...task.budget },
    };
  });
  const requiredApprovals: WritePlanApprovalKind[] = ["write-plan"];
  // Paid or unknown origin needs its own approval, separate from
  // approving the plan itself (issue #13 rule: unknown cannot
  // bypass cost approval).
  if (
    args.origin === "cloud" ||
    args.origin === "unknown" ||
    args.totals.costUsd === undefined
  ) {
    requiredApprovals.push("paid-cloud");
  }
  if (args.testExecutionEnabled) {
    requiredApprovals.push("test-execution");
  }
  return {
    schemaVersion: WRITE_PLAN_SCHEMA_VERSION,
    planHash: args.planHash,
    objective: args.plan.objective.slice(0, 300),
    modelTitle: args.modelTitle.slice(0, 120),
    origin: args.origin,
    sequence,
    totals: { ...args.totals },
    requiredApprovals,
    testExecution: args.testExecutionEnabled
      ? "host-approval-required"
      : "blocked",
    applyApproval: "separate-human-action",
  };
}

function costText(request: WritePlanApprovalRequest): string {
  return request.totals.costUsd === undefined
    ? "cost unknown"
    : `estimated cost $${request.totals.costUsd.toFixed(4)}`;
}

/** Complete plan presentation shown before any approval prompt. */
export function writePlanPresentation(
  request: WritePlanApprovalRequest,
): string {
  const lines = [
    `Write plan approval requested. Objective: ${request.objective}`,
    `Model: ${request.modelTitle}, origin: ${request.origin}, ${costText(request)}.`,
    `Budgets total: context ${request.totals.contextTokens} tokens, tools ${request.totals.toolCalls}, time ${request.totals.timeSeconds}s.`,
    "Sequence, one worker at a time:",
    ...request.sequence.map(
      (entry, index) =>
        `${index + 1}. [${entry.kind}] ${entry.id}: ${entry.objective} (depends on: ${entry.dependencies.join(", ") || "none"}; write tools: ${entry.writeCapabilities.join(", ") || "none"}; budget context ${entry.budget.contextTokens}, tools ${entry.budget.toolCalls}, time ${entry.budget.timeSeconds}s${entry.budget.costUsd === undefined ? ", cost unknown" : `, cost $${entry.budget.costUsd.toFixed(4)}`})`,
    ),
    "Each write worker runs in its own isolated git worktree. The main tree stays unchanged.",
    "Approving execution does not approve Apply. Each pending diff needs a separate human Apply or Reject, and the sequence stops while a diff is pending.",
    request.testExecution === "blocked"
      ? "Repository test execution is blocked: it runs repository code with host permissions and is not sandboxed."
      : "Repository test execution needs separate approval: it runs repository code with host permissions and is not sandboxed.",
  ];
  return lines.join("\n").slice(0, 6000);
}

/** Prompt for one approval kind. Each kind is decided separately. */
export function writePlanApprovalPrompt(
  request: WritePlanApprovalRequest,
  kind: WritePlanApprovalKind,
): string {
  const presentation = writePlanPresentation(request);
  if (kind === "paid-cloud") {
    return `${presentation}\n\nSeparate approval: allow paid or unknown-origin model use (${request.origin}, ${costText(request)}) for this write plan? Denial starts no workers.`;
  }
  if (kind === "test-execution") {
    return `${presentation}\n\nSeparate approval: allow write workers to run repository tests with host permissions, not sandboxed, for this write plan? Denial keeps test execution blocked and starts no workers.`;
  }
  return `${presentation}\n\nAllow this write plan to execute sequentially? Denial starts no workers. This does not approve Apply.`;
}

/**
 * Every required approval must be granted for the exact plan hash.
 * A decision for another plan, a missing kind, or a denial fails.
 */
export function writePlanApprovalsSatisfied(
  request: WritePlanApprovalRequest,
  decisions: WritePlanApprovalDecision[],
): boolean {
  return request.requiredApprovals.every(
    (kind) =>
      decisions.some(
        (decision) =>
          decision.kind === kind &&
          decision.planHash === request.planHash &&
          decision.approved,
      ) &&
      // A denial for the exact plan and kind wins over any
      // approval: contradictory decisions fail closed (issue #11).
      !decisions.some(
        (decision) =>
          decision.kind === kind &&
          decision.planHash === request.planHash &&
          !decision.approved,
      ),
  );
}

/** Normalize a claimed path, or undefined when not workspace-relative. */
export function normalizeClaimedPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    normalized.startsWith("~") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").includes("..") ||
    normalized === ".continue" ||
    normalized === ".continue/plans" ||
    normalized.startsWith(".continue/plans/")
  ) {
    return undefined;
  }
  return normalized;
}

export function isPathWithinClaimedScope(
  filepath: string,
  claimedPaths: string[],
): boolean {
  const target = normalizeClaimedPath(filepath);
  if (!target) return false;
  return claimedPaths.some((claimed) => {
    const scope = normalizeClaimedPath(claimed);
    return (
      scope !== undefined &&
      (target === scope || target.startsWith(`${scope}/`))
    );
  });
}

/**
 * Exclusive scope claim for fleet writers. A single writer may omit
 * paths (legacy Phase B), but parallel writers must each declare
 * workspace-relative claimed paths and claims must not overlap,
 * including a directory claim covering another writer file. Checked
 * before any worker starts, and enforced again in the write tool
 * executor so a worker cannot edit outside its claim.
 */
export function validateExclusiveWriteScopes(
  tasks: { title: string; paths?: string[] }[],
): string | undefined {
  const claims: { title: string; paths: string[] }[] = [];
  for (const task of tasks) {
    const raw = task.paths ?? [];
    if (tasks.length > 1 && raw.length === 0) {
      return `Parallel write task "${task.title}" must declare exclusive paths. No worker started. Give each parallel writer disjoint workspace-relative paths.`;
    }
    if (raw.length > 40) {
      return `Write task "${task.title}" claims more than 40 paths. No worker started. Narrow its exclusive scope.`;
    }
    const paths: string[] = [];
    for (const value of raw) {
      const normalized = normalizeClaimedPath(value);
      if (!normalized) {
        return `Write task "${task.title}" claimed path "${String(value)}" is not workspace-relative. No worker started.`;
      }
      paths.push(normalized);
    }
    claims.push({ title: task.title, paths });
  }
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      for (const a of claims[i].paths) {
        for (const b of claims[j].paths) {
          if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
            return `Exclusive scope overlap: "${claims[i].title}" claims "${a}" and "${claims[j].title}" claims "${b}". No worker started. Split the work into disjoint claimed paths.`;
          }
        }
      }
    }
  }
  return undefined;
}
