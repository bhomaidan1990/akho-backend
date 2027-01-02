import {
  Annotation,
  Command,
  END,
  interrupt,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

import {
  executePlanPhase,
  fencedPhase,
  phaseContext,
  recordApproval,
  validatePhaseGraph,
  type ApprovalDecision,
  type PhaseName,
  type PhaseWorkflowDeps,
  type PhaseWorkflowInput,
  type PhaseWorkflowResult,
  type PhaseWorkflowStatus,
} from "./phaseWorkflow";

export const LANGGRAPH_SPIKE_VERDICT = "DROP" as const;
export const LANGGRAPH_SPIKE_PINS = {
  langgraph: "1.8.2",
  checkpointSqlite: "1.1.1",
  core: "1.5.7",
  upstreamCommit: "bb9e12c706d215198d4d77c400da400bc737f8e7",
  checkpointSqliteCommit: "e58f0c6d21882af337bf4b7a652208e5c619b705",
  license: "MIT",
} as const;

const last = <T>(fallback: T) =>
  Annotation<T>({ reducer: (_prev, next) => next, default: () => fallback });

const PhaseState = Annotation.Root({
  runId: last(""),
  planVersion: last(1),
  attempt: last(1),
  maxReplans: last(1),
  requireApproval: last(false),
  status: last<PhaseWorkflowStatus>("replan-exhausted"),
  phases: Annotation<PhaseName[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  inventoryRef: last<string | undefined>(undefined),
  planRef: last<string | undefined>(undefined),
  graphValid: last(false),
  errors: last<string[]>([]),
  approved: last<boolean | undefined>(undefined),
  executionRef: last<string | undefined>(undefined),
  reviewRef: last<string | undefined>(undefined),
  reviewPass: last<boolean | undefined>(undefined),
});

type State = typeof PhaseState.State;

function ctxOf(state: State) {
  return phaseContext(state.runId, state.planVersion, state.attempt);
}

function buildGraph(deps: PhaseWorkflowDeps, checkpointPath: string) {
  const executions = new Map<
    string,
    Awaited<ReturnType<typeof executePlanPhase>>
  >();
  const graph = new StateGraph(PhaseState)
    .addNode("inventory", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("inventory", ctx);
      if (state.inventoryRef) return { phases: ["inventory" as const] };
      const inventoryRef = await fencedPhase(deps, ctx, "inventory", () =>
        deps.inventory(ctx),
      );
      return { inventoryRef, phases: ["inventory" as const] };
    })
    .addNode("synthesizePlan", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("synthesizePlan", ctx);
      const planRef = await fencedPhase(deps, ctx, "synthesizePlan", () =>
        deps.synthesizePlan(ctx),
      );
      return {
        planRef,
        approved: undefined,
        executionRef: undefined,
        reviewRef: undefined,
        reviewPass: undefined,
        phases: ["synthesizePlan" as const],
      };
    })
    .addNode("validateGraph", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("validateGraph", ctx);
      const validation = await validatePhaseGraph(deps, ctx, state.planRef!);
      return {
        graphValid: validation.valid,
        errors: validation.errors,
        phases: ["validateGraph" as const],
      };
    })
    .addNode("humanApproval", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("humanApproval", ctx);
      if (!state.requireApproval)
        return { approved: true, phases: ["humanApproval" as const] };
      const decision = interrupt<
        { kind: string; attemptId: string },
        ApprovalDecision
      >({ kind: "human-approval", attemptId: ctx.attemptId });
      const recorded = recordApproval(deps, ctx, decision);
      return {
        approved: recorded.approved,
        phases: ["humanApproval" as const],
      };
    })
    .addNode("executePlan", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("executePlan", ctx);
      const execution = await executePlanPhase(deps, ctx, state.planRef!);
      executions.set(ctx.attemptId, execution);
      return {
        executionRef: execution.executionRef,
        phases: ["executePlan" as const],
      };
    })
    .addNode("finalReview", async (state) => {
      const ctx = ctxOf(state);
      deps.onPhase?.("finalReview", ctx);
      const review = await fencedPhase(deps, ctx, "finalReview", async () => {
        const cached = executions.get(ctx.attemptId);
        const { result } =
          cached ?? (await executePlanPhase(deps, ctx, state.planRef!));
        const verdict = await deps.finalReview(
          ctx,
          state.executionRef!,
          result,
        );
        return `${verdict.pass}:${verdict.ref}`;
      });
      return {
        reviewPass: review.startsWith("true:"),
        reviewRef: review.slice(review.indexOf(":") + 1),
        phases: ["finalReview" as const],
      };
    })
    .addNode("replan", async (state) => ({
      planVersion: state.planVersion + 1,
      attempt: state.attempt + 1,
    }))
    .addNode("finish", async (state) => ({
      status: (state.graphValid === false
        ? "invalid-graph"
        : state.approved === false
          ? "rejected"
          : state.reviewPass
            ? "passed"
            : "replan-exhausted") as PhaseWorkflowStatus,
    }))
    .addEdge(START, "inventory")
    .addEdge("inventory", "synthesizePlan")
    .addEdge("synthesizePlan", "validateGraph")
    .addConditionalEdges("validateGraph", (state) =>
      state.graphValid
        ? "humanApproval"
        : state.attempt > state.maxReplans
          ? "finish"
          : "replan",
    )
    .addConditionalEdges("humanApproval", (state) =>
      state.approved ? "executePlan" : "finish",
    )
    .addEdge("executePlan", "finalReview")
    .addConditionalEdges("finalReview", (state) =>
      state.reviewPass || state.attempt > state.maxReplans
        ? "finish"
        : "replan",
    )
    .addEdge("replan", "synthesizePlan")
    .addEdge("finish", END);
  return graph.compile({
    checkpointer: SqliteSaver.fromConnString(checkpointPath),
  });
}

