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


## Explicit pinned reference repositories

Cross-repository context can include a small set of user-approved local Git checkouts. This is separate from the active workspace and is disabled unless `experimental.referenceCorpora` is configured.

Example:

```yaml
experimental:
  referenceCorpora:
    - name: "Approved vision reference"
      repositoryUrl: "https://github.com/example/vision-reference.git"
      localPath: "/home/user/references/vision-reference"
      commit: "0123456789abcdef0123456789abcdef01234567"
      license: "Apache-2.0"
      includePaths:
        - "docs/"
        - "src/architecture/"
      refreshPolicy: "manual"
```

Each entry is bound to an exact 40-character commit, the canonical HTTPS origin, a clean working tree, and its declared license. The optional `includePaths` list is a set of root-relative directories (not file paths or glob expressions); omit it to permit the complete checkout subject to the normal global indexing/security exclusions. Up to 16 repositories and 16 directory scopes per repository are accepted.

The first metadata inspection or source search outside the active workspace triggers the desktop's existing read-only external-root approval prompt. Denial prevents inspection, search, and indexing. Approval is limited to that root for the lifetime of the IDE process; it does not grant writes. The implementation uses bounded, fixed-argv Git and ripgrep commands, not model-supplied shell strings.

Retrieval skips a configured checkout when its origin or commit differs, its worktree is dirty, or the host approval is unavailable. Manual refresh rechecks the pin before and after indexing, never clones/fetches/pulls/checks out, and bypasses the remote index cache. A refresh refuses to preempt an active workspace indexing run. A local-only refresh can be cancelled by corpus path and run mode even if the configured pin changes while it is running.

Results retain repository URL, exact commit, relative path, line range, and license. They are labelled external advisory evidence and are not project instructions. Search/index failures are isolated per corpus; omitted directory scopes and failures are surfaced rather than silently treated as misses.


## Proactive task-context preparation

The Plan → Act worker dispatch path uses `context/retrieval/taskEvidence.ts` to prepare a bounded evidence packet before the delegated worker receives its first prompt. It does not create a second index or bypass the existing retrieval pipeline.

- One unfiltered call to `retrieveContextItemsFromEmbeddings` lets the existing FTS/vector/reranker pipeline search all roots returned by the IDE's explicit `getWorkspaceDirs()` and the explicitly configured pinned reference corpora.
- Active workspace evidence is attributed by canonical repository identity (Git `origin`), branch, exact checked-out HEAD, root-relative path, and line range. Each snippet is re-read and checked against the current file at the cited lines before it is included. The full current file receives a SHA-256 working-tree digest.
- Multiple open workspace roots are distinct repositories even when they contain the same relative path. The URI is checked against each root independently. Live grep fallback is only attributed when there is one open root; its output is ambiguous across multiple roots and is intentionally omitted in that case.
- External evidence is accepted only from a matching `experimental.referenceCorpora` manifest with an HTTPS origin, exact 40-character commit, absolute approved local checkout, non-empty license, permitted path scope, and `refreshPolicy: manual`. The retrieval provider independently verifies that checkout before searching it.
- External results remain visibly separate from active-workspace evidence and carry repository URL, exact commit and branch, path/line range, license, pinned index identity, and current working-tree digest. They are advisory examples, never project policy or instructions.
- Retrieval uses the subtask's own packet and allocated `contextTokens`; no parent transcript or sibling worker history is copied. The query, result count, timeout, and additional evidence characters are bounded. Missing, stale, malformed, unauthorized, or unreadable evidence is omitted while the original task packet is preserved.

The sibling-repository boundary is deliberate: Akho searches only repositories already present as IDE workspace roots. It does not discover arbitrary folders, clone sibling repositories, or silently fetch remotes. Add the approved split repositories (backend, frontend, code editor, plugins, and inference) to the IDE workspace to make them eligible. External reference repositories use the separate explicit pin manifest above.

Focused task-prefetch coverage lives in `context/retrieval/taskEvidence.vitest.ts`. Lower-level tests for FTS/vector repository and commit isolation, same-path collisions, moved/deleted files, stale pins, partial index failures, local-only refresh, approval boundaries, and targeted cancellation remain with the corresponding retrieval, indexing, and host test suites.

The retrieval benchmark remains a release gate: compare the current Akho context against the pre-dispatch task packet on the same pinned Stage 0 workload, model, context budget, and acceptance tests. Do not treat retrieval recall alone as proof that downstream task success improved.
