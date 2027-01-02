import { describe, expect, it } from "vitest";

import { evaluateRetrievalCases } from "./evaluate.mjs";

describe("retrieval benchmark evaluator", () => {
  it("compares legacy and listwise context using hit rate, recall, and MRR", () => {
    const result = evaluateRetrievalCases(
      [
        {
          query: "find the parser",
          taskType: "bugfix",
          expectedPaths: ["src/parser.ts", "src/tokenizer.ts"],
          baselinePaths: ["src/other.ts", "src/parser.ts"],
          selectedPaths: ["src/tokenizer.ts", "src/parser.ts"],
          baselineTaskSuccess: true,
          listwiseTaskSuccess: true,
        },
        {
          query: "fix the cache",
          taskType: "feature",
          expectedPaths: ["src/cache.ts"],
          baselinePaths: ["src/cache.ts"],
          selectedPaths: ["src/other.ts"],
          baselineTaskSuccess: true,
          listwiseTaskSuccess: false,
        },
      ],
      2,
    );

    expect(result.queries).toBe(2);
    expect(result.baseline.hits).toBe(2);
    expect(result.listwise.hits).toBe(1);
    expect(result.baseline.recall).toBeCloseTo(2 / 3);
    expect(result.listwise.recall).toBeCloseTo(2 / 3);
    expect(result.baseline.mrr).toBe(0.75);
    expect(result.listwise.mrr).toBe(0.5);
    expect(result.delta.hits).toBe(-1);
    expect(result.perTaskType.bugfix.queries).toBe(1);
    expect(result.perTaskType.feature.listwise.hits).toBe(0);
    expect(result.downstreamTaskSuccess.baseline.rate).toBe(1);
    expect(result.downstreamTaskSuccess.listwise.rate).toBe(0.5);
    expect(result.downstreamTaskSuccess.deltaRate).toBe(-0.5);
  });

  it("rejects empty or incomplete benchmark inputs", () => {
    expect(() => evaluateRetrievalCases([])).toThrow();
    expect(() =>
      evaluateRetrievalCases([
        {
          query: "missing fields",
          expectedPaths: [],
          baselinePaths: [],
          selectedPaths: [],
        },
      ]),
    ).toThrow();
  });

  it("compares downstream success only on paired task outcomes", () => {
    const result = evaluateRetrievalCases([
      {
        query: "legacy-only task",
        expectedPaths: ["src/a.ts"],
        baselinePaths: ["src/a.ts"],
        selectedPaths: ["src/a.ts"],
        baselineTaskSuccess: true,
      },
      {
        query: "listwise-only task",
        expectedPaths: ["src/b.ts"],
        baselinePaths: ["src/b.ts"],
        selectedPaths: ["src/b.ts"],
        listwiseTaskSuccess: false,
      },
    ]);

    expect(result.downstreamTaskSuccess.baseline.evaluated).toBe(0);
    expect(result.downstreamTaskSuccess.listwise.evaluated).toBe(0);
    expect(result.downstreamTaskSuccess.deltaRate).toBeNull();
  });

  it("compares paired operational metrics without treating missing runs as zero", () => {
    const result = evaluateRetrievalCases([
      {
        query: "prefetch helps",
        taskType: "feature",
        expectedPaths: ["src/a.ts"],
        baselinePaths: ["src/a.ts"],
        selectedPaths: ["src/a.ts"],
        baselineMetrics: { inputTokens: 100, latencyMs: 200, toolTurns: 2 },
        candidateMetrics: { inputTokens: 80, latencyMs: 250, toolTurns: 1 },
      },
      {
        query: "second paired run",
        taskType: "feature",
        expectedPaths: ["src/b.ts"],
        baselinePaths: ["src/b.ts"],
        selectedPaths: ["src/b.ts"],
        baselineMetrics: { inputTokens: 50 },
        candidateMetrics: { inputTokens: 70 },
      },
      {
        query: "unpaired latency",
        taskType: "bugfix",
        expectedPaths: ["src/c.ts"],
        baselinePaths: ["src/c.ts"],
        selectedPaths: ["src/c.ts"],
        baselineMetrics: { latencyMs: 100 },
        candidateMetrics: { toolTurns: 3 },
      },
    ]);

    expect(result.runMetrics.inputTokens).toMatchObject({
      evaluated: 2,
      baselineMean: 75,
      candidateMean: 75,
      deltaMean: 0,
      relativeDelta: 0,
    });
    expect(result.runMetrics.latencyMs).toMatchObject({
      evaluated: 1,
      baselineMean: 200,
      candidateMean: 250,
      deltaMean: 50,
      relativeDelta: 0.25,
    });
    expect(result.runMetrics.toolTurns).toMatchObject({
      evaluated: 1,
      baselineMean: 2,
      candidateMean: 1,
      deltaMean: -1,
      relativeDelta: -0.5,
    });
    expect(result.runMetrics.outputTokens.evaluated).toBe(0);
    expect(result.perTaskType.feature.runMetrics.inputTokens.evaluated).toBe(2);
    expect(result.perTaskType.bugfix.runMetrics.latencyMs.evaluated).toBe(0);
  });

  it("rejects unknown, negative and non-finite operational metrics", () => {
    const base = {
      query: "validate run metrics",
      expectedPaths: ["src/a.ts"],
      baselinePaths: [],
      selectedPaths: [],
    };
    expect(() =>
      evaluateRetrievalCases([{ ...base, baselineMetrics: { cpuTime: 1 } } as never]),
    ).toThrow(/invalid baselineMetrics.cpuTime/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, candidateMetrics: { inputTokens: -1 } }]),
    ).toThrow(/invalid candidateMetrics.inputTokens/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, baselineMetrics: { latencyMs: Infinity } }]),
    ).toThrow(/invalid baselineMetrics.latencyMs/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, candidateMetrics: [] } as never]),
    ).toThrow(/invalid candidateMetrics/);
  });

  it("does not invent downstream success scores when they are not supplied", () => {
    const result = evaluateRetrievalCases([
      {
        query: "find the parser",
        expectedPaths: ["src/parser.ts"],
        baselinePaths: ["src/parser.ts"],
        selectedPaths: ["src/parser.ts"],
      },
    ]);

    expect(result.downstreamTaskSuccess.baseline.rate).toBeNull();
    expect(result.downstreamTaskSuccess.listwise.rate).toBeNull();
    expect(result.downstreamTaskSuccess.deltaRate).toBeNull();
  });
  it("compares task-scoped prefetch and optional XERJ as independent arms", () => {
    const result = evaluateRetrievalCases([
      {
        query: "private worker lease implementation",
        taskType: "feature",
        expectedPaths: ["src/lease.ts"],
        baselinePaths: ["src/lease.ts"],
        selectedPaths: ["src/other.ts"],
        prefetchPaths: ["src/lease.ts"],
        baselineTaskSuccess: true,
        listwiseTaskSuccess: false,
        prefetchTaskSuccess: true,
        baselineMetrics: { inputTokens: 100, latencyMs: 200 },
        candidateMetrics: { inputTokens: 120 },
        prefetchMetrics: { inputTokens: 90, latencyMs: 240 },
      },
      {
        query: "repair worker heartbeat recovery",
        taskType: "feature",
        expectedPaths: ["src/heartbeat.ts"],
        baselinePaths: ["src/heartbeat.ts"],
        selectedPaths: ["src/heartbeat.ts"],
        prefetchPaths: ["src/unrelated.ts"],
        baselineTaskSuccess: true,
        prefetchTaskSuccess: false,
        baselineMetrics: { inputTokens: 80 },
      },
      {
        query: "known utility API negative control",
        taskType: "bugfix",
        expectedPaths: ["src/utility.ts"],
        baselinePaths: ["src/utility.ts"],
        selectedPaths: ["src/utility.ts"],
      },
    ]);

    expect(result.prefetch!.queries).toBe(2);
    expect(result.prefetch!.baseline.hits).toBe(2);
    expect(result.prefetch!.candidate.hits).toBe(1);
    expect(result.prefetch!.delta.hitRate).toBe(-0.5);
    expect(result.prefetch!.verdict).toBe("defer");
    expect(result.prefetch!.downstreamTaskSuccess.baseline.rate).toBe(1);
    expect(result.prefetch!.downstreamTaskSuccess.candidate.rate).toBe(0.5);
    expect(result.prefetch!.runMetrics.inputTokens).toMatchObject({
      evaluated: 1,
      baselineMean: 100,
      candidateMean: 90,
      deltaMean: -10,
    });
    expect(result.perTaskType.feature.prefetch!.queries).toBe(2);
    expect(result.perTaskType.bugfix.prefetch).toBeNull();
    expect(result.xerj).toBeNull();
    expect(result.listwise.hits).toBe(2);
  });

  it("verdict requires paired coverage and no mrr, recall, or task success regression", () => {
    const arm = (cases: Array<Record<string, unknown>>) => evaluateRetrievalCases(cases as never, 5).prefetch!.verdict;
    const base = { expectedPaths: ["src/a.ts", "src/b.ts"], baselinePaths: ["src/a.ts"], selectedPaths: ["src/a.ts"] };
    expect(arm([{ ...base, prefetchPaths: ["src/a.ts"] }])).toBe("adapt");
    expect(arm([{ ...base, baselinePaths: ["src/a.ts", "src/b.ts"], prefetchPaths: ["src/x.ts", "src/a.ts"] }])).toBe("defer");
    expect(arm([
      { ...base, baselinePaths: [], prefetchPaths: ["src/a.ts", "src/b.ts"], baselineTaskSuccess: true, prefetchTaskSuccess: false },
    ])).toBe("adapt");
    expect(arm([
      { ...base, baselinePaths: [], prefetchPaths: ["src/a.ts", "src/b.ts"], baselineTaskSuccess: false, prefetchTaskSuccess: true },
    ])).toBe("adopt");
    expect(arm([
      { ...base, baselinePaths: [], prefetchPaths: ["src/a.ts", "src/b.ts"] },
      { ...base },
    ])).toBe("defer");
  });

  it("validates optional prefetch and XERJ result arms", () => {
    const base = {
      query: "validate optional arms",
      expectedPaths: ["src/a.ts"],
      baselinePaths: [],
      selectedPaths: [],
    };
    expect(() =>
      evaluateRetrievalCases([{ ...base, prefetchPaths: "src/a.ts" } as never]),
    ).toThrow(/invalid prefetchPaths/);
    expect(() =>
      evaluateRetrievalCases([
        { ...base, xerjMetrics: { cpuTime: 1 }, xerjPaths: [] } as never,
      ]),
    ).toThrow(/invalid xerjMetrics.cpuTime/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, prefetchTaskSuccess: "yes" } as never]),
    ).toThrow(/invalid prefetchTaskSuccess/);
  });


  it("counts duplicates and ranks within the raw top K", () => {
    const result = evaluateRetrievalCases(
      [
        {
          expectedPaths: ["src/a.ts", "src/a.ts"],
          baselinePaths: ["src/x.ts", "src/x.ts", "src/a.ts"],
          selectedPaths: ["./src/a.ts", "src/a.ts"],
        },
      ],
      2,
    );
    expect(result.baseline).toMatchObject({ hits: 0, recall: 0, mrr: 0 });
    expect(result.listwise).toMatchObject({ hits: 1, recall: 1, mrr: 1 });
  });

  it("rejects malformed records instead of scoring them", () => {
    const base = {
      expectedPaths: ["src/a.ts"],
      baselinePaths: ["src/a.ts"],
      selectedPaths: ["src/a.ts"],
    };
    expect(() => evaluateRetrievalCases([null as never])).toThrow(
      /must be an object/,
    );
    expect(() =>
      evaluateRetrievalCases([{ ...base, expectedPaths: [""] }]),
    ).toThrow(/expectedPaths/);
    expect(() =>
      evaluateRetrievalCases([
        { ...base, baselineMetrics: { inputTokens: 1.5 } },
      ]),
    ).toThrow(/invalid baselineMetrics.inputTokens/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, xerjTaskSuccess: true }]),
    ).toThrow(/without xerjPaths/);
    expect(() =>
      evaluateRetrievalCases([{ ...base, prefetchMetrics: { latencyMs: 1 } }]),
    ).toThrow(/without prefetchPaths/);
    expect(() => evaluateRetrievalCases([{ ...base, taskType: " " }])).toThrow(
      /invalid taskType/,
    );
  });
});

import manifest from "./manifest.json";
import { validateBenchmarkManifest } from "./evaluate.mjs";

describe("benchmark manifest #106", () => {
  it("has 15 pinned tasks across required types, verdict adapt", () => {
    const res = validateBenchmarkManifest(manifest as any);
    expect(res.tasks).toBe(15);
    expect((manifest as any).status).toMatch(/verdict adapt/);
  });
});
