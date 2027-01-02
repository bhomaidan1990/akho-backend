import * as fs from "node:fs";
import { globalAdmissionManager, ReservationManager } from "./admission";
import { measuredContextSlots } from "./workerResult";
import { stableRecordKey } from "../llm/modelSelection";

export type InferenceEndpointKind =
  "llamarack" | "llama.cpp" | "ollama" | "cloud" | "local-swarm" | "other";
export interface InferenceDevice {
  id: string;
  resourceId?: string;
  index?: number;
  name?: string;
  connected?: boolean;
  healthy?: boolean;
  capacity?: number;
  parallelSlots?: number;
  active: number;
  queueDepth?: number;
  latencyMs?: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  observedAt?: number;
  lastHeartbeat?: number;
}
export interface InferenceModel {
  id: string;
  identityId?: string;
  displayName?: string;
  selectionId?: string;
  instanceId?: string;
  contextTokens?: number;
  capabilities?: string[];
  trainedContextTokens?: number;
  loadedContextTokens?: number;
  configuredContextTokens?: number;
  effectiveContextTokens?: number;
  deviceIds?: string[];
  parallelSlots?: number;
  active?: number;
  idleSince?: number;
  vramPerSlotMiB?: number;
  contextPerSlot?: number;
  modelWeightsMiB?: number;
  kvCacheBytesPerToken?: number;
  qualification?: "qualified" | "unqualified" | "unknown";
  supervisedOnly?: boolean;
  qualificationExpiresAt?: number;
  qualificationScore?: number;
  qualificationRepeats?: number;
}
export interface InferenceProvenance {
  endpointId: string;
  deviceId?: string;
  instanceId?: string;
  modelId: string;
  selectionId?: string;
  stableId?: string;
}
export interface InferenceEndpoint {
  id: string;
  kind: InferenceEndpointKind;
  connected: boolean;
  healthy: boolean;
  models: InferenceModel[];
  capacity?: number;
  active: number;
  queueDepth?: number;
  latencyMs?: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  observedAt: number;
  lastHeartbeat?: number;
  source?: string;
  sources?: string[];
  identityConflict?: boolean;
  providerId?: string;
  origin?: string;
  devices?: InferenceDevice[];
}
export interface InferenceRouteRequest {
  modelId?: string;
  selectionId?: string;
  capability?: string;
  minContextTokens?: number;
  minVramFreeMiB?: number;
  contextTokens?: number;
  vramMiB?: number;
  fairnessKey?: string;
  kind?: InferenceEndpointKind;
  deviceId?: string;
  endpointId?: string;
  instanceId?: string;
  allowLegacyFallback?: boolean;
  allowUnknownQualification?: boolean;
  explicitQualificationOverride?: boolean;
  selectionOnly?: boolean;
  affinityDeviceId?: string;
  sessionId?: string;
  wait?: boolean;
  queueTimeoutMs?: number;
  affinityTtlMs?: number;
  scratch?: Record<string, string>;
  excludeRoutes?: string[];
  expireAffinityOnFailure?: boolean;
  routeHealthy?: boolean;
  priority: "interactive" | "background";
  idempotent: boolean;
  submitted?: boolean;
  uncertain?: boolean;
}
export interface InferenceRoute {
  endpoint: InferenceEndpoint;
  model: InferenceModel;
  device?: InferenceDevice;
  instanceId?: string;
  provenance: InferenceProvenance;
  effectiveCapacity?: number;
  instanceCapacity?: number;
  score: number;
  reason: string;
}
const enc = (value: string | undefined) => encodeURIComponent(value ?? "");
export function routeKeyParts(
  endpointId: string,
  deviceId?: string,
  instanceId?: string,
  modelId?: string,
): string {
  return `route:${enc(endpointId)}/${enc(deviceId)}/${enc(instanceId)}/${enc(instanceId ? undefined : modelId)}`;
}
export function routeKey(
  route: Pick<InferenceRoute, "endpoint" | "device" | "model" | "instanceId">,
): string {
  return routeKeyParts(
    route.endpoint.id,
    route.device?.id,
    route.instanceId ?? route.model.instanceId,
    route.model.id,
  );
}
const LOCAL_KINDS = new Set<InferenceEndpointKind>([
  "llamarack",
  "llama.cpp",
  "ollama",
  "local-swarm",
]);
export function endpointKindRank(kind: InferenceEndpointKind): number {
  return kind === "llamarack" || kind === "llama.cpp" || kind === "local-swarm"
    ? 0
    : kind === "ollama"
      ? 2
      : kind === "cloud"
        ? 3
        : 1;
}
const validCapacity = (value: number | undefined) =>
  value !== undefined && Number.isInteger(value) && value >= 1 && value <= 64
    ? value
    : undefined;
export function routePools(
  route: InferenceRoute,
): Array<{ poolKey: string; capacity: number }> {
  const instanceCapacity = route.instanceCapacity ?? route.model.parallelSlots;
  const pools = [
    ...(validCapacity(route.endpoint.capacity)
      ? [
          {
            poolKey: `inference-endpoint:${enc(route.endpoint.id)}`,
            capacity: route.endpoint.capacity!,
          },
        ]
      : []),
    ...(route.device && validCapacity(route.device.capacity)
      ? [
          {
            poolKey: route.device.resourceId
              ? `inference-device-resource:${enc(route.device.resourceId)}`
              : `inference-device:${enc(route.endpoint.id)}:${enc(route.device.id)}`,
            capacity: route.device.capacity!,
          },
        ]
      : []),
    ...(validCapacity(instanceCapacity)
      ? [
          {
            poolKey: `inference-instance:${routeKey(route)}`,
            capacity: instanceCapacity!,
          },
        ]
      : []),
  ];
  if (!pools.length && LOCAL_KINDS.has(route.endpoint.kind)) {
    pools.push({
      poolKey: `inference-endpoint:${enc(route.endpoint.id)}`,
      capacity: 1,
    });
  }
  return pools;
}
const MAX_AGE_MS = 60_000;
const bounded = (value: number | undefined, fallback: number) =>
  Number.isFinite(value)
    ? Math.max(0, Math.min(64, Math.floor(value!)))
    : fallback;
function valid(e: InferenceEndpoint, now: number): boolean {
  return (
    !!e.id &&
    e.connected &&
    e.healthy &&
    Number.isFinite(e.observedAt) &&
    (e.lastHeartbeat === undefined || Number.isFinite(e.lastHeartbeat)) &&
    now - (e.lastHeartbeat ?? e.observedAt) <= MAX_AGE_MS &&
    now >= (e.lastHeartbeat ?? e.observedAt) &&
    now >= e.observedAt &&
    !e.identityConflict &&
    (e.capacity === undefined || validCapacity(e.capacity) !== undefined) &&
    e.active >= 0
  );
}
function normalizeDevice(
  device: InferenceDevice,
  endpoint: InferenceEndpoint,
): InferenceDevice {
  const invalidCapacity =
    (device.capacity !== undefined &&
      validCapacity(device.capacity) === undefined) ||
    (device.parallelSlots !== undefined &&
      validCapacity(device.parallelSlots) === undefined);
  return {
    ...device,
    connected: device.connected ?? endpoint.connected,
    healthy: invalidCapacity ? false : (device.healthy ?? endpoint.healthy),
    capacity: validCapacity(device.capacity ?? device.parallelSlots),
    parallelSlots: validCapacity(device.parallelSlots ?? device.capacity),
    active: bounded(device.active, 0),
    queueDepth: bounded(device.queueDepth, 0),
    observedAt: Number.isFinite(device.observedAt) ? device.observedAt : endpoint.observedAt,
    lastHeartbeat: Number.isFinite(device.lastHeartbeat) ? device.lastHeartbeat : endpoint.lastHeartbeat,
    vramFreeMiB: Number.isFinite(device.vramFreeMiB) ? device.vramFreeMiB : undefined,
    vramTotalMiB: Number.isFinite(device.vramTotalMiB) ? device.vramTotalMiB : undefined,
  };
}
function cloneEndpoint(e: InferenceEndpoint): InferenceEndpoint {
  return {
    ...e,
    models: e.models.map((m) => ({
      ...m,
      deviceIds: m.deviceIds ? [...m.deviceIds] : undefined,
    })),
    devices: e.devices?.map((d) => ({ ...d })),
  };
}

