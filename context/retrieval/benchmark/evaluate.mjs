import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const RUN_METRIC_FIELDS = [
  "inputTokens",
  "outputTokens",
  "toolTurns",
  "latencyMs",
  "billedUsd",
];

function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("The JSONL input must contain at least one benchmark case.");
  }

  cases.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Case " + (index + 1) + " must be an object.");
    }
    for (const field of ["query", "commit", "taskType"]) {
      if (
        item[field] !== undefined &&
        (typeof item[field] !== "string" || item[field].trim().length === 0)
      ) {
        throw new Error("Case " + (index + 1) + " has an invalid " + field + ".");
      }
    }
    for (const field of ["expectedPaths", "baselinePaths", "selectedPaths"]) {
      if (
        !Array.isArray(item[field]) ||
        item[field].some(
          (value) => typeof value !== "string" || value.trim().length === 0,
        )
      ) {
        throw new Error(
          "Case " +
            (index + 1) +
            " must contain a string array named " +
            field +
            ".",
        );
      }
    }
    for (const field of ["prefetchPaths", "xerjPaths"]) {
      if (
        item[field] !== undefined &&
        (!Array.isArray(item[field]) ||
          item[field].some(
            (value) => typeof value !== "string" || value.trim().length === 0,
          ))
      ) {
        throw new Error(
          "Case " + (index + 1) + " has an invalid " + field + ".",
        );
      }
    }
    if (item.expectedPaths.length === 0) {
      throw new Error("Case " + (index + 1) + " has no expectedPaths.");
    }
    for (const field of [
      "baselineTaskSuccess",
      "listwiseTaskSuccess",
      "prefetchTaskSuccess",
      "xerjTaskSuccess",
    ]) {
      if (item[field] !== undefined && typeof item[field] !== "boolean") {
        throw new Error("Case " + (index + 1) + " has an invalid " + field + ".");
      }
    }
    for (const field of [
      "baselineMetrics",
      "candidateMetrics",
      "prefetchMetrics",
      "xerjMetrics",
    ]) {
      const metrics = item[field];
      if (metrics === undefined) {
        continue;
      }
      if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) {
        throw new Error("Case " + (index + 1) + " has an invalid " + field + ".");
      }
      for (const [name, value] of Object.entries(metrics)) {
        if (
          !RUN_METRIC_FIELDS.includes(name) ||
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < 0 ||
          (["inputTokens", "outputTokens", "toolTurns"].includes(name) &&
            !Number.isInteger(value))
        ) {
          throw new Error(
            "Case " + (index + 1) + " has an invalid " + field + "." + name + ".",
          );
        }
      }
    }
    for (const [pathsField, successField, metricsField] of [
      ["prefetchPaths", "prefetchTaskSuccess", "prefetchMetrics"],
      ["xerjPaths", "xerjTaskSuccess", "xerjMetrics"],
    ]) {
      if (
        item[pathsField] === undefined &&
        (item[successField] !== undefined || item[metricsField] !== undefined)
      ) {
        throw new Error(
          "Case " + (index + 1) + " has " + successField + " or " + metricsField + " without " + pathsField + ".",
        );
      }
    }
  });
}

