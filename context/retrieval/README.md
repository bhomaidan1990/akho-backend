# Codebase retrieval and LLM selection

## Where listwise selection runs

The SIRA-inspired listwise selector runs only in NoRerankerRetrievalPipeline, after FTS and embedding retrieval have produced their candidate pools.

When a reranker is configured, retrieval.ts continues to route requests to RerankerRetrievalPipeline. The two strategies are intentionally alternatives: this change does not add a second LLM call on top of a configured reranker and does not change the reranker pipeline's behavior.

Recently edited/open files and repo-map results remain outside the listwise selection step.

## Failure behavior and prompt budget

The selector preserves the exact pre-existing FTS/embedding selection when it has too few candidates, cannot fit enough candidates within the prompt budget, receives an empty/malformed/out-of-range response, times out, or encounters a provider error.

A valid partial ranking is accepted and completed using the legacy FTS-then-embedding order. Duplicate indices are removed. Only indices actually shown to the model are accepted.

The prompt budget is bounded by both a fraction of the selected model's context length and an absolute token cap. Candidate snippets are progressively shortened (12 lines, 4 lines, then path only) so a large repository or long code chunks cannot produce an unbounded selection prompt. Repository snippets are explicitly treated as untrusted reference data.

The request timeout is enforced with both an abort signal and a promise race, so a provider that ignores cancellation cannot hold context retrieval open indefinitely.

## Diagnostics

The selector keeps process-local counters for selected results, fallback reasons, and latency. It emits an aggregate log every 20 selection attempts. Logs contain counts, latency, prompt-token usage, and candidate count; they do not contain query text, paths, or source code.

## Reproducible retrieval benchmark

The benchmark separates ground-truth generation, retrieval snapshots, and metric calculation so experiments can be repeated without committing source-code snippets or a local vector database.

### 1. Generate a ground-truth query set from Git history

Pin the target repository revision and use a fixed commit range to make the query set stable:

```bash
node backend/context/retrieval/benchmark/generate-git-cases.mjs \
  --repo . \
  --range <base-sha>..<target-sha> \
  --limit 120 \
  --output /tmp/retrieval-cases.jsonl
```

The generator uses non-merge commit subjects as query proxies and the files changed by each commit as expectedPaths. It records the commit SHA, initializes taskType to unclassified, and leaves baselinePaths and selectedPaths empty for the retrieval run to fill. The same pinned range and limit reproduce the same ground-truth queries. Review the generated queries, remove commits that are not representative coding tasks, and label taskType as bugfix, feature, refactor, test, docs, maintenance, or other.

Commit subjects are only a reproducible proxy for developer requests. For a stronger benchmark, add anonymized real developer prompts and manually reviewed expectedPaths; keep both query sources in the same JSONL format.

### 2. Capture the retrieval arms

Keep repository revisions, workspace/index state, model, task prompt, tool availability, decoding settings, worker context budget and acceptance tests identical across arms.

The primary comparison for the XERJ adoption programme is:

1. `baselinePaths`: the files delivered by the legacy/current Akho context/retrieval path (the same baseline arm used for the legacy-versus-listwise comparison).
2. `prefetchPaths`: the evidence delivered by the existing Akho retrieval path when prepared from the bounded task packet before the first worker turn.

Capture an optional third arm in `xerjPaths` only when XERJ can be run locally against the same pinned corpus without changing Akho's default architecture. Do not treat listwise selection as a substitute for the prefetch arm: `selectedPaths` continues to represent the separate legacy-versus-listwise experiment.

For every arm, record ordered paths from the actual context seen by the worker, not merely raw search candidates. Record `baselineTaskSuccess` and `prefetchTaskSuccess` (and `xerjTaskSuccess` when applicable) only after running the same coding model and acceptance tests. Optional paired cost objects are `baselineMetrics`, `prefetchMetrics` and `xerjMetrics`; each accepts `inputTokens`, `outputTokens`, `toolTurns`, `latencyMs` and `billedUsd`. Missing outcomes remain missing and are excluded from paired calculations, never treated as zero.

A complete primary-arm record looks like this:

```json
{
  "commit": "<40-character-repository-commit>",
  "query": "where is worker lease recovery implemented?",
  "taskType": "bugfix",
  "expectedPaths": ["subagents/lease.ts"],
  "baselinePaths": ["subagents/registry.ts", "subagents/lease.ts"],
  "selectedPaths": ["subagents/lease.ts", "subagents/registry.ts"],
  "prefetchPaths": ["subagents/lease.ts", "subagents/lease.vitest.ts"],
  "baselineTaskSuccess": true,
  "prefetchTaskSuccess": true,
  "baselineMetrics": {
    "inputTokens": 4200,
    "outputTokens": 650,
    "toolTurns": 8,
    "latencyMs": 14200
  },
  "prefetchMetrics": {
    "inputTokens": 3700,
    "outputTokens": 640,
    "toolTurns": 5,
    "latencyMs": 12800
  }
}
```

### 3. Calculate retrieval and coding-quality metrics

Run the evaluator from the repository root:

```bash
node backend/context/retrieval/benchmark/evaluate.mjs /tmp/retrieval-cases.jsonl 15
```

It reports the existing legacy-versus-listwise metrics plus separate current-Akho-versus-prefetch and optional current-Akho-versus-XERJ comparisons when `prefetchPaths` or `xerjPaths` are present. Retrieval metrics are shown overall and by taskType; task-success outcomes and operational cost metrics are paired independently. Each arm's baseline and candidate metric objects must both contain a metric for that task before it is included. Missing observations are never treated as zero. Negative operational deltas mean the candidate used fewer tokens/turns or less time/cost. Hit@K is the number of queries with at least one expected path in the first K results; Recall@K is the total number of expected paths found divided by the total number of expected paths; MRR@K averages the reciprocal rank of the first expected path, using zero for misses. K applies to the raw ranked list, so duplicate entries consume ranks and are counted once for recall; a leading `./` on a path is ignored. Malformed records, including prefetch or XERJ success/metrics without their paths arm, are rejected instead of scored.

Keep the generated JSONL, pinned base/target SHAs, model identifiers, embedding/index configuration, and benchmark report together. The original 120-query aggregate in the PR description is an initial experiment, not a result independently reproduced by this evaluator; rerun the procedure above before using it as a release-quality claim.