export class MultiMachineInferenceRegistry {
  private endpoints = new Map<string, InferenceEndpoint>();
  private served = new Map<string, number>();
  private lastRoutes: Array<{
    endpointId: string;
    deviceId?: string;
    instanceId?: string;
    modelId: string;
    stableId?: string;
    reason: string;
    at: number;
  }> = [];
  private listeners = new Set<() => void>();
  private allowUnknownDefault = false;
  private qualificationArtifact: unknown;
  private qualificationConfigured = false;
  setAllowUnknownQualification(value: boolean): void { this.allowUnknownDefault = value === true; }
  setQualificationArtifact(artifact: unknown): void { this.qualificationArtifact = artifact; this.qualificationConfigured = artifact !== undefined; }
  qualificationRecordFor(instanceId: string | undefined, modelId: string, now = Date.now()): QualificationRecord | undefined {
    const records = parseQualificationArtifact(this.qualificationArtifact, now);
    return (instanceId ? records.get(`instance:${instanceId}`) : undefined) ?? records.get(`model:${modelId}`);
  }
  private activity = new Map<string, { observed: number; local: number }>();
  private modelActivityAliases = new Map<string, string>();
  private activityFor(key: string): { observed: number; local: number } {
    const entry = this.activity.get(key) ?? { observed: 0, local: 0 };
    this.activity.set(key, entry);
    return entry;
  }
  private endpointActivityKey(endpointId: string): string {
    return `endpoint:${enc(endpointId)}`;
  }
  private deviceActivityKey(endpointId: string, deviceId: string): string {
    return `device:${enc(endpointId)}/${enc(deviceId)}`;
  }
  private modelActivityKey(
    endpointId: string,
    instanceId: string | undefined,
    modelId: string,
  ): string {
    if (instanceId) return stableRecordKey(endpointId, instanceId);
    return `model:${enc(endpointId)}/${enc(instanceId)}/${enc(modelId)}`;
  }
  private clearObserved(endpointId: string, keep = new Set<string>()): void {
    const prefixes = [
      `device:${enc(endpointId)}/`,
      `model:${enc(endpointId)}/`,
      `model:v2:${enc(endpointId)}:`,
    ];
    for (const [key, entry] of this.activity) {
      if (
        (key === this.endpointActivityKey(endpointId) ||
          prefixes.some((prefix) => key.startsWith(prefix))) &&
        !keep.has(key)
      )
        entry.observed = 0;
    }
  }
  private reconcileActivity(endpoint: InferenceEndpoint): void {
    if (!endpoint.connected) {
      endpoint.active = 0;
      for (const device of endpoint.devices ?? []) device.active = 0;
      return;
    }
    const modelActive = new Map<string, number>();
    for (const model of endpoint.models) {
      const key = this.modelActivityKey(
        endpoint.id,
        model.instanceId,
        model.id,
      );
      const entry = this.activityFor(key);
      model.active = bounded(Math.max(entry.observed, entry.local), 0);
      if (model.active > 0) model.idleSince = undefined;
      else if (model.idleSince === undefined)
        model.idleSince = endpoint.observedAt;
      modelActive.set(key, Math.max(modelActive.get(key) ?? 0, model.active));
    }
    for (const device of endpoint.devices ?? []) {
      const entry = this.activityFor(
        this.deviceActivityKey(endpoint.id, device.id),
      );
      const placed = new Map<string, number>();
      for (const model of endpoint.models) {
        const placement = model.deviceIds?.length
          ? model.deviceIds
          : endpoint.devices?.length === 1
            ? [endpoint.devices[0].id]
            : [];
        if (placement.length === 1 && placement[0] === device.id) {
          const key = this.modelActivityKey(
            endpoint.id,
            model.instanceId,
            model.id,
          );
          placed.set(key, Math.max(placed.get(key) ?? 0, model.active ?? 0));
        }
      }
      const derived = [...placed.values()].reduce(
        (sum, active) => sum + active,
        0,
      );
      device.active = bounded(
        Math.max(entry.observed, entry.local, derived),
        0,
      );
    }
    const entry = this.activityFor(this.endpointActivityKey(endpoint.id));
    const deviceByResource = new Map<string, number>();
    for (const device of endpoint.devices ?? []) {
      const resource = device.resourceId ?? device.id;
      deviceByResource.set(
        resource,
        Math.max(deviceByResource.get(resource) ?? 0, device.active),
      );
    }
    const deviceActive = [...deviceByResource.values()].reduce(
      (sum, active) => sum + active,
      0,
    );
    const modelsActive = [...modelActive.values()].reduce(
      (sum, active) => sum + active,
      0,
    );
    endpoint.active = bounded(
      Math.max(entry.observed, entry.local, deviceActive, modelsActive),
      0,
    );
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        /* waiter must not break registry */
      }
    }
  }
  recordServed(fairnessKey?: string): void {
    if (fairnessKey)
      this.served.set(fairnessKey, (this.served.get(fairnessKey) ?? 0) + 1);
  }
  servedCount(fairnessKey?: string): number {
    return fairnessKey ? (this.served.get(fairnessKey) ?? 0) : 0;
  }

  private drains: Array<{
    endpointId: string;
    deviceId?: string;
    instanceId?: string;
    modelId?: string;
  }> = [];
  beginDrain(target: {
    endpointId: string;
    deviceId?: string;
    instanceId?: string;
    modelId?: string;
  }): () => void {
    this.drains.push(target);
    this.notify();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.drains = this.drains.filter((d) => d !== target);
      this.notify();
    };
  }
  private draining(
    endpointId: string,
    deviceId?: string,
    instanceId?: string,
    modelId?: string,
  ): boolean {
    return this.drains.some(
      (d) =>
        d.endpointId === endpointId &&
        (d.deviceId === undefined || d.deviceId === deviceId) &&
        (d.instanceId === undefined || d.instanceId === instanceId) &&
        (d.instanceId !== undefined && d.instanceId === instanceId
          ? true
          : d.modelId === undefined || d.modelId === modelId),
    );
  }
  private recordObserved(
    endpoint: InferenceEndpoint,
    devices: InferenceDevice[],
    models: InferenceModel[],
    connected: boolean,
  ): void {
    if (!connected) {
      this.clearObserved(endpoint.id);
      return;
    }
    const keep = new Set<string>([this.endpointActivityKey(endpoint.id)]);
    this.activityFor(this.endpointActivityKey(endpoint.id)).observed = bounded(
      endpoint.active,
      0,
    );
    for (const device of devices) {
      const key = this.deviceActivityKey(endpoint.id, device.id);
      keep.add(key);
      this.activityFor(key).observed = bounded(device.active, 0);
    }
    const observedModels = new Set<string>();
    for (const model of models) {
      const key = this.modelActivityKey(
        endpoint.id,
        model.instanceId,
        model.id,
      );
      keep.add(key);
      const entry = this.activityFor(key);
      entry.observed = observedModels.has(key)
        ? Math.max(entry.observed, bounded(model.active, 0))
        : bounded(model.active, 0);
      observedModels.add(key);
      if (model.instanceId) {
        const aliasKey = this.modelActivityKey(
          endpoint.id,
          undefined,
          model.id,
        );
        const alias = this.activity.get(aliasKey);
        if (alias && alias.local > 0) {
          entry.local += alias.local;
          alias.local = 0;
          this.modelActivityAliases.set(aliasKey, key);
        }
      }
    }
    this.clearObserved(endpoint.id, keep);
  }
  upsert(endpoint: InferenceEndpoint): void {
    const prior = this.endpoints.get(endpoint.id);
    const priorSources =
      prior?.sources ?? (prior?.source ? [prior.source] : []);
    if (
      prior &&
      endpoint.source &&
      priorSources.length &&
      !priorSources.includes(endpoint.source)
    ) {
      this.clearObserved(endpoint.id);
      this.endpoints.set(endpoint.id, {
        ...prior,
        connected: false,
        healthy: false,
        models: [],
        devices: [],
        active: 0,
        queueDepth: 0,
        observedAt: endpoint.observedAt,
        identityConflict: true,
        sources: [...priorSources, endpoint.source],
      });
      this.notify();
      return;
    }
    if (prior?.identityConflict) {
      this.notify();
      return;
    }
    const deviceIds = (endpoint.devices ?? []).map((d) => d.id);
    const selectionIds = endpoint.models
      .map((m) => m.selectionId)
      .filter((id): id is string => !!id);
    const duplicateIdentity =
      !endpoint.id ||
      new Set(deviceIds).size !== deviceIds.length ||
      new Set(selectionIds).size !== selectionIds.length;
    const devices = duplicateIdentity
      ? []
      : endpoint.devices?.map((d) => {
          const normalized = normalizeDevice(d, endpoint);
          return endpoint.connected && !duplicateIdentity
            ? normalized
            : {
                ...normalized,
                connected: false,
                healthy: false,
                active: 0,
                queueDepth: 0,
              };
        });
    const priorModelKey = (m: InferenceModel) =>
      m.instanceId
        ? stableRecordKey(endpoint.id, m.instanceId)
        : `${enc(m.instanceId)}/${enc(m.id)}/${enc(m.selectionId)}`;
    const priorModels = new Map(
      (prior?.models ?? []).map((m) => [priorModelKey(m), m]),
    );
    const deviceCapacity =
      devices?.length && devices.every((d) => d.capacity !== undefined)
        ? devices.reduce((sum, d) => sum + (d.capacity ?? 0), 0)
        : undefined;
    const invalidEndpointCapacity =
      endpoint.capacity !== undefined &&
      validCapacity(endpoint.capacity) === undefined;
    const connected = endpoint.connected && !duplicateIdentity;
    const models = connected
      ? endpoint.models
          .filter(
            (m) =>
              !!m.id &&
              (m.parallelSlots === undefined ||
                validCapacity(m.parallelSlots) !== undefined),
          )
          .map((m) => ({
            ...m,
            qualification: (["qualified", "unqualified", "unknown"] as const).includes(m.qualification as never) ? m.qualification : "unknown" as const,
            supervisedOnly: m.supervisedOnly === true,
            qualificationExpiresAt: Number.isFinite(m.qualificationExpiresAt) ? m.qualificationExpiresAt : undefined,
            deviceIds: m.deviceIds ? [...new Set(m.deviceIds)] : undefined,
            active: bounded(m.active, 0),
            idleSince:
              m.idleSince ??
              priorModels.get(priorModelKey(m))?.idleSince,
          }))
      : [];
    this.recordObserved(endpoint, devices ?? [], models, connected);
    const stored: InferenceEndpoint = {
      ...endpoint,
      connected,
      healthy:
        endpoint.healthy && !duplicateIdentity && !invalidEndpointCapacity,
      identityConflict: duplicateIdentity || undefined,
      sources: endpoint.source
        ? [endpoint.source]
        : priorSources.length
          ? priorSources
          : undefined,
      models,
      devices,
      capacity: validCapacity(endpoint.capacity) ?? deviceCapacity,
      active: 0,
      queueDepth: connected ? bounded(endpoint.queueDepth, 0) : 0,
      latencyMs: endpoint.latencyMs ?? prior?.latencyMs,
      vramFreeMiB:
        endpoint.vramFreeMiB ??
        (devices?.length && devices.every((d) => d.vramFreeMiB !== undefined)
          ? devices.reduce((sum, d) => sum + (d.vramFreeMiB ?? 0), 0)
          : undefined),
      vramTotalMiB:
        endpoint.vramTotalMiB ??
        (devices?.length && devices.every((d) => d.vramTotalMiB !== undefined)
          ? devices.reduce((sum, d) => sum + (d.vramTotalMiB ?? 0), 0)
          : undefined),
    };
    this.reconcileActivity(stored);
    this.endpoints.set(endpoint.id, stored);
    this.notify();
  }
  replaceSource(source: string, endpoints: InferenceEndpoint[]): void {
    const counts = new Map<string, number>();
    for (const endpoint of endpoints)
      counts.set(endpoint.id, (counts.get(endpoint.id) ?? 0) + 1);
    const duplicates = new Set(
      [...counts].filter(([, count]) => count > 1).map(([id]) => id),
    );
    const keep = new Set(
      endpoints.map((e) => e.id).filter((id) => !duplicates.has(id)),
    );
    for (const endpoint of [...this.endpoints.values()]) {
      if (duplicates.has(endpoint.id)) {
        this.disconnect(endpoint.id);
        continue;
      }
      if (
        endpoint.identityConflict &&
        endpoint.sources?.includes(source) &&
        !keep.has(endpoint.id)
      ) {
        const sources = endpoint.sources.filter((item) => item !== source);
        this.clearObserved(endpoint.id);
        this.endpoints.set(endpoint.id, {
          ...endpoint,
          sources,
          source: sources[0],
          identityConflict: sources.length > 1 || undefined,
          connected: false,
          healthy: false,
          models: [],
          devices: [],
          active: 0,
        });
        this.notify();
      } else if (endpoint.source === source && !keep.has(endpoint.id))
        this.disconnect(endpoint.id);
    }
    for (const endpoint of endpoints) {
      if (!duplicates.has(endpoint.id)) this.upsert({ ...endpoint, source });
    }
  }
  touch(id: string, now = Date.now()): void {
    const endpoint = this.endpoints.get(id);
    if (!endpoint || !valid(endpoint, now)) return;
    endpoint.observedAt = now;
    endpoint.lastHeartbeat = now;
    for (const device of endpoint.devices ?? []) {
      if (
        device.observedAt !== undefined &&
        now - device.observedAt <= MAX_AGE_MS &&
        now >= device.observedAt
      ) {
        device.observedAt = now;
        device.lastHeartbeat = now;
      }
    }
    this.notify();
  }
  disconnect(id: string): void {
    const e = this.endpoints.get(id);
    this.clearObserved(id);
    if (e)
      this.endpoints.set(id, {
        ...e,
        connected: false,
        healthy: false,
        models: [],
        active: 0,
        queueDepth: 0,
        devices: e.devices?.map((d) => ({
          ...d,
          connected: false,
          healthy: false,
          active: 0,
          queueDepth: 0,
        })),
      });
    this.notify();
  }
  remove(id: string): void {
    this.clearObserved(id);
    this.endpoints.delete(id);
    this.notify();
  }
  clear(): void {
    this.endpoints.clear();
    this.activity.clear();
    this.modelActivityAliases.clear();
    this.lastRoutes = [];
    this.served.clear();
    this.drains = [];
    this.notify();
  }
  list(now = Date.now()): InferenceEndpoint[] {
    return [...this.endpoints.values()]
      .filter((e) => valid(e, now))
      .map(cloneEndpoint);
  }
  models(
    now = Date.now(),
  ): Array<{ endpointId: string; model: InferenceModel }> {
    return this.list(now).flatMap((e) =>
      e.models.map((model) => ({ endpointId: e.id, model })),
    );
  }
  endpointForSelection(
    selectionId: string,
    now = Date.now(),
  ): InferenceEndpoint | undefined {
    return this.list(now).find((e) =>
      e.models.some((m) => m.selectionId === selectionId),
    );
  }
  snapshot(now = Date.now()) {
    return {
      endpoints: [...this.endpoints.values()].map((e) => ({
        id: e.id,
        kind: e.kind,
        providerId: e.providerId,
        origin: e.origin,
        connected: e.connected,
        healthy: e.healthy,
        fresh: valid(e, now),
        identityConflict: e.identityConflict,
        capacity: e.capacity,
        active: e.active,
        queueDepth: e.queueDepth ?? 0,
        latencyMs: e.latencyMs,
        vramFreeMiB: e.vramFreeMiB,
        vramTotalMiB: e.vramTotalMiB,
        observedAt: e.observedAt,
        lastHeartbeat: e.lastHeartbeat,
        models: e.models.map((m) => ({
          id: m.id,
          selectionId: m.selectionId,
          instanceId: m.instanceId,
          contextTokens: m.contextTokens,
          trainedContextTokens: m.trainedContextTokens,
          loadedContextTokens: m.loadedContextTokens,
          configuredContextTokens: m.configuredContextTokens,
          effectiveContextTokens: m.effectiveContextTokens,
          contextPerSlot: m.contextPerSlot,
          vramPerSlotMiB: m.vramPerSlotMiB,
          modelWeightsMiB: m.modelWeightsMiB,
          kvCacheBytesPerToken: m.kvCacheBytesPerToken,
          deviceIds: m.deviceIds,
          parallelSlots: m.parallelSlots,
          qualification: m.qualification ?? "unknown",
          supervisedOnly: m.supervisedOnly ?? false,
          qualificationExpiresAt: m.qualificationExpiresAt,
          qualificationScore: m.qualificationScore,
          qualificationRepeats: m.qualificationRepeats,
          identityId: m.identityId,
          active: m.active ?? 0,
        })),
        devices: (e.devices ?? []).map((d) => normalizeDevice(d, e)),
      })),
      lastRoutes: [...this.lastRoutes],
    };
  }
  private modelActivityKeyFor(
    endpointId: string,
    modelId: string,
    instanceId?: string,
  ): string {
    if (instanceId)
      return this.modelActivityKey(endpointId, instanceId, modelId);
    const alias = this.modelActivityAliases.get(
      this.modelActivityKey(endpointId, undefined, modelId),
    );
    if (alias) return alias;
    const model = this.endpoints
      .get(endpointId)
      ?.models.find((item) => item.id === modelId);
    return this.modelActivityKey(endpointId, model?.instanceId, modelId);
  }
  recordStart(
    endpointId: string,
    deviceId?: string,
    modelId?: string,
    instanceId?: string,
    now = Date.now(),
  ): void {
    this.activityFor(this.endpointActivityKey(endpointId)).local++;
    if (deviceId)
      this.activityFor(this.deviceActivityKey(endpointId, deviceId)).local++;
    if (modelId)
      this.activityFor(
        this.modelActivityKeyFor(endpointId, modelId, instanceId),
      ).local++;
    const e = this.endpoints.get(endpointId);
    if (!e) return;
    e.observedAt = now;
    e.lastHeartbeat = now;
    const device = e.devices?.find((d) => d.id === deviceId);
    if (device) { device.observedAt = e.observedAt; device.lastHeartbeat = now; }
    this.reconcileActivity(e);
  }
  recordEnd(
    endpointId: string,
    latencyMs: number,
    healthy = true,
    deviceId?: string,
    modelId?: string,
    instanceId?: string,
    now = Date.now(),
  ): void {
    const endpointActivity = this.activityFor(
      this.endpointActivityKey(endpointId),
    );
    endpointActivity.local = Math.max(0, endpointActivity.local - 1);
    if (deviceId) {
      const deviceActivity = this.activityFor(
        this.deviceActivityKey(endpointId, deviceId),
      );
      deviceActivity.local = Math.max(0, deviceActivity.local - 1);
    }
    if (modelId) {
      const modelActivity = this.activityFor(
        this.modelActivityKeyFor(endpointId, modelId, instanceId),
      );
      modelActivity.local = Math.max(0, modelActivity.local - 1);
    }
    const e = this.endpoints.get(endpointId);
    if (!e) return;
    e.latencyMs = Math.max(0, latencyMs);
    if (e.connected) {
      e.healthy = healthy;
      e.observedAt = now;
      e.lastHeartbeat = now;
    }
    const device = e.devices?.find((d) => d.id === deviceId);
    if (device) {
      device.latencyMs = e.latencyMs;
      if (e.connected) {
        device.healthy = healthy;
        device.observedAt = e.observedAt;
        device.lastHeartbeat = now;
      }
    }
    this.reconcileActivity(e);
    this.notify();
  }
  canUnload(target: {
    endpointId: string;
    deviceId?: string;
    instanceId?: string;
    modelId?: string;
  }): { allowed: boolean; reason: string } {
    const e = this.endpoints.get(target.endpointId);
    if (!e || !e.connected)
      return {
        allowed: false,
        reason: "endpoint unknown or disconnected, unload refused",
      };
    const device = target.deviceId
      ? e.devices?.find((d) => d.id === target.deviceId)
      : undefined;
    if (target.deviceId && !device)
      return { allowed: false, reason: "device unknown, unload refused" };
    const model = e.models.find(
      (m) =>
        (target.modelId ? m.id === target.modelId : true) &&
        (target.instanceId ? m.instanceId === target.instanceId : true),
    );
    if ((target.modelId || target.instanceId) && !model)
      return { allowed: false, reason: "instance unknown, unload refused" };
    if ((model?.active ?? 0) > 0)
      return {
        allowed: false,
        reason: `instance active ${model!.active}, unload refused`,
      };
    if (!target.modelId && !target.instanceId && device && device.active > 0)
      return {
        allowed: false,
        reason: `device active ${device.active}, unload refused`,
      };
    if (
      !target.modelId &&
      !target.instanceId &&
      !target.deviceId &&
      e.active > 0
    )
      return {
        allowed: false,
        reason: `endpoint active ${e.active}, unload refused`,
      };
    return { allowed: true, reason: "idle, unload allowed" };
  }
  evictionCandidates(
    now = Date.now(),
  ): Array<{
    endpointId: string;
    deviceId?: string;
    instanceId?: string;
    modelId: string;
    idleSince: number;
  }> {
    return this.list(now)
      .flatMap((e) =>
        e.models
          .filter((m) => (m.active ?? 0) === 0 && m.idleSince !== undefined)
          .map((m) => ({
            endpointId: e.id,
            deviceId: m.deviceIds?.[0],
            instanceId: m.instanceId,
            modelId: m.id,
            idleSince: m.idleSince!,
          })),
      )
      .sort((a, b) => a.idleSince - b.idleSince);
  }
  legacyFallbackBlocked(
    request: InferenceRouteRequest,
    now = Date.now(),
  ): boolean {
    if (
      request.allowLegacyFallback ||
      request.kind === "ollama" ||
      request.endpointId ||
      request.selectionId
    )
      return false;
    const all = [...this.endpoints.values()];
    const preferred = all.filter((e) => endpointKindRank(e.kind) === 0);
    if (!preferred.length || preferred.some((e) => valid(e, now))) return false;
    return all.some((e) => e.kind === "ollama" && valid(e, now));
  }
  route(
    request: InferenceRouteRequest,
    now = Date.now(),
    exclude = new Set<string>(),
    explicitChoiceOverride?: boolean,
  ): InferenceRoute | undefined {
    const routes: InferenceRoute[] = [];
    const preferredPresent = [...this.endpoints.values()].some(
      (e) => endpointKindRank(e.kind) === 0,
    );
    const explicitLegacy =
      request.kind === "ollama" ||
      !!request.endpointId ||
      !!request.selectionId;
    for (const endpoint of this.list(now)) {
      if (
        endpoint.kind === "ollama" &&
        preferredPresent &&
        !request.allowLegacyFallback &&
        !explicitLegacy
      )
        continue;
      if (
        exclude.has(endpoint.id) ||
        (request.endpointId && endpoint.id !== request.endpointId) ||
        (request.kind && endpoint.kind !== request.kind)
      )
        continue;
      for (const model of endpoint.models) {
        if (request.modelId && model.id !== request.modelId) continue;
        if (request.selectionId && model.selectionId !== request.selectionId)
          continue;
        if (request.instanceId && model.instanceId !== request.instanceId)
          continue;
        if (
          request.capability &&
          !(model.capabilities ?? []).includes(request.capability)
        )
          continue;
        const explicitChoice =
          explicitChoiceOverride ?? request.explicitQualificationOverride === true;
        const qualification = model.qualification ?? "unknown";
        const qualificationExpired =
          qualification === "qualified" &&
          (model.qualificationExpiresAt === undefined || model.qualificationExpiresAt <= now);
        if (
          request.priority === "background" &&
          !explicitChoice &&
          (model.supervisedOnly ||
            qualification === "unqualified" ||
            qualificationExpired ||
            (qualification === "unknown" &&
              this.qualificationConfigured &&
              endpoint.kind !== "cloud" &&
              !(request.allowUnknownQualification ?? this.allowUnknownDefault)))
        )
          continue;
        const fixedContext =
          endpointKindRank(endpoint.kind) === 0
            ? [model.loadedContextTokens, model.effectiveContextTokens]
            : [];
        const hardContextValues = [
          model.trainedContextTokens,
          model.configuredContextTokens,
          model.contextPerSlot,
          ...fixedContext,
        ].filter((value): value is number => value !== undefined && value > 0);
        const hardContext = hardContextValues.length
          ? Math.min(...hardContextValues)
          : model.contextTokens;
        if (
          request.minContextTokens !== undefined &&
          hardContext !== undefined &&
          hardContext < request.minContextTokens
        )
          continue;
        const placed = model.deviceIds?.length
          ? (endpoint.devices ?? []).filter((d) =>
              model.deviceIds!.includes(d.id),
            )
          : endpoint.devices;
        if (model.deviceIds?.length && !placed?.length) continue;
        const candidates: Array<InferenceDevice | undefined> = placed?.length
          ? placed
          : [undefined];
        for (const device of candidates) {
          if (device && (!device.connected || !device.healthy || now - (device.lastHeartbeat ?? device.observedAt ?? 0) > MAX_AGE_MS || now < (device.lastHeartbeat ?? device.observedAt ?? 0))) continue;
          if (request.deviceId && device?.id !== request.deviceId) continue;
          if (
            exclude.has(
              routeKeyParts(
                endpoint.id,
                device?.id,
                model.instanceId,
                model.id,
              ),
            )
          )
            continue;
          if (
            this.draining(endpoint.id, device?.id, model.instanceId, model.id)
          )
            continue;
          if (
            device &&
            (device.connected === false || device.healthy === false)
          )
            continue;
          const deviceHeartbeat = device?.lastHeartbeat ?? device?.observedAt;
          if (
            deviceHeartbeat !== undefined &&
            (!Number.isFinite(deviceHeartbeat) ||
              now - deviceHeartbeat > MAX_AGE_MS ||
              now < deviceHeartbeat)
          )
            continue;
          const free = device?.vramFreeMiB ?? endpoint.vramFreeMiB;
          const vramNeed =
            request.vramMiB ?? request.minVramFreeMiB ?? model.vramPerSlotMiB;
          if (vramNeed !== undefined && free !== undefined && free < vramNeed)
            continue;
          if (
            (request.minVramFreeMiB !== undefined ||
              request.vramMiB !== undefined) &&
            free === undefined
          )
            continue;
          const requestedContext = Math.max(
            request.contextTokens ?? 0,
            request.minContextTokens ?? 0,
          );
          const measured =
            requestedContext > 0
              ? measuredContextSlots({
                  requestedTokens: requestedContext,
                  vramFreeMiB: free,
                  vramTotalMiB: device?.vramTotalMiB ?? endpoint.vramTotalMiB,
                  modelWeightsMiB: model.modelWeightsMiB,
                  kvCacheBytesPerToken: model.kvCacheBytesPerToken,
                  vramPerSlotMiB: model.vramPerSlotMiB,
                  parallelSlots: model.parallelSlots,
                  activeSlots:
                    model.active ?? device?.active ?? endpoint.active,
                })
              : undefined;
          const contextCapacity =
            model.contextPerSlot && requestedContext
              ? Math.floor(model.contextPerSlot / requestedContext) || undefined
              : undefined;
          const instanceCapacities = [
            validCapacity(model.parallelSlots),
            contextCapacity,
            measured?.measuredSlots,
          ].filter((v): v is number => v !== undefined && v > 0);
          const instanceCapacity = instanceCapacities.length
            ? Math.min(...instanceCapacities)
            : undefined;
          const scopes: Array<[number, number | undefined]> = [
            [endpoint.active, validCapacity(endpoint.capacity)],
            [device?.active ?? 0, validCapacity(device?.capacity)],
            [model.active ?? 0, instanceCapacity],
          ];
          if (
            !request.selectionOnly &&
            scopes.some(
              ([active, capacity]) =>
                capacity !== undefined && active >= capacity,
            )
          )
            continue;
          if (
            !request.selectionOnly &&
            !scopes.some(([, capacity]) => capacity !== undefined) &&
            LOCAL_KINDS.has(endpoint.kind) &&
            endpoint.active >= 1
          )
            continue;
          const capacities = scopes
            .map(([, capacity]) => capacity)
            .filter((v): v is number => v !== undefined && v > 0);
          const effectiveCapacity = capacities.length
            ? Math.min(...capacities)
            : LOCAL_KINDS.has(endpoint.kind)
              ? 1
              : undefined;
          const queue = device?.queueDepth ?? endpoint.queueDepth ?? 0;
          const latency = device?.latencyMs ?? endpoint.latencyMs ?? 1000;
          const load = capacities.length
            ? Math.max(
                ...scopes
                  .filter(([, scopeCapacity]) => scopeCapacity !== undefined)
                  .map(([active, scopeCapacity]) => active / scopeCapacity!),
              )
            : LOCAL_KINDS.has(endpoint.kind)
              ? endpoint.active
              : 0.5;
          const fairness = this.servedCount(request.fairnessKey) * 5;
          const contextBonus =
            Math.min(model.contextTokens ?? 0, 131072) / 131072;
          const affinityBonus =
            request.affinityDeviceId && device?.id === request.affinityDeviceId
              ? 1000
              : 0;
          const capacityBonus = measured
            ? Math.min(
                50,
                (measured.measuredSlots ?? 0) * 10 + (free ?? 0) / 1024,
              )
            : 0;
          const score =
            (request.priority === "interactive"
              ? latency / 100
              : latency / 1000) +
            load * 100 +
            (instanceCapacity ? 0 : (model.active ?? 0) * 25) +
            queue * 10 +
            fairness -
            contextBonus -
            affinityBonus -
            capacityBonus;
          routes.push({
            endpoint,
            model,
            device,
            instanceId: model.instanceId,
            instanceCapacity,
            effectiveCapacity,
            score,
            provenance: {
              endpointId: endpoint.id,
              deviceId: device?.id,
              instanceId: model.instanceId,
              modelId: model.id,
              selectionId: model.selectionId,
              stableId: model.instanceId
                ? stableRecordKey(endpoint.id, model.instanceId)
                : undefined,
            },
            reason: `endpoint ${endpoint.id} kind ${endpoint.kind}${device ? ` device ${device.id}` : ""}${model.instanceId ? ` instance ${model.instanceId}` : ""} model ${model.id} load endpoint ${endpoint.active}/${endpoint.capacity ?? "unknown"} device ${device?.active ?? 0}/${device?.capacity ?? "unknown"} model ${model.active ?? 0}/${instanceCapacity ?? "unknown"} measuredSlots ${measured?.measuredSlots ?? "unknown"} requestedContext ${requestedContext || "unknown"} weights ${model.modelWeightsMiB ?? "unknown"} MiB KV ${model.kvCacheBytesPerToken ?? "unknown"} bytes/token VRAM free ${free ?? "unknown"}/${device?.vramTotalMiB ?? endpoint.vramTotalMiB ?? "unknown"} MiB queue ${queue} latency ${latency}ms qualification ${model.qualification ?? "unknown"}${model.supervisedOnly ? " supervisedOnly" : ""} heartbeat ${endpoint.lastHeartbeat ?? endpoint.observedAt}`,
          });
        }
      }
    }
    const route = routes.sort(
      (a, b) =>
        endpointKindRank(a.endpoint.kind) - endpointKindRank(b.endpoint.kind) ||
        a.score - b.score ||
        routeKey(a).localeCompare(routeKey(b)) ||
        (a.model.selectionId ?? "").localeCompare(b.model.selectionId ?? ""),
    )[0];
    if (route) {
      this.lastRoutes = [
        ...this.lastRoutes.slice(-19),
        {
          endpointId: route.endpoint.id,
          deviceId: route.device?.id,
          instanceId: route.instanceId,
          modelId: route.model.id,
          stableId: route.provenance.stableId,
          reason: route.reason,
          at: now,
        },
      ];
    }
    return route;
  }
  async execute<T>(
    request: InferenceRouteRequest,
    holderId: string,
    run: (route: InferenceRoute, leaseSignal?: AbortSignal) => Promise<T>,
    admission: ReservationManager = globalAdmissionManager,
  ): Promise<{ result: T; route: InferenceRoute; attempts: string[] }> {
    const scheduler = new FleetScheduler(this, admission);
    try {
      return await scheduler.schedule(
        { wait: false, ...request },
        holderId,
        run,
      );
    } finally {
      scheduler.dispose();
    }
  }
}
export const globalInferenceRegistry = new MultiMachineInferenceRegistry();