function normalizePath(path) {
  let normalized = path.trim();
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

function summarize(cases, field, k) {
  let hits = 0;
  let relevantFound = 0;
  let expectedTotal = 0;
  let reciprocalRankTotal = 0;

  for (const item of cases) {
    const expected = new Set(item.expectedPaths.map(normalizePath));
    const topK = item[field].slice(0, k).map(normalizePath);
    const found = [...new Set(topK)].filter((path) => expected.has(path));
    expectedTotal += expected.size;
    relevantFound += found.length;

    const firstRelevantRank = topK.findIndex((path) => expected.has(path));
    if (firstRelevantRank >= 0) {
      hits += 1;
      reciprocalRankTotal += 1 / (firstRelevantRank + 1);
    }
  }

  return {
    hits,
    hitRate: hits / cases.length,
    recall: expectedTotal === 0 ? 0 : relevantFound / expectedTotal,
    mrr: reciprocalRankTotal / cases.length,
  };
}

function summarizeTaskSuccess(cases, field) {
  const evaluated = cases.filter((item) => typeof item[field] === "boolean");
  const successes = evaluated.filter((item) => item[field]).length;

  return {
    evaluated: evaluated.length,
    successes,
    rate: evaluated.length === 0 ? null : successes / evaluated.length,
  };
}

function summarizeRunMetrics(cases, candidateField = "candidateMetrics") {
  return Object.fromEntries(
    RUN_METRIC_FIELDS.map((metric) => {
      const paired = cases.flatMap((item) => {
        const baseline = item.baselineMetrics?.[metric];
        const candidate = item[candidateField]?.[metric];
        return typeof baseline === "number" && typeof candidate === "number"
          ? [{ baseline, candidate }]
          : [];
      });
      const evaluated = paired.length;
      const baselineMean = evaluated
        ? paired.reduce((total, item) => total + item.baseline, 0) / evaluated
        : null;
      const candidateMean = evaluated
        ? paired.reduce((total, item) => total + item.candidate, 0) / evaluated
        : null;
      const deltaMean =
        baselineMean === null || candidateMean === null
          ? null
          : candidateMean - baselineMean;
      return [
        metric,
        {
          evaluated,
          baselineMean,
          candidateMean,
          deltaMean,
          relativeDelta:
            baselineMean === null || candidateMean === null || baselineMean === 0
              ? null
              : deltaMean / baselineMean,
        },
      ];
    }),
  );
}

function compareAlternative(cases, pathsField, successField, metricsField, k) {
  const evaluatedCases = cases.filter((item) =>
    Array.isArray(item[pathsField]),
  );
  if (evaluatedCases.length === 0) return null;

  const baseline = summarize(evaluatedCases, "baselinePaths", k);
  const candidate = summarize(evaluatedCases, pathsField, k);
  const pairedTaskCases = evaluatedCases.filter(
    (item) =>
      typeof item.baselineTaskSuccess === "boolean" &&
      typeof item[successField] === "boolean",
  );
  const baselineTaskSuccess = summarizeTaskSuccess(
    pairedTaskCases,
    "baselineTaskSuccess",
  );
  const candidateTaskSuccess = summarizeTaskSuccess(
    pairedTaskCases,
    successField,
  );

  const taskDelta = baselineTaskSuccess.rate === null || candidateTaskSuccess.rate === null
    ? null
    : candidateTaskSuccess.rate - baselineTaskSuccess.rate;
  const paired = evaluatedCases.length === cases.length;
  const noRegression = candidate.hitRate >= baseline.hitRate && candidate.mrr >= baseline.mrr && candidate.recall >= baseline.recall;
  return {
    queries: evaluatedCases.length,
    verdict: !paired || !noRegression
      ? "defer"
      : candidate.hitRate > baseline.hitRate && taskDelta !== null && taskDelta >= 0
        ? "adopt"
        : "adapt",
    baseline,
    candidate,
    delta: delta(baseline, candidate),
    downstreamTaskSuccess: {
      baseline: baselineTaskSuccess,
      candidate: candidateTaskSuccess,
      deltaRate:
        baselineTaskSuccess.rate === null || candidateTaskSuccess.rate === null
          ? null
          : candidateTaskSuccess.rate - baselineTaskSuccess.rate,
    },
    runMetrics: summarizeRunMetrics(evaluatedCases, metricsField),
  };
}

function delta(baseline, listwise) {
  return {
    hits: listwise.hits - baseline.hits,
    hitRate: listwise.hitRate - baseline.hitRate,
    recall: listwise.recall - baseline.recall,
    mrr: listwise.mrr - baseline.mrr,
  };
}

export function validateBenchmarkManifest(manifest) {
  if (!manifest || manifest.schema !== "akho.retrieval-benchmark/1") throw new Error("Invalid benchmark manifest schema");
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length < 15 || manifest.tasks.length > 20) throw new Error("Manifest needs 15..20 tasks");
  const ids = new Set();
  for (const task of manifest.tasks) {
    if (!task.id || ids.has(task.id)) throw new Error("Duplicate or missing task id");
    ids.add(task.id);
    for (const f of ["query","taskType","repo","commit","modelConfig"]) if (!task[f]) throw new Error(task.id + " missing " + f);
    if (!/^[0-9a-f]{7,40}$/.test(task.commit)) throw new Error(task.id + " commit not pinned");
    if (!Array.isArray(task.expectedPaths) || !task.expectedPaths.length) throw new Error(task.id + " expectedPaths empty");
    if (!Array.isArray(task.acceptanceTests) || !task.acceptanceTests.length) throw new Error(task.id + " acceptanceTests empty");
  }
  const types = new Set(manifest.tasks.map((t) => t.taskType));
  for (const t of ["unfamiliar-api","cross-repo","architecture","bugfix","negative-control"]) if (!types.has(t)) throw new Error("Manifest missing task type " + t);
  return { tasks: manifest.tasks.length, taskTypes: [...types].sort() };
}

