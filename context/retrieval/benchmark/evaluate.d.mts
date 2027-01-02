export interface RetrievalRunMetrics {
  inputTokens?: number;
  outputTokens?: number;
  toolTurns?: number;
  latencyMs?: number;
  billedUsd?: number;
}

export interface RetrievalBenchmarkCase {
  query?: string;
  commit?: string;
  taskType?: string;
  expectedPaths: string[];
  baselinePaths: string[];
  selectedPaths: string[];
  prefetchPaths?: string[];
  xerjPaths?: string[];
  baselineTaskSuccess?: boolean;
  listwiseTaskSuccess?: boolean;
  prefetchTaskSuccess?: boolean;
  xerjTaskSuccess?: boolean;
  baselineMetrics?: RetrievalRunMetrics;
  candidateMetrics?: RetrievalRunMetrics;
  prefetchMetrics?: RetrievalRunMetrics;
  xerjMetrics?: RetrievalRunMetrics;
}

export interface RetrievalBenchmarkSummary {
  hits: number;
  hitRate: number;
  recall: number;
  mrr: number;
}

export interface RetrievalTaskSuccessSummary {
  evaluated: number;
  successes: number;
  rate: number | null;
}

export interface RetrievalRunMetricSummary {
  evaluated: number;
  baselineMean: number | null;
  candidateMean: number | null;
  deltaMean: number | null;
  relativeDelta: number | null;
}

export type RetrievalRunMetricsSummary = Record<
  "inputTokens" | "outputTokens" | "toolTurns" | "latencyMs" | "billedUsd",
  RetrievalRunMetricSummary
>;

export interface RetrievalAlternativeComparison {
  queries: number;
  verdict: "adopt" | "adapt" | "defer";
  baseline: RetrievalBenchmarkSummary;
  candidate: RetrievalBenchmarkSummary;
  delta: {
    hits: number;
    hitRate: number;
    recall: number;
    mrr: number;
  };
  downstreamTaskSuccess: {
    baseline: RetrievalTaskSuccessSummary;
    candidate: RetrievalTaskSuccessSummary;
    deltaRate: number | null;
  };
  runMetrics: RetrievalRunMetricsSummary;
}

export interface RetrievalBenchmarkResult {
  queries: number;
  k: number;
  baseline: RetrievalBenchmarkSummary;
  listwise: RetrievalBenchmarkSummary;
  delta: {
    hits: number;
    hitRate: number;
    recall: number;
    mrr: number;
  };
  perTaskType: Record<
    string,
    {
      queries: number;
      baseline: RetrievalBenchmarkSummary;
      listwise: RetrievalBenchmarkSummary;
      delta: RetrievalBenchmarkResult["delta"];
      runMetrics: RetrievalRunMetricsSummary;
      prefetch: RetrievalAlternativeComparison | null;
      xerj: RetrievalAlternativeComparison | null;
    }
  >;
  prefetch: RetrievalAlternativeComparison | null;
  xerj: RetrievalAlternativeComparison | null;
  downstreamTaskSuccess: {
    baseline: RetrievalTaskSuccessSummary;
    listwise: RetrievalTaskSuccessSummary;
    deltaRate: number | null;
  };
  runMetrics: RetrievalRunMetricsSummary;
}

export function evaluateRetrievalCases(
  cases: RetrievalBenchmarkCase[],
  k?: number,
): RetrievalBenchmarkResult;

export function validateBenchmarkManifest(manifest: unknown): { tasks: number; taskTypes: string[] };