export interface AffinityRecord extends InferenceProvenance {
  sessionId: string;
  scope?: string;
  pinnedAt: number;
  lastUsedAt: number;
  expiresAt: number;
  activeRequests: number;
  scratch: Record<string, string>;
  state: "pinned" | "disconnected" | "expired";
}
export class ConversationAffinityStore {
  private records = new Map<string, AffinityRecord>();
  constructor(private readonly defaultTtlMs = 30 * 60_000) {}
  private key(sessionId: string, scope?: string): string {
    if (scope) return `${enc(scope)}:${enc(sessionId)}`;
    if (this.records.has(sessionId)) return sessionId;
    for (const [key, record] of this.records) {
      if (record.sessionId === sessionId) return key;
    }
    return sessionId;
  }
  private ttl(value?: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0
      ? Math.min(value, 24 * 60 * 60_000)
      : this.defaultTtlMs;
  }
  pin(
    sessionId: string,
    route: InferenceRoute,
    opts: {
      ttlMs?: number;
      scratch?: Record<string, string>;
      now?: number;
      scope?: string;
    } = {},
  ): AffinityRecord {
    const now = opts.now ?? Date.now();
    const key = this.key(sessionId, opts.scope);
    const prior = this.records.get(key);
    const record: AffinityRecord = {
      sessionId,
      scope: opts.scope ?? prior?.scope,
      ...route.provenance,
      pinnedAt: prior?.state === "pinned" ? prior.pinnedAt : now,
      lastUsedAt: now,
      expiresAt: now + this.ttl(opts.ttlMs),
      activeRequests: prior?.activeRequests ?? 0,
      scratch: { ...(prior?.scratch ?? {}), ...(opts.scratch ?? {}) },
      state: "pinned",
    };
    this.records.set(key, record);
    return { ...record, scratch: { ...record.scratch } };
  }
  get(
    sessionId: string,
    now = Date.now(),
    scope?: string,
  ): AffinityRecord | undefined {
    const record = scope
      ? this.records.get(this.key(sessionId, scope))
      : (this.records.get(sessionId) ??
        [...this.records.values()].find(
          (item) => item.sessionId === sessionId,
        ));
    if (!record) return undefined;
    if (
      record.state === "pinned" &&
      now >= record.expiresAt &&
      record.activeRequests === 0
    )
      record.state = "expired";
    return { ...record, scratch: { ...record.scratch } };
  }
  validPin(
    sessionId: string,
    registry: MultiMachineInferenceRegistry,
    now = Date.now(),
    scope?: string,
  ): AffinityRecord | undefined {
    this.get(sessionId, now, scope);
    const record = scope
      ? this.records.get(this.key(sessionId, scope))
      : (this.records.get(sessionId) ??
        [...this.records.values()].find(
          (item) => item.sessionId === sessionId,
        ));
    if (!record || record.state !== "pinned") return undefined;
    const endpoint = registry.list(now).find((e) => e.id === record.endpointId);
    if (!endpoint) {
      this.invalidate(sessionId, "disconnected", scope);
      return undefined;
    }
    const model = endpoint.models.find((m) =>
      record.instanceId
        ? m.instanceId === record.instanceId
        : m.id === record.modelId &&
          (record.selectionId === undefined ||
            m.selectionId === record.selectionId),
    );
    const device = record.deviceId
      ? (endpoint.devices ?? []).find((d) => d.id === record.deviceId)
      : undefined;
    const deviceOk =
      !record.deviceId ||
      (!!device &&
        device.connected !== false &&
        device.healthy !== false &&
        (device.observedAt === undefined ||
          (now - device.observedAt <= MAX_AGE_MS && now >= device.observedAt)) &&
        ((device.lastHeartbeat ?? device.observedAt) === undefined ||
          (Number.isFinite(device.lastHeartbeat ?? device.observedAt) &&
            now - (device.lastHeartbeat ?? device.observedAt)! <= MAX_AGE_MS &&
            now >= (device.lastHeartbeat ?? device.observedAt)!)));
    if (!model || !deviceOk) {
      this.invalidate(sessionId, "disconnected", scope);
      return undefined;
    }
    if (!record.instanceId && model.instanceId) {
      record.instanceId = model.instanceId;
    }
    if (record.instanceId) {
      record.modelId = model.id;
      record.selectionId = model.selectionId;
      record.stableId = stableRecordKey(record.endpointId, record.instanceId);
    }
    return { ...record, scratch: { ...record.scratch } };
  }
  private invalidate(
    sessionId: string,
    state: "disconnected" | "expired",
    scope?: string,
  ): void {
    const record = scope
      ? this.records.get(this.key(sessionId, scope))
      : (this.records.get(sessionId) ??
        [...this.records.values()].find(
          (item) => item.sessionId === sessionId,
        ));
    if (record && record.activeRequests === 0) record.state = state;
  }
  invalidateEndpoint(endpointId: string): AffinityRecord[] {
    const out: AffinityRecord[] = [];
    for (const record of this.records.values()) {
      if (record.endpointId === endpointId && record.state === "pinned") {
        if (record.activeRequests === 0) record.state = "disconnected";
        out.push({ ...record, scratch: { ...record.scratch } });
      }
    }
    return out;
  }
  expireSession(sessionId: string, scope?: string): void {
    this.invalidate(sessionId, "disconnected", scope);
  }
  continuity(sessionId: string, scope?: string): Record<string, string> {
    return { ...(this.get(sessionId, Date.now(), scope)?.scratch ?? {}) };
  }
  begin(sessionId: string, now = Date.now(), scope?: string): void {
    const record = this.records.get(this.key(sessionId, scope));
    if (!record) return;
    record.activeRequests++;
    record.lastUsedAt = now;
  }
  end(
    sessionId: string,
    ttlMs?: number,
    now = Date.now(),
    scope?: string,
  ): void {
    const record = this.records.get(this.key(sessionId, scope));
    if (!record) return;
    record.activeRequests = Math.max(0, record.activeRequests - 1);
    record.lastUsedAt = now;
    if (record.state === "pinned") record.expiresAt = now + this.ttl(ttlMs);
  }
  migrate(
    sessionId: string,
    route: InferenceRoute,
    opts: {
      ttlMs?: number;
      scratch?: Record<string, string>;
      now?: number;
      scope?: string;
    } = {},
  ): { migrated: boolean; reason: string; record?: AffinityRecord } {
    const record = this.records.get(this.key(sessionId, opts.scope));
    if (record && record.activeRequests > 0)
      return { migrated: false, reason: "active request, migration refused" };
    return {
      migrated: true,
      reason: "idle, migrated",
      record: this.pin(sessionId, route, {
        ...opts,
        scope: opts.scope ?? record?.scope,
      }),
    };
  }
  prune(now = Date.now()): number {
    let removed = 0;
    for (const [id, record] of this.records) {
      if (record.activeRequests === 0 && now >= record.expiresAt) {
        this.records.delete(id);
        removed++;
      }
    }
    return removed;
  }
  snapshot(now = Date.now()): AffinityRecord[] {
    return [...this.records.values()]
      .map((record) => this.get(record.sessionId, now, record.scope)!)
      .filter(Boolean);
  }
}
export const globalAffinityStore = new ConversationAffinityStore();

