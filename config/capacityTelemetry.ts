import {
  capacityPoolKey,
  CapacitySignal,
  CapacitySnapshot,
  resolveCapacity,
  resolveCapacityPools,
} from "../internal/subagents/capacityTelemetry";

import { readFileSync } from "fs";
import { dirname, join } from "path";

import { ContinueConfig, ILLM } from "..";
import { modelOrigin } from "./chatModelRouting";

/**
 * Backend capacity adapter (issue #21, M4.S1).
 *
 * Builds bounded capacity snapshots from existing model metadata and
 * explicit configuration only. Origin comes from the routing adapter
 * (SSH marker or API base host), never from a provider name table.
 * No telemetry is invented: without an explicit configured limit or
 * a supplied fresh signal, capacity stays one. Local hosts stay
 * serial unless an explicit override carries a measurement
 * reference. MCP tool servers resolve in their own pools.
 */

export interface CapacityAdapterOptions {
  explicitMaxWorkers?: number;
  signals?: CapacitySignal[];
  ollamaParallelSettings?: Record<
    string,
    { parallelSlots?: number } | number
  >;
  now?: number;
}

function validSlots(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 64
    ? value
    : undefined;
}

function readOllamaParallelSettings(): Record<string, unknown> {
  const dataDir =
    process.env.AKHO_DATA_DIR ||
    (process.env.CONTINUE_GLOBAL_DIR
      ? dirname(process.env.CONTINUE_GLOBAL_DIR)
      : undefined);
  if (!dataDir) return {};
  try {
    const parsed = JSON.parse(
      readFileSync(join(dataDir, "ollama-parallel.json"), "utf8"),
    );
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function capacitySnapshotForModel(
  llm: ILLM,
  config: ContinueConfig,
  options: CapacityAdapterOptions = {},
): CapacitySnapshot {
  const now = options.now ?? Date.now();
  let endpointHost: string | undefined;
  try {
    const rawEndpoint = llm.apiBase?.trim();
    const endpoint = rawEndpoint
      ? /^[a-z][a-z0-9+.-]*:\/\//i.test(rawEndpoint)
        ? rawEndpoint
        : `http://${rawEndpoint}`
      : undefined;
    endpointHost = endpoint
      ? new URL(endpoint).hostname
          .toLowerCase()
          .replace(/^\[(.*)\]$/, "$1")
          .replace(/\.$/, "")
      : undefined;
  } catch {
    endpointHost = undefined;
  }
  const policy = config.experimental?.workerCapacity ?? {};
  const origin = modelOrigin(llm);
  const deviceSlots = llm.routing?.devices?.map(
    (device) => validSlots(device.parallelSlots ?? device.capacity) ?? 0,
  );
  const routingSlots =
    validSlots(llm.routing?.parallelSlots) ??
    (deviceSlots?.length && deviceSlots.every((slots) => slots > 0)
      ? Math.min(64, deviceSlots.reduce((sum, slots) => sum + slots, 0))
      : undefined);
  const parallelSettings =
    llm.providerName === "ollama"
      ? (options.ollamaParallelSettings ?? readOllamaParallelSettings())
      : {};
  const scopeKeys = [
    origin === "local" ? "local" : undefined,
    origin === "ssh" ? llm.originName : undefined,
    origin === "remote" ? endpointHost : undefined,
    llm.apiBase?.trim().replace(/\/+$/, ""),
  ].filter((key): key is string => Boolean(key));
  const settingSlots = scopeKeys
    .map((key) => {
      const entry = parallelSettings[key] as
        | { parallelSlots?: number }
        | number
        | undefined;
      return validSlots(
        typeof entry === "number" ? entry : entry?.parallelSlots,
      );
    })
    .find((slots) => slots !== undefined);
  const measuredSlots =
    routingSlots !== undefined && settingSlots !== undefined
      ? Math.min(routingSlots, settingSlots)
      : (routingSlots ?? settingSlots);
  const measuredSource =
    routingSlots !== undefined && settingSlots !== undefined
      ? "config:model.routing.parallelSlots+ollama-parallel.json"
      : routingSlots !== undefined
        ? "config:model.routing.parallelSlots"
        : settingSlots !== undefined
          ? "config:ollama-parallel.json"
          : undefined;
  const ollamaKnownHost =
    llm.providerName === "ollama" &&
    (origin === "local" || origin === "ssh" || origin === "remote");
  const ollamaDefaultSlots =
    ollamaKnownHost &&
    measuredSlots === undefined &&
    policy.providerConcurrencyLimit === undefined &&
    policy.localConcurrencyOverride === undefined
      ? 1
      : undefined;
  const limitCandidates = [
    policy.providerConcurrencyLimit,
    measuredSlots,
    options.explicitMaxWorkers,
    ollamaDefaultSlots,
  ].filter((value): value is number => value !== undefined);
  const configuredLimit = limitCandidates.length
    ? Math.min(...limitCandidates)
    : undefined;
  const localOverrideCandidates = [
    policy.localConcurrencyOverride,
    measuredSlots,
  ].filter((value): value is number => value !== undefined);
  const localOverride = localOverrideCandidates.length
    ? Math.min(...localOverrideCandidates)
    : undefined;
  const base: CapacitySignal = {
    kind: "model-host",
    origin,
    providerId: llm.providerName,
    resourceId:
      origin === "local"
        ? "local-host"
        : origin === "ssh"
          ? (llm.originName ?? "ssh-host")
          : origin === "remote"
            ? endpointHost
            : llm.providerName,
    modelId: llm.model,
    observedAt: new Date(now).toISOString(),
    source:
      measuredSource ??
      (policy.providerConcurrencyLimit !== undefined ||
      policy.localConcurrencyOverride !== undefined
        ? "config:experimental.workerCapacity"
        : ollamaDefaultSlots !== undefined
          ? "discovery:ollama-parallel-default"
          : options.explicitMaxWorkers !== undefined
            ? "config:experimental.subagentsMaxWorkers"
            : origin === "local"
              ? "config:experimental.workerCapacity"
              : "config:none"),
    providerLimit: origin === "local" ? undefined : configuredLimit,
    hostConcurrency: origin === "local" ? undefined : measuredSlots,
    explicitConcurrencyOverride:
      origin === "local" ? localOverride : undefined,
    overrideMeasurementRef:
      origin === "local"
        ? (policy.localOverrideMeasurementRef ?? measuredSource)
        : undefined,
  };
  const poolKey = capacityPoolKey(base);
  const supplied = (options.signals ?? []).filter(
    (signal) =>
      signal.kind === "model-host" && capacityPoolKey(signal) === poolKey,
  );
  if (supplied.length === 0) {
    return resolveCapacity(base, {
      now,
      maxAgeMs: policy.maxTelemetryAgeMs,
    });
  }
  // Supplied fresh telemetry supersedes the configured default for
  // this pool. Disagreeing supplied signals still resolve to one.
  return resolveCapacityPools(supplied, {
    now,
    maxAgeMs: policy.maxTelemetryAgeMs,
  })[0];
}

/** MCP tool-server capacity, independent from model-host pools. */
export function mcpCapacitySnapshots(
  serverIds: string[],
  config: ContinueConfig,
  options: CapacityAdapterOptions = {},
): CapacitySnapshot[] {
  const now = options.now ?? Date.now();
  const policy = config.experimental?.workerCapacity ?? {};
  const configured: CapacitySignal[] = serverIds.map((serverId) => ({
    kind: "mcp-tool-server",
    resourceId: serverId,
    observedAt: new Date(now).toISOString(),
    source:
      policy.mcpConcurrencyLimit !== undefined
        ? "config:experimental.workerCapacity.mcpConcurrencyLimit"
        : "config:none",
    hostConcurrency: policy.mcpConcurrencyLimit,
  }));
  const supplied = (options.signals ?? []).filter(
    (signal) => signal.kind === "mcp-tool-server",
  );
  const suppliedPools = new Set(supplied.map(capacityPoolKey));
  return resolveCapacityPools(
    [
      ...configured.filter(
        (signal) => !suppliedPools.has(capacityPoolKey(signal)),
      ),
      ...supplied,
    ],
    { now, maxAgeMs: policy.maxTelemetryAgeMs },
  );
}
