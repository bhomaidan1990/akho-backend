import { describe, expect, test } from "vitest";

import {
  buildResponseMetrics,
  createWebActivityTracker,
} from "./activityMetrics";

describe("buildResponseMetrics", () => {
  test("prefers provider decode duration for throughput", () => {
    expect(
      buildResponseMetrics(
        {
          promptTokens: 100,
          completionTokens: 50,
          prefillMs: 200,
          decodeMs: 1000,
        },
        1500,
      ),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 1500,
      prefillMs: 200,
      decodeMs: 1000,
      throughputTokensPerSecond: 50,
      throughputBasis: "decode",
    });
  });

  test("falls back to total duration and omits unknown provider timings", () => {
    const metrics = buildResponseMetrics(
      { promptTokens: 10, completionTokens: 50 },
      2000,
    );
    expect(metrics).toEqual({
      inputTokens: 10,
      outputTokens: 50,
      durationMs: 2000,
      throughputTokensPerSecond: 25,
      throughputBasis: "total",
    });
    expect(metrics).not.toHaveProperty("prefillMs");
    expect(metrics).not.toHaveProperty("decodeMs");
  });

  test("omits tokens and throughput when usage is unknown", () => {
    const metrics = buildResponseMetrics(undefined, 123);
    expect(metrics).toEqual({ durationMs: 123 });
  });

  test("reports zero throughput for zero output with a known basis", () => {
    expect(
      buildResponseMetrics(
        { promptTokens: 10, completionTokens: 0, decodeMs: 500 },
        1000,
      ),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      durationMs: 1000,
      decodeMs: 500,
      throughputTokensPerSecond: 0,
      throughputBasis: "decode",
    });
    expect(
      buildResponseMetrics(
        { promptTokens: 10, completionTokens: 0, decodeMs: -5 },
        0,
      ),
    ).toEqual({ inputTokens: 10, outputTokens: 0, durationMs: 0 });
  });
});