interface FleetEntry<T> {
  request: InferenceRouteRequest;
  holderId: string;
  run: (route: InferenceRoute, signal: AbortSignal, fence: { generation: number; isCurrent: () => boolean; heartbeat: () => void }) => Promise<T>;
  resolve: (v: {
    result: T;
    route: InferenceRoute;
    attempts: string[];
  }) => void;
  reject: (e: Error) => void;
  enqueuedAt: number;
  attempts: string[];
  exclude: Set<string>;
  signal?: AbortSignal;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  granted?: boolean;
  lastError?: Error;
}
export class FleetScheduler {
  private queue: Array<FleetEntry<unknown>> = [];
  private disposers: Array<() => void> = [];
  constructor(
    private readonly registry: MultiMachineInferenceRegistry = globalInferenceRegistry,
    private readonly admission: ReservationManager = globalAdmissionManager,
    private readonly affinity: ConversationAffinityStore = globalAffinityStore,
    private readonly opts: { agingMs?: number; now?: () => number } = {},
  ) {
    this.disposers.push(this.admission.onRelease(() => this.pump()));
    this.disposers.push(
      this.registry.onChange(() => {
        for (const endpoint of this.registry.snapshot(this.now()).endpoints) {
          if (!endpoint.connected || !endpoint.healthy || !endpoint.fresh) {
            this.affinity.invalidateEndpoint(endpoint.id);
          }
        }
        this.pump();
      }),
    );
  }
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
  }
  private affinityScope(request: InferenceRouteRequest): string | undefined {
    if (!request.sessionId) return undefined;
    return (
      request.kind ??
      (request.selectionId ? `selection:${request.selectionId}` : undefined)
    );
  }
  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
  snapshot() {
    return {
      queued: this.queue.map((e) => ({
        holderId: e.holderId,
        priority: e.request.priority,
        sessionId: e.request.sessionId,
        fairnessKey: e.request.fairnessKey,
        enqueuedAt: e.enqueuedAt,
        attempts: [...e.attempts],
        queueReason: this.queueReason(e.request),
      })),
      affinity: this.affinity.snapshot(this.now()),
    };
  }
  private queueReason(request: InferenceRouteRequest): string {
    const requested = Math.max(
      request.contextTokens ?? 0,
      request.minContextTokens ?? 32768,
    );
    const parts = this.registry
      .list(this.now())
      .filter((endpoint) => !request.kind || endpoint.kind === request.kind)
      .flatMap((endpoint) =>
        endpoint.models
          .filter((model) => !request.modelId || model.id === request.modelId)
          .map((model) => {
            const device =
              endpoint.devices?.find((d) => model.deviceIds?.includes(d.id)) ??
              endpoint.devices?.[0];
            const measured = measuredContextSlots({
              requestedTokens: requested,
              vramFreeMiB: device?.vramFreeMiB ?? endpoint.vramFreeMiB,
              vramTotalMiB: device?.vramTotalMiB ?? endpoint.vramTotalMiB,
              modelWeightsMiB: model.modelWeightsMiB,
              kvCacheBytesPerToken: model.kvCacheBytesPerToken,
              vramPerSlotMiB: model.vramPerSlotMiB,
              parallelSlots: model.parallelSlots,
              activeSlots: model.active ?? device?.active ?? endpoint.active,
            });
            return `${endpoint.id}${device ? `/${device.id}` : ""}/${model.id}: active ${model.active ?? endpoint.active}, measuredSlots ${measured.measuredSlots ?? "unknown"}, weights ${model.modelWeightsMiB ?? "unknown"} MiB, KV ${model.kvCacheBytesPerToken ?? "unknown"} bytes/token, KV/slot ${measured.kvCacheMiBPerSlot ?? "unknown"} MiB, VRAM free ${device?.vramFreeMiB ?? endpoint.vramFreeMiB ?? "unknown"}/${device?.vramTotalMiB ?? endpoint.vramTotalMiB ?? "unknown"} MiB`;
          }),
      );
    return `Queued for a ${requested} token slot; no measured capacity admitted yet. ${parts.join("; ") || "No live endpoint reported capacity evidence."}`;
  }
  schedule<T>(
    request: InferenceRouteRequest,
    holderId: string,
    run: (route: InferenceRoute, signal: AbortSignal, fence: { generation: number; isCurrent: () => boolean; heartbeat: () => void }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ result: T; route: InferenceRoute; attempts: string[] }> {
    if (request.submitted || request.uncertain)
      return Promise.reject(
        new Error("Failover refused after submission or uncertain submission."),
      );
    if (signal?.aborted)
      return Promise.reject(new Error("Fleet scheduling cancelled."));
    return new Promise((resolve, reject) => {
      const entry: FleetEntry<T> = {
        request,
        holderId,
        run,
        resolve,
        reject,
        enqueuedAt: this.now(),
        attempts: [],
        exclude: new Set(request.excludeRoutes ?? []),
        signal,
        settled: false,
      };
      if (
        request.queueTimeoutMs !== undefined &&
        Number.isFinite(request.queueTimeoutMs) &&
        request.queueTimeoutMs > 0
      ) {
        entry.timer = setTimeout(() => {
          if (!(entry as FleetEntry<unknown>).granted) {
            this.settle(
              entry as FleetEntry<unknown>,
              new Error("Fleet queue timeout: no capacity admitted in time."),
            );
          }
        }, request.queueTimeoutMs);
        entry.timer.unref?.();
      }
      signal?.addEventListener(
        "abort",
        () => {
          if (!(entry as FleetEntry<unknown>).granted) {
            this.settle(
              entry as FleetEntry<unknown>,
              new Error("Fleet scheduling cancelled."),
            );
          }
        },
        { once: true },
      );
      this.queue.push(entry as FleetEntry<unknown>);
      this.pump();
      if (
        !entry.settled &&
        request.wait === false &&
        this.queue.includes(entry as FleetEntry<unknown>)
      ) {
        this.settle(
          entry as FleetEntry<unknown>,
          entry.lastError ??
            new Error(
              this.registry.legacyFallbackBlocked(request, this.now())
                ? "Preferred local inference provider is disconnected and legacy Ollama fallback is not enabled. Reconnect it, explicitly select Ollama, or enable allowLegacyProviderFallback."
                : "No connected healthy inference endpoint satisfies the request.",
            ),
        );
      }
    });
  }
  async acquire(
    request: InferenceRouteRequest,
    holderId: string,
    signal?: AbortSignal,
  ): Promise<{
    route: InferenceRoute;
    signal: AbortSignal;
    generation: number;
    isCurrent: () => boolean;
    heartbeat: () => void;
    release: () => boolean;
    fail: (error: Error, unsubmitted?: boolean, healthy?: boolean) => boolean;
  }> {
    let grantRoute!: (route: InferenceRoute) => void;
    let grantError!: (error: Error) => void;
    let finish!: () => void;
    let failFinish!: (error: Error) => void;
    let granted = false;
    let finished = false;
    let leaseSignal: AbortSignal | undefined;
    let leaseFence: { generation: number; isCurrent: () => boolean; heartbeat: () => void } | undefined;
    const grant = new Promise<InferenceRoute>((resolve, reject) => {
      grantRoute = resolve;
      grantError = reject;
    });
    const held = new Promise<void>((resolve, reject) => {
      finish = resolve;
      failFinish = reject;
    });
    const scheduledRequest = { ...request, idempotent: false };
    const scheduled = this.schedule(
      scheduledRequest,
      holderId,
      async (route, signal, fence) => {
        granted = true;
        leaseSignal = signal;
        leaseFence = fence;
        grantRoute(route);
        await held;
      },
      signal,
    );
    scheduled.catch((error) => {
      if (!granted)
        grantError(error instanceof Error ? error : new Error(String(error)));
    });
    const route = await grant;
    return {
      route,
      signal: leaseSignal ?? new AbortController().signal,
      generation: leaseFence?.generation ?? 0,
      isCurrent: () => !finished && !(leaseSignal?.aborted ?? false) && (leaseFence?.isCurrent() ?? false),
      heartbeat: () => { if (!finished && !(leaseSignal?.aborted ?? false)) leaseFence?.heartbeat(); },
      release: () => {
        if (finished) return false;
        finished = true;
        finish();
        return true;
      },
      fail: (error, unsubmitted = false, healthy = true) => {
        if (finished) return false;
        finished = true;
        scheduledRequest.routeHealthy = healthy;
        if (unsubmitted) scheduledRequest.expireAffinityOnFailure = true;
        failFinish(error);
        return true;
      },
    };
  }
  private settle(
    entry: FleetEntry<unknown>,
    error?: Error,
    value?: { result: unknown; route: InferenceRoute; attempts: string[] },
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.queue = this.queue.filter((e) => e !== entry);
    if (error) entry.reject(error);
    else entry.resolve(value!);
  }
  private ordered(): Array<FleetEntry<unknown>> {
    const agingMs = this.opts.agingMs ?? 30_000;
    return [...this.queue].sort((a, b) => {
      const deadline = (e: FleetEntry<unknown>) =>
        e.enqueuedAt + (e.request.priority === "interactive" ? 0 : agingMs);
      return (
        deadline(a) - deadline(b) ||
        this.registry.servedCount(a.request.fairnessKey) -
          this.registry.servedCount(b.request.fairnessKey) ||
        a.enqueuedAt - b.enqueuedAt
      );
    });
  }
  private routeFor(entry: FleetEntry<unknown>): InferenceRoute | undefined {
    const { request } = entry;
    if (request.sessionId) {
      const scope = this.affinityScope(request);
      const existing = this.affinity.get(request.sessionId, this.now(), scope);
      const pin = this.affinity.validPin(
        request.sessionId,
        this.registry,
        this.now(),
        scope,
      );
      const explicitConflict =
        !!pin &&
        ((request.endpointId !== undefined &&
          request.endpointId !== pin.endpointId) ||
          (request.deviceId !== undefined &&
            request.deviceId !== pin.deviceId) ||
          (request.instanceId !== undefined &&
            request.instanceId !== pin.instanceId) ||
          (request.modelId !== undefined && request.modelId !== pin.modelId) ||
          (request.selectionId !== undefined &&
            pin.selectionId !== undefined &&
            request.selectionId !== pin.selectionId));
      if (pin && !explicitConflict) {
        const pinned = this.registry.route(
          {
            ...request,
            endpointId: pin.endpointId,
            deviceId: pin.deviceId,
            instanceId: pin.instanceId,
            modelId: pin.modelId,
          },
          this.now(),
          entry.exclude,
          request.explicitQualificationOverride === true,
        );
        if (pinned || request.explicitQualificationOverride) return pinned;
        const pinnedModel = this.registry.list(this.now())
          .find((e) => e.id === pin.endpointId)?.models
          .find((m) => m.id === pin.modelId && (pin.instanceId === undefined || m.instanceId === pin.instanceId));
        const qualificationBlocked = !!pinnedModel && request.priority === "background" &&
          (pinnedModel.supervisedOnly || pinnedModel.qualification === "unqualified" ||
            (pinnedModel.qualificationExpiresAt !== undefined && pinnedModel.qualificationExpiresAt <= this.now()));
        if (!qualificationBlocked) return pinned;
        this.affinity.expireSession(request.sessionId, scope);
      }
      if (
        existing?.state === "pinned" &&
        existing.activeRequests > 0 &&
        (!pin || explicitConflict)
      )
        return undefined;
    }
    return this.registry.route(request, this.now(), entry.exclude);
  }
  private pump(): void {
    for (const entry of this.ordered()) {
      if (entry.settled || !this.queue.includes(entry)) continue;
      if (entry.signal?.aborted) {
        this.settle(entry, new Error("Fleet scheduling cancelled."));
        continue;
      }
      void this.tryGrant(entry);
    }
  }
  private async tryGrant(entry: FleetEntry<unknown>): Promise<void> {
    if (entry.settled || (entry as { granting?: boolean }).granting) return;
    (entry as { granting?: boolean }).granting = true;
    try {
      while (!entry.settled) {
        const route = this.routeFor(entry);
        if (!route) return;
        const pools = routePools(route);
        const leaseController = new AbortController();
        let leaseExpired = false;
        const acquired = pools.length
          ? this.admission.tryAcquire(entry.holderId, pools, {
              priority: entry.request.priority,
              leaseMs: entry.request.priority === "interactive" ? 0 : undefined,
              onExpire: () => { leaseExpired = true; leaseController.abort(); },
            })
          : { ok: true as const, reservation: { id: "none", holderId: entry.holderId, pools: [], generation: 0, expired: false, isCurrent: () => true, checkGeneration: (generation: number) => generation === 0, release: () => true, renew: () => false } };
        if (!acquired.ok) {
          entry.exclude.add(routeKey(route));
          if (!this.routeFor(entry)) {
            entry.exclude.clear();
            return;
          }
          continue;
        }
        this.queue = this.queue.filter((e) => e !== entry);
        entry.granted = true;
        if (entry.timer) clearTimeout(entry.timer);
        entry.attempts.push(routeKey(route));
        this.registry.recordServed(entry.request.fairnessKey);
        const sessionId = entry.request.sessionId;
        const affinityScope =
          this.affinityScope(entry.request) ?? route.endpoint.kind;
        if (sessionId) {
          const pin = this.affinity.get(sessionId, this.now(), affinityScope);
          if (
            !pin ||
            pin.state !== "pinned" ||
            pin.endpointId !== route.endpoint.id ||
            pin.deviceId !== route.device?.id ||
            pin.instanceId !== route.instanceId ||
            pin.modelId !== route.model.id
          ) {
            const moved = this.affinity.migrate(sessionId, route, {
              ttlMs: entry.request.affinityTtlMs,
              scratch: entry.request.scratch,
              now: this.now(),
              scope: affinityScope,
            });
            if (!moved.migrated) {
              acquired.reservation.release();
              this.settle(entry, new Error(moved.reason));
              return;
            }
          } else if (entry.request.scratch) {
            this.affinity.pin(sessionId, route, {
              ttlMs: entry.request.affinityTtlMs,
              scratch: entry.request.scratch,
              now: this.now(),
              scope: affinityScope,
            });
          }
          this.affinity.begin(sessionId, this.now(), affinityScope);
        }
        const started = Date.now();
        this.registry.recordStart(
          route.endpoint.id,
          route.device?.id,
          route.model.id,
          route.instanceId,
          this.now(),
        );
        try {
          const generation = acquired.reservation.generation;
          const fence = {
            generation,
            isCurrent: () => !leaseExpired && acquired.reservation.checkGeneration(generation),
            heartbeat: () => { if (!leaseExpired && acquired.reservation.checkGeneration(generation)) acquired.reservation.renew?.(); },
          };
          if (!fence.isCurrent()) {
            throw new Error("Worker lease expired without heartbeat; outcome unknown, never completed.");
          }
          const result = await entry.run(route, leaseController.signal, fence);
          if (!fence.isCurrent()) throw new Error("Worker lease expired without heartbeat; outcome unknown, never completed.");
          this.registry.recordEnd(
            route.endpoint.id,
            Date.now() - started,
            true,
            route.device?.id,
            route.model.id,
            route.instanceId,
            this.now(),
          );
          if (sessionId)
            this.affinity.end(
              sessionId,
              entry.request.affinityTtlMs,
              this.now(),
              affinityScope,
            );
          acquired.reservation.release();
          this.settle(entry, undefined, {
            result,
            route,
            attempts: entry.attempts,
          });
          return;
        } catch (error) {
          this.registry.recordEnd(
            route.endpoint.id,
            Date.now() - started,
            entry.request.routeHealthy ?? true,
            route.device?.id,
            route.model.id,
            route.instanceId,
            this.now(),
          );
          if (sessionId)
            this.affinity.end(
              sessionId,
              entry.request.affinityTtlMs,
              this.now(),
              affinityScope,
            );
          if (sessionId && entry.request.expireAffinityOnFailure)
            this.affinity.expireSession(sessionId, affinityScope);
          acquired.reservation.release();
          if (leaseExpired || (error instanceof Error && /lease expired/i.test(error.message))) {
            this.settle(entry, new Error("Worker lease expired without heartbeat; outcome unknown, never completed."));
            return;
          }
          entry.lastError =
            error instanceof Error ? error : new Error(String(error));
          if (
            !entry.request.idempotent ||
            entry.request.submitted ||
            entry.request.uncertain
          ) {
            this.settle(entry, entry.lastError);
            return;
          }
          entry.exclude.add(routeKey(route));
          if (sessionId) this.affinity.expireSession(sessionId, affinityScope);
          if (!this.routeFor(entry)) {
            this.settle(entry, entry.lastError);
            return;
          }
          continue;
        }
      }
    } finally {
      (entry as { granting?: boolean }).granting = false;
    }
  }
  async requestUnload(
    target: {
      endpointId: string;
      deviceId?: string;
      instanceId?: string;
      modelId?: string;
    },
    unload: () => Promise<void> | void,
  ): Promise<{ unloaded: boolean; reason: string }> {
    const check = this.registry.canUnload(target);
    if (!check.allowed) return { unloaded: false, reason: check.reason };
    const busyPin = this.affinity
      .snapshot(this.now())
      .some(
        (r) =>
          r.endpointId === target.endpointId &&
          r.activeRequests > 0 &&
          (target.deviceId === undefined || r.deviceId === target.deviceId) &&
          (target.instanceId === undefined ||
            r.instanceId === target.instanceId) &&
          (target.modelId === undefined || r.modelId === target.modelId),
      );
    if (busyPin)
      return {
        unloaded: false,
        reason: "affinity session active, unload refused",
      };
    const releaseDrain = this.registry.beginDrain(target);
    try {
      const recheck = this.registry.canUnload(target);
      if (!recheck.allowed) return { unloaded: false, reason: recheck.reason };
      await unload();
      return { unloaded: true, reason: check.reason };
    } finally {
      releaseDrain();
    }
  }
}
export const globalFleetScheduler = new FleetScheduler();