function toResult(
  state: State,
  status: PhaseWorkflowStatus,
  duplicate: boolean,
): PhaseWorkflowResult {
  const ctx = ctxOf(state);
  return {
    status,
    runId: state.runId,
    planVersion: state.planVersion,
    attempt: state.attempt,
    attemptId: ctx.attemptId,
    phases: state.phases,
    inventoryRef: state.inventoryRef,
    planRef: state.planRef,
    executionRef: state.executionRef,
    reviewRef: state.reviewRef,
    errors: state.errors,
    duplicate,
  };
}

export async function runLangGraphPhaseWorkflow(
  input: PhaseWorkflowInput,
  deps: PhaseWorkflowDeps,
  options: { checkpointPath: string; resumeDecision?: ApprovalDecision },
): Promise<PhaseWorkflowResult> {
  if (!input.runId.trim()) throw new Error("Phase workflow requires a runId.");
  const graph = buildGraph(deps, options.checkpointPath);
  const config = { configurable: { thread_id: input.runId } };
  const existing = await graph.getState(config);
  const started = existing.values.runId === input.runId;
  const decision = options.resumeDecision ?? input.approvalDecision;
  let state: State & { __interrupt__?: unknown[] };
  if (started && existing.next.length === 0) {
    return toResult(existing.values, existing.values.status, true);
  } else if (started && existing.next.includes("humanApproval") && !decision) {
    return toResult(existing.values, "awaiting-approval", false);
  } else if (started && decision && existing.next.includes("humanApproval")) {
    state = await graph.invoke(new Command({ resume: decision }), config);
  } else if (started) {
    state = await graph.invoke(null, config);
  } else {
    state = await graph.invoke(
      {
        runId: input.runId,
        planVersion: input.planVersion ?? 1,
        attempt: 1,
        maxReplans: input.maxReplans ?? 1,
        requireApproval: input.requireApproval ?? false,
      },
      config,
    );
    if (state.__interrupt__?.length && decision) {
      state = await graph.invoke(new Command({ resume: decision }), config);
    }
  }
  if (state.__interrupt__?.length)
    return toResult(state, "awaiting-approval", false);
  return toResult(state, state.status, false);
}
