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

  test("omits throughput for zero output or invalid timings", () => {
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
      bytesOut: new TextEncoder().encode("query=héllo").byteLength,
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
      bytesOut: 0,
    });
  });

  test("reports provider rate-limit signal without a fetch response", () => {
    const tracker = createWebActivityTracker(async () => new Response(""));
    expect(tracker.finish(new Error("Upstream rate limited"))).toEqual({
      state: "rate-limited",
    });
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
      bytesOut: 3,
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