export interface ProviderModelSnapshotInput {
  model: string;
  title?: string;
  modelIdentity?: { id: string; displayName?: string; metadata?: { instanceId?: string } };
  providerName: string;
  apiBase?: string;
  origin?: string;
  originName?: string;
  unavailable?: boolean;
  knownContextLength?: number;
  contextLength?: number;
  trainedContextLength?: number;
  loadedContextLength?: number;
  configuredContextLength?: number;
  effectiveContextLength?: number;
  capabilities?: {
    tools?: boolean;
    uploadImage?: boolean;
    reasoning?: boolean;
    fim?: boolean;
  };
  inferenceDevices?: InferenceDevice[];
  detectedDevices?: InferenceDevice[];
  deviceIds?: string[];
  inferenceCapacity?: number;
  instanceId?: string;
  routing?: {
    parallelSlots?: number;
    deviceIds?: string[];
    devices?: Array<Omit<InferenceDevice, "active"> & { active?: number }>;
    instanceId?: string;
    vramPerSlotMiB?: number;
    contextPerSlot?: number;
    modelWeightsMiB?: number;
    kvCacheBytesPerToken?: number;
  };
  inferenceLatencyMs?: number;
  modelWeightsMiB?: number;
  kvCacheBytesPerToken?: number;
  vramFreeMiB?: number;
  vramTotalMiB?: number;
  qualification?: "qualified" | "unqualified" | "unknown";
  supervisedOnly?: boolean;
  qualificationExpiresAt?: number;
  qualificationScore?: number;
  qualificationRepeats?: number;
  lastHeartbeat?: number;
}
export interface QualificationRecord {
  qualification: "qualified" | "unqualified" | "unknown";
  supervisedOnly: boolean;
  expiresAt?: number;
  score?: number;
  repeats?: number;
}

