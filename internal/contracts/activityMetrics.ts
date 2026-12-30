export interface ResponseMetrics {
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  prefillMs?: number;
  decodeMs?: number;
  throughputTokensPerSecond?: number;
  throughputBasis?: "decode" | "total";
}

export type WebActivityState = "active" | "ok" | "rate-limited" | "error";

export interface WebActivityMetrics {
  state: WebActivityState;
  bytesIn?: number;
  bytesOut?: number;
}

interface UsageLike {
  promptTokens: number;
  completionTokens: number;
  prefillMs?: number;
  decodeMs?: number;
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

export function buildResponseMetrics(
  usage: UsageLike | undefined,
  durationMs: number,
): ResponseMetrics {
  const metrics: ResponseMetrics = {
    durationMs:
      Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
  };
  if (!usage) {
    return metrics;
  }
  if (Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0) {
    metrics.inputTokens = usage.promptTokens;
  }
  if (Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0) {
    metrics.outputTokens = usage.completionTokens;
  }
  const prefillMs = positive(usage.prefillMs);
  const decodeMs = positive(usage.decodeMs);
  if (prefillMs !== undefined) {
    metrics.prefillMs = prefillMs;
  }
  if (decodeMs !== undefined) {
    metrics.decodeMs = decodeMs;
  }
  const basisMs = decodeMs ?? positive(metrics.durationMs);
  if (metrics.outputTokens !== undefined && basisMs) {
    metrics.throughputTokensPerSecond =
      metrics.outputTokens / (basisMs / 1000);
    metrics.throughputBasis = decodeMs ? "decode" : "total";
  }
  return metrics;
}

function payloadBytes(body: unknown): number | undefined {
  if (body === undefined || body === null) {
    return 0;
  }
  if (typeof body === "string") {
    return new TextEncoder().encode(body).byteLength;
  }
  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString()).byteLength;
  }
  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }
  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return body.size;
  }
  return undefined;
}

const RATE_LIMIT_CODES = new Set([
  "rate_limit",
  "rate_limited",
  "rate_limit_error",
  "rate_limit_exceeded",
  "too_many_requests",
]);

function isRateLimitSignal(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 3) {
    return false;
  }
  const fields = error as Record<string, unknown>;
  if (
    fields.status === 429 ||
    fields.statusCode === 429 ||
    fields.httpStatus === 429
  ) {
    return true;
  }
  const response = fields.response;
  if (
    response &&
    typeof response === "object" &&
    (response as Record<string, unknown>).status === 429
  ) {
    return true;
  }
  for (const key of ["code", "type", "errorCode"]) {
    const value = fields[key];
    if (
      typeof value === "string" &&
      RATE_LIMIT_CODES.has(value.toLowerCase().replace(/-/g, "_"))
    ) {
      return true;
    }
  }
  return (
    isRateLimitSignal(fields.cause, depth + 1) ||
    isRateLimitSignal(fields.error, depth + 1)
  );
}

export interface WebActivityTracker {
  fetch: (url: string | URL, init?: any) => Promise<any>;
  record: (bytes: { bytesIn?: number; bytesOut?: number }) => void;
  snapshot: () => WebActivityMetrics;
  settled: () => Promise<void>;
  finish: (error?: unknown) => WebActivityMetrics;
}

export function createWebActivityTracker(
  fetchFn: (url: string | URL, init?: any) => Promise<any>,
  onUpdate?: (metrics: WebActivityMetrics) => void,
): WebActivityTracker {
  let state: WebActivityState = "active";
  let bytesIn = 0;
  let bytesOut = 0;
  let unknownBytesIn = 0;
  let pendingExternalBytesIn = 0;
  let bytesOutKnown = true;
  let sawFetch = false;
  let sawRateLimit = false;
  let activeFetches = 0;
  let countingBodies = 0;
  let waiters: Array<() => void> = [];

  const notify = () => {
    const pending = waiters;
    waiters = [];
    pending.forEach((resolve) => resolve());
  };
  const snapshot = (final = false): WebActivityMetrics => ({
    state,
    ...(sawFetch &&
    unknownBytesIn === 0 &&
    pendingExternalBytesIn === 0 &&
    (!final || (activeFetches === 0 && countingBodies === 0))
      ? { bytesIn }
      : {}),
    ...(sawFetch && bytesOutKnown ? { bytesOut } : {}),
  });
  const emit = () => onUpdate?.(snapshot());

  const countBody = async (response: any, signal?: AbortSignal) => {
    countingBodies += 1;
    let onAbort: (() => void) | undefined;
    try {
      if (typeof response?.clone === "function") {
        const reading = response.clone().arrayBuffer();
        const buffer = signal
          ? await Promise.race([
              reading,
              new Promise<never>((_, reject) => {
                if (signal.aborted) {
                  reject(signal.reason);
                } else {
                  onAbort = () => reject(signal.reason);
                  signal.addEventListener("abort", onAbort, { once: true });
                }
              }),
            ])
          : await reading;
        bytesIn += buffer.byteLength;
      } else {
        const declared = Number(response?.headers?.get?.("content-length"));
        if (Number.isFinite(declared) && declared >= 0) {
          bytesIn += declared;
        } else {
          unknownBytesIn += 1;
        }
      }
    } catch {
      unknownBytesIn += 1;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      countingBodies -= 1;
      emit();
      notify();
    }
  };

  const fetch = async (url: string | URL, init?: any) => {
    sawFetch = true;
    activeFetches += 1;
    const requestBytes = payloadBytes(init?.body);
    if (requestBytes === undefined) {
      bytesOutKnown = false;
    } else {
      let target = String(url);
      try {
        const parsed = new URL(target);
        target = `${parsed.pathname}${parsed.search}`;
      } catch {}
      bytesOut +=
        requestBytes + new TextEncoder().encode(target).byteLength;
    }
    emit();
    let response: any;
    try {
      response = await fetchFn(url, init);
    } catch (error) {
      if (isRateLimitSignal(error)) {
        sawRateLimit = true;
      }
      unknownBytesIn += 1;
      activeFetches -= 1;
      emit();
      notify();
      throw error;
    }
    if (response?.status === 429) {
      sawRateLimit = true;
    }
    void countBody(response, init?.signal);
    activeFetches -= 1;
    emit();
    notify();
    return response;
  };

  const record = (bytes: { bytesIn?: number; bytesOut?: number }) => {
    sawFetch = true;
    if (bytes.bytesOut !== undefined && Number.isFinite(bytes.bytesOut)) {
      bytesOut += Math.max(0, bytes.bytesOut);
      if (bytes.bytesIn === undefined) pendingExternalBytesIn += 1;
    }
    if (bytes.bytesIn !== undefined && Number.isFinite(bytes.bytesIn)) {
      bytesIn += Math.max(0, bytes.bytesIn);
      if (bytes.bytesOut === undefined && pendingExternalBytesIn > 0) {
        pendingExternalBytesIn -= 1;
      }
    }
    emit();
  };

  return {
    fetch,
    record,
    snapshot: () => snapshot(),
    settled: async () => {
      while (activeFetches > 0 || countingBodies > 0) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    finish: (error?: unknown) => {
      state =
        sawRateLimit || isRateLimitSignal(error)
          ? "rate-limited"
          : error
            ? "error"
            : "ok";
      const metrics = snapshot(true);
      onUpdate?.(metrics);
      return metrics;
    },
  };
}