export function evaluateRetrievalCases(cases, k = 15) {
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("K must be a positive integer.");
  }
  validateCases(cases);

  const baseline = summarize(cases, "baselinePaths", k);
  const listwise = summarize(cases, "selectedPaths", k);
  const categories = [...new Set(cases.map((item) => item.taskType || "unclassified"))];
  const perTaskType = Object.fromEntries(
    categories.map((taskType) => {
      const group = cases.filter(
        (item) => (item.taskType || "unclassified") === taskType,
      );
      const groupBaseline = summarize(group, "baselinePaths", k);
      const groupListwise = summarize(group, "selectedPaths", k);

      return [
        taskType,
        {
          queries: group.length,
          baseline: groupBaseline,
          listwise: groupListwise,
          delta: delta(groupBaseline, groupListwise),
          runMetrics: summarizeRunMetrics(group),
          prefetch: compareAlternative(
            group,
            "prefetchPaths",
            "prefetchTaskSuccess",
            "prefetchMetrics",
            k,
          ),
          xerj: compareAlternative(
            group,
            "xerjPaths",
            "xerjTaskSuccess",
            "xerjMetrics",
            k,
          ),
        },
      ];
    }),
  );

  const prefetch = compareAlternative(
    cases,
    "prefetchPaths",
    "prefetchTaskSuccess",
    "prefetchMetrics",
    k,
  );
  const xerj = compareAlternative(
    cases,
    "xerjPaths",
    "xerjTaskSuccess",
    "xerjMetrics",
    k,
  );
  const pairedTaskCases = cases.filter(
    (item) =>
      typeof item.baselineTaskSuccess === "boolean" &&
      typeof item.listwiseTaskSuccess === "boolean",
  );
  const baselineTaskSuccess = summarizeTaskSuccess(
    pairedTaskCases,
    "baselineTaskSuccess",
  );
  const listwiseTaskSuccess = summarizeTaskSuccess(
    pairedTaskCases,
    "listwiseTaskSuccess",
  );

  return {
    queries: cases.length,
    k,
    baseline,
    listwise,
    delta: delta(baseline, listwise),
    perTaskType,
    prefetch,
    xerj,
    downstreamTaskSuccess: {
      baseline: baselineTaskSuccess,
      listwise: listwiseTaskSuccess,
      deltaRate:
        baselineTaskSuccess.rate === null || listwiseTaskSuccess.rate === null
          ? null
          : listwiseTaskSuccess.rate - baselineTaskSuccess.rate,
    },
    runMetrics: summarizeRunMetrics(cases),
  };
}