function artifactTime(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseQualificationArtifact(
  input: unknown,
  now = Date.now(),
): Map<string, QualificationRecord> {
  const out = new Map<string, QualificationRecord>();
  if (!input || typeof input !== "object") return out;
  const artifact = input as Record<string, unknown>;
  const schemaVersion = artifact.schemaVersion ?? artifact.schema_version;
  if (schemaVersion !== undefined && schemaVersion !== 1) return out;
  const generatedAt = artifactTime(artifact.generatedAt ?? artifact.generated_at);
  const expiresAt = artifactTime(artifact.expiresAt ?? artifact.expires_at) ??
    (generatedAt !== undefined ? generatedAt + 30 * 24 * 3600_000 : undefined);
  const stale =
    generatedAt === undefined ||
    generatedAt > now ||
    now - generatedAt > 30 * 24 * 3600_000 ||
    (expiresAt !== undefined && expiresAt <= now);
  const rows = Array.isArray(artifact.results) ? artifact.results : Array.isArray(artifact.models) ? artifact.models : [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const keys = [
      typeof r.instanceId === "string" && r.instanceId ? `instance:${r.instanceId}` : undefined,
      typeof r.identityId === "string" && r.identityId ? `identity:${r.identityId}` : undefined,
      typeof (r.modelId ?? r.model) === "string" && (r.modelId ?? r.model) ? `model:${r.modelId ?? r.model}` : undefined,
    ].filter((v): v is string => !!v);
    if (!keys.length) continue;
    const status = String(r.qualification ?? r.status ?? r.verdict ?? "").toLowerCase();
    const score = typeof r.score === "number" ? r.score : typeof r.correctness === "number" ? r.correctness : undefined;
    const repeats = typeof r.repeats === "number" ? r.repeats : undefined;
    const qualified = !stale && (status === "qualified" || status === "pass" || status === "passed") &&
      score !== undefined && Number.isFinite(score) && score >= 0.8 && score <= 1 &&
      repeats !== undefined && Number.isInteger(repeats) && repeats >= 3;
    const record: QualificationRecord = stale || status === "unknown"
      ? { qualification: "unknown", supervisedOnly: true, expiresAt, score, repeats }
      : qualified
        ? { qualification: "qualified", supervisedOnly: r.supervisedOnly === true, expiresAt, score, repeats }
        : { qualification: "unqualified", supervisedOnly: true, expiresAt, score, repeats };
    for (const key of keys) {
      const prior = out.get(key);
      out.set(key, prior && prior.qualification !== record.qualification
        ? { qualification: "unknown", supervisedOnly: true, expiresAt, score, repeats }
        : record);
    }
  }
  return out;
}

export function applyQualificationArtifact(
  models: ProviderModelSnapshotInput[],
  artifact: unknown,
  now = Date.now(),
): ProviderModelSnapshotInput[] {
  const records = parseQualificationArtifact(artifact, now);
  if (!records.size) return models;
  return models.map((model) => {
    const record =
      (model.instanceId ? records.get(`instance:${model.instanceId}`) : undefined) ??
      (model.modelIdentity?.id ? records.get(`identity:${model.modelIdentity.id}`) : undefined) ??
      records.get(`model:${model.model}`);
    return record
      ? { ...model, qualification: record.qualification, supervisedOnly: record.supervisedOnly, qualificationExpiresAt: record.expiresAt, qualificationScore: record.score, qualificationRepeats: record.repeats }
      : model;
  });
}

export function readQualificationArtifact(path: string | undefined): unknown {
  if (!path) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    return { results: [] };
  }
}