describe("createWebActivityTracker", () => {
  test("counts request and response payload bytes", async () => {
    const updates: unknown[] = [];
    const tracker = createWebActivityTracker(
      async () => new Response("héllo", { status: 200 }),
      (metrics) => updates.push(metrics),
    );
    const response = await tracker.fetch("https://example.test/search", {
      method: "POST",
      body: "query=héllo",
    });
    expect(await response.text()).toBe("héllo");
    await tracker.settled();
    expect(tracker.finish()).toEqual({
      state: "ok",
      bytesIn: new TextEncoder().encode("héllo").byteLength,
      bytesOut: 7 + new TextEncoder().encode("query=héllo").byteLength,
    });
    expect(updates[0]).toMatchObject({ state: "active" });
  });

  test("reports HTTP 429 as rate-limited with counted bytes", async () => {
    const tracker = createWebActivityTracker(
      async () => new Response("slow down", { status: 429 }),
    );
    await tracker.fetch("https://example.test/search");
    await tracker.settled();
    expect(tracker.finish(new Error("rate limit hit (429)"))).toEqual({
      state: "rate-limited",
      bytesIn: 9,
      bytesOut: 7,
    });
  });

  test("reports structured provider rate-limit signals without a fetch response", () => {
    const byStatus = createWebActivityTracker(async () => new Response(""));
    expect(
      byStatus.finish(
        Object.assign(new Error("Upstream limited"), { status: 429 }),
      ),
    ).toEqual({ state: "rate-limited" });
    const byCode = createWebActivityTracker(async () => new Response(""));
    expect(
      byCode.finish(
        Object.assign(new Error("Upstream limited"), {
          code: "rate_limit_exceeded",
        }),
      ),
    ).toEqual({ state: "rate-limited" });
    const byResponse = createWebActivityTracker(async () => new Response(""));
    expect(
      byResponse.finish(
        Object.assign(new Error("Upstream limited"), {
          response: { status: 429 },
        }),
      ),
    ).toEqual({ state: "rate-limited" });
  });

  test("does not classify unrelated errors mentioning 429 or rate limits", () => {
    for (const error of [
      new Error("downloaded 429 bytes, then parsing failed"),
      new Error("rate limit documentation page returned 404"),
      Object.assign(new Error("upstream said 429 earlier"), { status: 500 }),
      "429",
    ]) {
      const tracker = createWebActivityTracker(async () => new Response(""));
      expect(tracker.finish(error)).toEqual({ state: "error" });
    }
  });

  test("fetch throwing a structured 429 is rate-limited", async () => {
    const tracker = createWebActivityTracker(async () => {
      throw Object.assign(new Error("limited"), { statusCode: 429 });
    });
    await expect(tracker.fetch("https://example.test/")).rejects.toThrow(
      "limited",
    );
    await tracker.settled();
    expect(tracker.finish()).toEqual({ state: "rate-limited", bytesOut: 1 });
  });

  test("reports fetch failure as error and omits unknown bytesIn", async () => {
    const tracker = createWebActivityTracker(async () => {
      throw new Error("connection refused");
    });
    await expect(
      tracker.fetch("https://example.test/", { body: "abc" }),
    ).rejects.toThrow("connection refused");
    await tracker.settled();
    expect(tracker.finish(new Error("connection refused"))).toEqual({
      state: "error",
      bytesOut: 4,
    });
  });

  test("concurrent fetches settle only after every body is counted", async () => {
    let releaseSecond!: () => void;
    const gate = new Promise<void>((resolve) => (releaseSecond = resolve));
    let calls = 0;
    const tracker = createWebActivityTracker(async () => {
      calls += 1;
      if (calls === 2) await gate;
      return new Response(calls === 1 ? "aa" : "bbb", { status: 200 });
    });
    const first = tracker.fetch("https://example.test/1");
    const second = tracker.fetch("https://example.test/2");
    await first;
    let settled = false;
    const settling = tracker.settled().then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    releaseSecond();
    await second;
    await settling;
    expect(tracker.finish()).toEqual({
      state: "ok",
      bytesIn: 5,
      bytesOut: 4,
    });
  });

  test("aborted body read settles and omits unknown bytesIn", async () => {
    const controller = new AbortController();
    const tracker = createWebActivityTracker(
      async () =>
        ({
          status: 200,
          clone: () => ({ arrayBuffer: () => new Promise(() => {}) }),
          headers: { get: () => null },
        }) as any,
    );
    await tracker.fetch("https://example.test/slow", {
      signal: controller.signal,
    });
    controller.abort();
    await Promise.race([
      tracker.settled(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("settled hung")), 1000),
      ),
    ]);
    const metrics = tracker.finish(
      new DOMException("The operation was aborted", "AbortError"),
    );
    expect(metrics.state).toBe("error");
    expect(metrics).not.toHaveProperty("bytesIn");
  });

  test("removes the abort listener after body counting settles", async () => {
    for (const mode of ["ok", "error", "abort"] as const) {
      let handler: (() => void) | undefined;
      const removed: unknown[] = [];
      const signal = {
        aborted: false,
        reason: new Error("aborted"),
        addEventListener: (_type: string, fn: () => void) => {
          handler = fn;
        },
        removeEventListener: (_type: string, fn: unknown) => {
          removed.push(fn);
        },
      };
      const tracker = createWebActivityTracker(
        async () =>
          ({
            status: 200,
            clone: () => ({
              arrayBuffer: () =>
                mode === "ok"
                  ? Promise.resolve(new ArrayBuffer(2))
                  : mode === "error"
                    ? Promise.reject(new Error("body disturbed"))
                    : new Promise(() => {}),
            }),
            headers: { get: () => null },
          }) as any,
      );
      await tracker.fetch("https://example.test/", { signal } as any);
      expect(handler).toBeDefined();
      if (mode === "abort") {
        handler?.();
      }
      await tracker.settled();
      expect(removed).toEqual([handler]);
    }
  });

  test("body-read failure omits bytesIn but keeps state and bytesOut", async () => {
    const tracker = createWebActivityTracker(
      async () =>
        ({
          status: 200,
          clone: () => ({
            arrayBuffer: async () => {
              throw new Error("body disturbed");
            },
          }),
          headers: { get: () => null },
        }) as any,
    );
    await tracker.fetch("https://example.test/", { body: "abc" });
    await tracker.settled();
    expect(tracker.finish()).toEqual({ state: "ok", bytesOut: 4 });
  });

  test("finish before counting completes omits incomplete bytesIn", async () => {
    const tracker = createWebActivityTracker(
      async () =>
        ({
          status: 200,
          clone: () => ({ arrayBuffer: () => new Promise(() => {}) }),
          headers: { get: () => null },
        }) as any,
    );
    await tracker.fetch("https://example.test/slow");
    const metrics = tracker.finish();
    expect(metrics.state).toBe("ok");
    expect(metrics).not.toHaveProperty("bytesIn");
  });

  test("counts GET query and external subprocess bytes", async () => {
    const tracker = createWebActivityTracker(
      async () => new Response("result", { status: 200 }),
    );
    await tracker.fetch("https://example.test/search?q=akho");
    tracker.record({ bytesOut: 4 });
    expect(tracker.snapshot()).not.toHaveProperty("bytesIn");
    tracker.record({ bytesIn: 12 });
    await tracker.settled();
    expect(tracker.finish()).toEqual({
      state: "ok",
      bytesIn: 18,
      bytesOut: 18,
    });
  });

  test("omits bytesOut when request payload is not measurable", async () => {
    const tracker = createWebActivityTracker(
      async () => new Response("ok", { status: 200 }),
    );
    await tracker.fetch("https://example.test/", {
      method: "POST",
      body: new FormData(),
    } as RequestInit);
    await tracker.settled();
    const metrics = tracker.finish();
    expect(metrics.state).toBe("ok");
    expect(metrics.bytesIn).toBe(2);
    expect(metrics).not.toHaveProperty("bytesOut");
  });
});