async function main() {
  const inputPath = process.argv[2];
  const k = process.argv[3] === undefined ? 15 : Number(process.argv[3]);

  if (!inputPath) {
    throw new Error(
      "Usage: node evaluate.mjs <benchmark.jsonl> [k]\n" +
        "Each line must contain query, expectedPaths, baselinePaths, and selectedPaths; " +
        "optional prefetchPaths and xerjPaths compare proactive prefetch and XERJ.",
    );
  }

  const contents = await readFile(resolve(inputPath), "utf8");
  const cases = contents
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter((item) => item.line.length > 0)
    .map(({ line, lineNumber }) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error("Invalid JSON on line " + lineNumber + ".");
      }
    });

  const result = evaluateRetrievalCases(cases, k);
  const percent = (value) => (value * 100).toFixed(1) + "%";
  const metric = (label, key) =>
    "| " +
    label +
    " | " +
    result.baseline[key].toFixed(3) +
    " | " +
    result.listwise[key].toFixed(3) +
    " | " +
    (result.delta[key] >= 0 ? "+" : "") +
    result.delta[key].toFixed(3) +
    " |";

  console.log("Retrieval selection benchmark");
  console.log("Queries: " + result.queries + " | K: " + result.k);
  console.log("");
  console.log("| Metric | Legacy | Listwise LLM | Delta |");
  console.log("| --- | ---: | ---: | ---: |");
  console.log(
    "| Hit@" +
      k +
      " | " +
      result.baseline.hits +
      "/" +
      result.queries +
      " (" +
      percent(result.baseline.hitRate) +
      ") | " +
      result.listwise.hits +
      "/" +
      result.queries +
      " (" +
      percent(result.listwise.hitRate) +
      ") | " +
      (result.delta.hits >= 0 ? "+" : "") +
      result.delta.hits +
      " |",
  );
  console.log(metric("Recall@" + k, "recall"));
  console.log(metric("MRR@" + k, "mrr"));

  console.log("");
  console.log("By task type:");
  for (const [taskType, metrics] of Object.entries(result.perTaskType)) {
    console.log(
      "- " +
        taskType +
        ": Hit@" +
        k +
        " " +
        metrics.baseline.hits +
        "/" +
        metrics.queries +
        " → " +
        metrics.listwise.hits +
        "/" +
        metrics.queries +
        "; ΔMRR " +
        (metrics.delta.mrr >= 0 ? "+" : "") +
        metrics.delta.mrr.toFixed(3),
    );
  }

  const downstream = result.downstreamTaskSuccess;
  if (downstream.baseline.rate !== null || downstream.listwise.rate !== null) {
    console.log("");
    console.log(
      "Downstream task success (paired code-generation runs): legacy " +
        (downstream.baseline.rate === null
          ? "n/a"
          : percent(downstream.baseline.rate) +
            " (" +
            downstream.baseline.successes +
            "/" +
            downstream.baseline.evaluated +
            ")") +
        "; listwise " +
        (downstream.listwise.rate === null
          ? "n/a"
          : percent(downstream.listwise.rate) +
            " (" +
            downstream.listwise.successes +
            "/" +
            downstream.listwise.evaluated +
            ")"),
    );
  }

  for (const [label, key, comparison] of [
    ["Prefetch", "prefetch", result.prefetch],
    ["XERJ", "xerj", result.xerj],
  ]) {
    if (!comparison) continue;
    console.log("");
    console.log(
      label +
        " versus current Akho retrieval (" +
        comparison.queries +
        " evaluated tasks):",
    );
    console.log("| Metric | Baseline | Candidate | Delta |");
    console.log("| --- | ---: | ---: | ---: |");
    for (const [name, field] of [
      ["Hit@K", "hitRate"],
      ["Recall@K", "recall"],
      ["MRR@K", "mrr"],
    ]) {
      const format = (value) =>
        field === "hitRate" ? percent(value) : value.toFixed(3);
      console.log(
        "| " +
          name +
          " | " +
          format(comparison.baseline[field]) +
          " | " +
          format(comparison.candidate[field]) +
          " | " +
          (comparison.delta[field] >= 0 ? "+" : "") +
          format(comparison.delta[field]) +
          " |",
      );
    }
    console.log("By task type:");
    for (const [taskType, metrics] of Object.entries(result.perTaskType)) {
      const byType = metrics[key];
      if (!byType) continue;
      console.log(
        "- " +
          taskType +
          ": Hit@K " +
          byType.baseline.hits +
          "/" +
          byType.queries +
          " → " +
          byType.candidate.hits +
          "/" +
          byType.queries +
          "; ΔMRR " +
          (byType.delta.mrr >= 0 ? "+" : "") +
          byType.delta.mrr.toFixed(3),
      );
    }
    const outcomes = comparison.downstreamTaskSuccess;
    if (
      outcomes.baseline.rate !== null ||
      outcomes.candidate.rate !== null
    ) {
      console.log(
        "Paired code-generation success: baseline " +
          (outcomes.baseline.rate === null
            ? "n/a"
            : percent(outcomes.baseline.rate)) +
          "; " +
          label.toLowerCase() +
          " " +
          (outcomes.candidate.rate === null
            ? "n/a"
            : percent(outcomes.candidate.rate)),
      );
    }
    const pairedMetrics = Object.entries(comparison.runMetrics).filter(
      ([, metrics]) => metrics.evaluated > 0,
    );
    if (pairedMetrics.length > 0) {
      console.log("Paired operational metrics (negative delta is better):");
      console.log("| Metric | Baseline mean | Candidate mean | Delta | Runs |");
      console.log("| --- | ---: | ---: | ---: | ---: |");
      for (const [name, metrics] of pairedMetrics) {
        const digits = name === "billedUsd" ? 6 : 2;
        console.log(
          "| " +
            name +
            " | " +
            metrics.baselineMean.toFixed(digits) +
            " | " +
            metrics.candidateMean.toFixed(digits) +
            " | " +
            (metrics.deltaMean >= 0 ? "+" : "") +
            metrics.deltaMean.toFixed(digits) +
            " | " +
            metrics.evaluated +
            " |",
        );
      }
    }
  }

  const operationalMetrics = Object.entries(result.runMetrics).filter(
    ([, metrics]) => metrics.evaluated > 0,
  );
  if (operationalMetrics.length > 0) {
    console.log("");
    console.log("Operational metrics (paired per-task means; negative delta is better):");
    console.log("| Metric | Baseline mean | Candidate mean | Delta | Paired runs |");
    console.log("| --- | ---: | ---: | ---: | ---: |");
    for (const [name, metrics] of operationalMetrics) {
      console.log(
        "| " +
          name +
          " | " +
          metrics.baselineMean.toFixed(name === "billedUsd" ? 6 : 2) +
          " | " +
          metrics.candidateMean.toFixed(name === "billedUsd" ? 6 : 2) +
          " | " +
          (metrics.deltaMean >= 0 ? "+" : "") +
          metrics.deltaMean.toFixed(name === "billedUsd" ? 6 : 2) +
          " | " +
          metrics.evaluated +
          " |",
      );
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