export function providerEndpointId(model: ProviderModelSnapshotInput): string {
  let endpoint = model.providerName;
  if (model.apiBase) {
    try {
      const url = new URL(model.apiBase);
      endpoint = `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
    } catch {
      endpoint = model.providerName;
    }
  }
  const sshName =
    model.origin === "ssh" || (!model.origin && model.originName)
      ? model.originName
      : undefined;
  return `${sshName ? `ssh:${enc(sshName)}:` : ""}${enc(model.providerName)}:${enc(endpoint)}`;
}
export function snapshotProviderModels(
  models: ProviderModelSnapshotInput[],
  registry: MultiMachineInferenceRegistry = globalInferenceRegistry,
  now = Date.now(),
  selectionIdFor: (model: ProviderModelSnapshotInput) => string = (m) =>
    m.title ?? m.model,
  qualificationArtifact?: unknown,
): void {
  models = applyQualificationArtifact(models, qualificationArtifact, now);
  const grouped = new Map<string, InferenceEndpoint>();
  for (const model of models) {
    if (!model.model) continue;
    const unavailable = model.unavailable || model.model === "AUTODETECT";
    const id = providerEndpointId(model);
    const kind: InferenceEndpointKind =
      model.providerName === "llamarack"
        ? "llamarack"
        : model.providerName === "llama.cpp"
          ? "llama.cpp"
          : model.providerName === "local-swarm"
            ? "local-swarm"
            : model.providerName === "ollama"
              ? "ollama"
              : model.origin === "ssh"
                ? "other"
                : "cloud";
    const endpoint = grouped.get(id) ?? {
      id,
      kind,
      connected: !unavailable,
      healthy: !unavailable,
      models: [],
      capacity: model.inferenceCapacity,
      active: 0,
      latencyMs: model.inferenceLatencyMs,
      vramFreeMiB: model.vramFreeMiB,
      vramTotalMiB: model.vramTotalMiB,
      observedAt: now,
      lastHeartbeat: model.lastHeartbeat ?? now,
      source: "provider-discovery",
      providerId: model.providerName,
      origin:
        model.origin === "ssh" || !model.origin
          ? (model.originName ?? model.origin)
          : model.origin,
      devices:
        model.inferenceDevices ??
        model.detectedDevices ??
        model.routing?.devices?.map((d) => ({ ...d, active: d.active ?? 0 })),
    };
    endpoint.connected = endpoint.connected || !unavailable;
    endpoint.healthy = endpoint.healthy || !unavailable;
    const incomingDevices =
      model.inferenceDevices ??
      model.detectedDevices ??
      model.routing?.devices?.map((d) => ({ ...d, active: d.active ?? 0 }));
    if (incomingDevices?.length) {
      const byId = new Map((endpoint.devices ?? []).map((d) => [d.id, d]));
      for (const d of incomingDevices)
        byId.set(d.id, { ...byId.get(d.id), ...d });
      endpoint.devices = [...byId.values()];
    }
    if (
      !unavailable &&
      !endpoint.models.some((m) => m.selectionId === selectionIdFor(model))
    ) {
      endpoint.models.push({
        id: model.model,
        identityId: model.modelIdentity?.id,
        displayName: model.modelIdentity?.displayName ?? model.title,
        selectionId: selectionIdFor(model),
        instanceId: model.instanceId ?? model.routing?.instanceId ?? model.modelIdentity?.metadata?.instanceId,
        contextTokens: model.knownContextLength,
        trainedContextTokens: model.trainedContextLength,
        loadedContextTokens: model.loadedContextLength,
        configuredContextTokens: model.configuredContextLength,
        effectiveContextTokens:
          model.effectiveContextLength ?? model.knownContextLength,
        capabilities: [
          ...(model.capabilities?.tools ? ["tool_use"] : []),
          ...(model.capabilities?.uploadImage ? ["image_input"] : []),
          ...(model.capabilities?.reasoning ? ["reasoning"] : []),
          ...(model.capabilities?.fim ? ["fim"] : []),
        ],
        deviceIds:
          model.deviceIds ??
          model.routing?.deviceIds ??
          model.routing?.devices?.map((d) => d.id),
        parallelSlots: model.routing?.parallelSlots,
        vramPerSlotMiB: model.routing?.vramPerSlotMiB,
        contextPerSlot: model.routing?.contextPerSlot,
        modelWeightsMiB:
          model.modelWeightsMiB ?? model.routing?.modelWeightsMiB,
        kvCacheBytesPerToken:
          model.kvCacheBytesPerToken ?? model.routing?.kvCacheBytesPerToken,
        qualification: model.qualification,
        supervisedOnly: model.supervisedOnly,
        qualificationExpiresAt: model.qualificationExpiresAt,
        qualificationScore: model.qualificationScore,
        qualificationRepeats: model.qualificationRepeats,
      });
    }
    grouped.set(id, endpoint);
  }
  const selectionOwners = new Map<string, Set<string>>();
  for (const endpoint of grouped.values()) {
    for (const model of endpoint.models) {
      if (!model.selectionId) continue;
      const owners =
        selectionOwners.get(model.selectionId) ?? new Set<string>();
      owners.add(endpoint.id);
      selectionOwners.set(model.selectionId, owners);
    }
  }
  for (const endpoint of grouped.values()) {
    endpoint.models = endpoint.models.filter(
      (model) =>
        !model.selectionId ||
        selectionOwners.get(model.selectionId)?.size === 1,
    );
    if (!endpoint.models.length) {
      endpoint.connected = false;
      endpoint.healthy = false;
    }
  }
  const endpoints = [...grouped.values()].filter(
    (endpoint) =>
      endpoint.models.length > 0 ||
      ![...grouped.values()].some(
        (other) =>
          other !== endpoint &&
          other.providerId === endpoint.providerId &&
          other.origin === endpoint.origin &&
          other.models.length > 0,
      ),
  );
  registry.replaceSource("provider-discovery", endpoints);
}
