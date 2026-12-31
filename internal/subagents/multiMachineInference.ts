import { globalAdmissionManager, ReservationManager } from "./admission";

export type InferenceEndpointKind = "llamarack" | "ollama" | "cloud" | "local-swarm" | "other";
export interface InferenceDevice {
  id: string; index?: number; name?: string; connected?: boolean; healthy?: boolean;
  capacity?: number; parallelSlots?: number; active: number; queueDepth?: number; latencyMs?: number;
  vramFreeMiB?: number; vramTotalMiB?: number; observedAt?: number;
}
export interface InferenceModel {
  id: string; selectionId?: string; contextTokens?: number; capabilities?: string[];
  deviceIds?: string[]; parallelSlots?: number; active?: number;
  vramPerSlotMiB?: number; contextPerSlot?: number;
}
export interface InferenceEndpoint {
  id: string; kind: InferenceEndpointKind; connected: boolean; healthy: boolean;
  models: InferenceModel[]; capacity?: number; active: number; queueDepth?: number;
  latencyMs?: number; vramFreeMiB?: number; vramTotalMiB?: number; observedAt: number;
  source?: string; providerId?: string; origin?: string; devices?: InferenceDevice[];
}
export interface InferenceRouteRequest {
  modelId?: string; selectionId?: string; capability?: string; minContextTokens?: number;
  minVramFreeMiB?: number; contextTokens?: number; vramMiB?: number; fairnessKey?: string;
  kind?: InferenceEndpointKind; deviceId?: string;
  affinityDeviceId?: string; priority: "interactive" | "background";
  idempotent: boolean; submitted?: boolean; uncertain?: boolean;
}
export interface InferenceRoute {
  endpoint: InferenceEndpoint; model: InferenceModel; device?: InferenceDevice;
  effectiveCapacity?: number; score: number; reason: string;
}
const MAX_AGE_MS = 60_000;
const bounded = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(64, Math.floor(value!))) : fallback;
function valid(e: InferenceEndpoint, now: number): boolean {
  return !!e.id && e.connected && e.healthy && Number.isFinite(e.observedAt) &&
    now - e.observedAt <= MAX_AGE_MS && now >= e.observedAt &&
    (e.capacity === undefined || (Number.isInteger(e.capacity) && e.capacity >= 1)) && e.active >= 0;
}
function normalizeDevice(device: InferenceDevice, endpoint: InferenceEndpoint): InferenceDevice {
  return {
    ...device,
    connected: device.connected ?? endpoint.connected,
    healthy: device.healthy ?? endpoint.healthy,
    capacity: device.capacity ?? device.parallelSlots,
    parallelSlots: device.parallelSlots ?? device.capacity,
    active: bounded(device.active, 0),
    queueDepth: bounded(device.queueDepth, 0),
    observedAt: device.observedAt ?? endpoint.observedAt,
  };
}
function cloneEndpoint(e: InferenceEndpoint): InferenceEndpoint {
  return { ...e, models: e.models.map((m) => ({ ...m, deviceIds: m.deviceIds ? [...m.deviceIds] : undefined })), devices: e.devices?.map((d) => ({ ...d })) };
}

export class MultiMachineInferenceRegistry {
  private endpoints = new Map<string, InferenceEndpoint>();
  private served = new Map<string, number>();
  private lastRoutes: Array<{ endpointId: string; deviceId?: string; modelId: string; reason: string; at: number }> = [];

  upsert(endpoint: InferenceEndpoint): void {
    const prior = this.endpoints.get(endpoint.id);
    const devices = (endpoint.devices ?? prior?.devices)?.map((d) => normalizeDevice(d, endpoint));
    const deviceCapacity = devices?.every((d) => d.capacity !== undefined) ? devices.reduce((sum, d) => sum + (d.capacity ?? 0), 0) : undefined;
    const deviceActive = devices?.reduce((sum, d) => sum + d.active, 0);
    this.endpoints.set(endpoint.id, {
      ...endpoint,
      models: endpoint.connected ? endpoint.models.filter((m) => !!m.id) : [],
      devices,
      capacity: endpoint.capacity ?? deviceCapacity,
      active: bounded(endpoint.active ?? deviceActive, 0),
      queueDepth: bounded(endpoint.queueDepth, 0),
      latencyMs: endpoint.latencyMs ?? prior?.latencyMs,
      vramFreeMiB: endpoint.vramFreeMiB ?? devices?.reduce((sum, d) => sum + (d.vramFreeMiB ?? 0), 0),
      vramTotalMiB: endpoint.vramTotalMiB ?? devices?.reduce((sum, d) => sum + (d.vramTotalMiB ?? 0), 0),
    });
  }
  replaceSource(source: string, endpoints: InferenceEndpoint[]): void {
    const keep = new Set(endpoints.map((e) => e.id));
    for (const endpoint of [...this.endpoints.values()]) {
      if (endpoint.source === source && !keep.has(endpoint.id)) this.disconnect(endpoint.id);
    }
    for (const endpoint of endpoints) this.upsert({ ...endpoint, source });
  }
  disconnect(id: string): void {
    const e = this.endpoints.get(id);
    if (e) this.endpoints.set(id, { ...e, connected: false, healthy: false, models: [], active: 0, queueDepth: 0, devices: e.devices?.map((d) => ({ ...d, connected: false, healthy: false, active: 0, queueDepth: 0 })) });
  }
  remove(id: string): void { this.endpoints.delete(id); }
  clear(): void { this.endpoints.clear(); this.lastRoutes = []; this.served.clear(); }
  list(now = Date.now()): InferenceEndpoint[] {
    return [...this.endpoints.values()].filter((e) => valid(e, now)).map(cloneEndpoint);
  }
  models(now = Date.now()): Array<{ endpointId: string; model: InferenceModel }> {
    return this.list(now).flatMap((e) => e.models.map((model) => ({ endpointId: e.id, model })));
  }
  endpointForSelection(selectionId: string, now = Date.now()): InferenceEndpoint | undefined {
    return this.list(now).find((e) => e.models.some((m) => m.selectionId === selectionId));
  }
  snapshot(now = Date.now()) {
    return {
      endpoints: [...this.endpoints.values()].map((e) => ({
        id: e.id, kind: e.kind, providerId: e.providerId, origin: e.origin,
        connected: e.connected, healthy: e.healthy, fresh: valid(e, now),
        capacity: e.capacity, active: e.active, queueDepth: e.queueDepth ?? 0,
        latencyMs: e.latencyMs, vramFreeMiB: e.vramFreeMiB, vramTotalMiB: e.vramTotalMiB,
        observedAt: e.observedAt,
        models: e.models.map((m) => ({ id: m.id, selectionId: m.selectionId, contextTokens: m.contextTokens, deviceIds: m.deviceIds })),
        devices: (e.devices ?? []).map((d) => ({ ...d })),
      })),
      lastRoutes: [...this.lastRoutes],
    };
  }
  recordStart(endpointId: string, deviceId?: string, modelId?: string): void {
    const e = this.endpoints.get(endpointId); if (!e) return;
    e.active = bounded(e.active + 1, e.active); e.observedAt = Date.now();
    const device = e.devices?.find((d) => d.id === deviceId);
    if (device) { device.active = bounded(device.active + 1, device.active); device.observedAt = e.observedAt; }
    const model = e.models.find((m) => m.id === modelId);
    if (model) model.active = bounded((model.active ?? 0) + 1, model.active ?? 0);
  }
  recordEnd(endpointId: string, latencyMs: number, healthy = true, deviceId?: string, modelId?: string): void {
    const e = this.endpoints.get(endpointId); if (!e) return;
    e.active = Math.max(0, e.active - 1); e.latencyMs = Math.max(0, latencyMs);
    e.healthy = healthy; e.observedAt = Date.now();
    const device = e.devices?.find((d) => d.id === deviceId);
    if (device) {
      device.active = Math.max(0, device.active - 1);
      device.latencyMs = e.latencyMs; device.healthy = healthy; device.observedAt = e.observedAt;
    }
    const model = e.models.find((m) => m.id === modelId);
    if (model) model.active = Math.max(0, (model.active ?? 0) - 1);
  }
  route(request: InferenceRouteRequest, now = Date.now(), exclude = new Set<string>()): InferenceRoute | undefined {
    const routes: InferenceRoute[] = [];
    for (const endpoint of this.list(now)) {
      if (exclude.has(endpoint.id) || (request.kind && endpoint.kind !== request.kind)) continue;
      for (const model of endpoint.models) {
        if (request.modelId && model.id !== request.modelId) continue;
        if (request.selectionId && model.selectionId !== request.selectionId) continue;
        if (request.capability && !(model.capabilities ?? []).includes(request.capability)) continue;
        if (request.minContextTokens !== undefined && (model.contextTokens === undefined || model.contextTokens < request.minContextTokens)) continue;
        const placed = model.deviceIds?.length
          ? (endpoint.devices ?? []).filter((d) => model.deviceIds!.includes(d.id))
          : endpoint.devices;
        const candidates: Array<InferenceDevice | undefined> = placed?.length ? placed : [undefined];
        for (const device of candidates) {
          if (request.deviceId && device?.id !== request.deviceId) continue;
          if (device && (device.connected === false || device.healthy === false)) continue;
          const free = device?.vramFreeMiB ?? endpoint.vramFreeMiB;
          const vramNeed = request.vramMiB ?? request.minVramFreeMiB ?? model.vramPerSlotMiB;
          if (vramNeed !== undefined && free !== undefined && free < vramNeed) continue;
          if (request.minVramFreeMiB !== undefined && free === undefined) continue;
          const contextNeed = request.contextTokens ?? request.minContextTokens ?? model.contextPerSlot;
          const contextCapacity = model.contextTokens && contextNeed ? Math.floor(model.contextTokens / contextNeed) : undefined;
          const vramCapacity = free !== undefined && model.vramPerSlotMiB ? Math.floor(free / model.vramPerSlotMiB) : undefined;
          const capacities = [endpoint.capacity, device?.capacity, device?.parallelSlots, model.parallelSlots, contextCapacity, vramCapacity].filter((v): v is number => v !== undefined && v > 0);
          const effectiveCapacity = capacities.length ? Math.min(...capacities) : undefined;
          const active = Math.max(endpoint.active, device?.active ?? 0, model.active ?? 0);
          if (effectiveCapacity !== undefined && active >= effectiveCapacity) continue;
          const capacity = effectiveCapacity;
          const queue = device?.queueDepth ?? endpoint.queueDepth ?? 0;
          const latency = device?.latencyMs ?? endpoint.latencyMs ?? 1000;
          const load = capacity ? active / capacity : 0.5;
          const fairness = request.fairnessKey ? (this.served.get(request.fairnessKey) ?? 0) * 5 : 0;
          const contextBonus = Math.min(model.contextTokens ?? 0, 131072) / 131072;
          const affinityBonus = request.affinityDeviceId && device?.id === request.affinityDeviceId ? 1000 : 0;
          const score = (request.priority === "interactive" ? latency / 100 : latency / 1000) + load * 100 + queue * 10 + fairness - contextBonus - affinityBonus;
          routes.push({ endpoint, model, device, effectiveCapacity, score, reason: `endpoint ${endpoint.id}${device ? ` device ${device.id}` : ""} model ${model.id} load ${active}/${capacity ?? "unknown"} queue ${queue} latency ${latency}ms` });
        }
      }
    }
    const route = routes.sort((a, b) => a.score - b.score || a.endpoint.id.localeCompare(b.endpoint.id) || (a.device?.id ?? "").localeCompare(b.device?.id ?? ""))[0];
    if (route) {
      if (request.fairnessKey) this.served.set(request.fairnessKey, (this.served.get(request.fairnessKey) ?? 0) + 1);
      this.lastRoutes = [...this.lastRoutes.slice(-19), { endpointId: route.endpoint.id, deviceId: route.device?.id, modelId: route.model.id, reason: route.reason, at: now }];
    }
    return route;
  }
  async execute<T>(request: InferenceRouteRequest, holderId: string, run: (route: InferenceRoute) => Promise<T>, admission: ReservationManager = globalAdmissionManager): Promise<{ result: T; route: InferenceRoute; attempts: string[] }> {
    if (request.submitted || request.uncertain) throw new Error("Failover refused after submission or uncertain submission.");
    const attempted = new Set<string>(); const attempts: string[] = [];
    while (true) {
      const route = this.route(request, Date.now(), attempted);
      if (!route) throw new Error("No connected healthy inference endpoint satisfies the request.");
      const pools = [
        ...(route.endpoint.capacity ? [{ poolKey: `inference-endpoint:${route.endpoint.id}`, capacity: route.endpoint.capacity }] : []),
        ...(route.device?.capacity ? [{ poolKey: `inference-device:${route.endpoint.id}:${route.device.id}`, capacity: route.device.capacity }] : []),
        ...(route.model.parallelSlots ? [{ poolKey: `inference-model:${route.endpoint.id}:${route.model.id}`, capacity: route.model.parallelSlots }] : []),
      ];
      const acquired = pools.length ? admission.tryAcquire(holderId, pools) : { ok: true as const, reservation: { release: () => true } };
      if (!acquired.ok) { attempted.add(route.endpoint.id); continue; }
      attempts.push(route.device ? `${route.endpoint.id}/${route.device.id}` : route.endpoint.id);
      const started = Date.now(); this.recordStart(route.endpoint.id, route.device?.id, route.model.id);
      try {
        const result = await run(route);
        this.recordEnd(route.endpoint.id, Date.now() - started, true, route.device?.id, route.model.id);
        return { result, route, attempts };
      } catch (error) {
        this.recordEnd(route.endpoint.id, Date.now() - started, false, route.device?.id, route.model.id);
        attempted.add(route.endpoint.id);
        if (!request.idempotent || !this.route(request, Date.now(), attempted)) throw error;
      } finally { acquired.reservation.release(); }
    }
  }
}
export const globalInferenceRegistry = new MultiMachineInferenceRegistry();

export interface ProviderModelSnapshotInput {
  model: string; title?: string; providerName: string; apiBase?: string;
  origin?: string; originName?: string; unavailable?: boolean;
  knownContextLength?: number; contextLength?: number;
  capabilities?: { tools?: boolean; uploadImage?: boolean; reasoning?: boolean; fim?: boolean };
  inferenceDevices?: InferenceDevice[]; detectedDevices?: InferenceDevice[];
  deviceIds?: string[]; inferenceCapacity?: number;
  routing?: { parallelSlots?: number; deviceIds?: string[]; vramPerSlotMiB?: number; contextPerSlot?: number }; inferenceLatencyMs?: number;
  vramFreeMiB?: number; vramTotalMiB?: number;
}
export function providerEndpointId(model: ProviderModelSnapshotInput): string {
  let endpoint = model.providerName;
  if (model.apiBase) {
    try {
      const url = new URL(model.apiBase);
      endpoint = `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
    } catch { endpoint = model.providerName; }
  }
  return `${model.originName ? `ssh:${model.originName}:` : ""}${model.providerName}:${endpoint}`;
}
export function snapshotProviderModels(
  models: ProviderModelSnapshotInput[],
  registry: MultiMachineInferenceRegistry = globalInferenceRegistry,
  now = Date.now(),
  selectionIdFor: (model: ProviderModelSnapshotInput) => string = (m) => m.title ?? m.model,
): void {
  const grouped = new Map<string, InferenceEndpoint>();
  for (const model of models) {
    if (!model.model || model.model === "AUTODETECT") continue;
    const id = providerEndpointId(model);
    const kind: InferenceEndpointKind = model.providerName === "llamarack" ? "llamarack" : model.providerName === "ollama" ? "ollama" : model.origin === "ssh" ? "other" : "cloud";
    const endpoint = grouped.get(id) ?? {
      id, kind, connected: !model.unavailable, healthy: !model.unavailable,
      models: [], capacity: model.inferenceCapacity, active: 0,
      latencyMs: model.inferenceLatencyMs, vramFreeMiB: model.vramFreeMiB,
      vramTotalMiB: model.vramTotalMiB, observedAt: now, source: "provider-discovery",
      providerId: model.providerName, origin: model.originName ?? model.origin,
      devices: model.inferenceDevices ?? model.detectedDevices,
    };
    endpoint.connected = endpoint.connected || !model.unavailable;
    endpoint.healthy = endpoint.healthy || !model.unavailable;
    endpoint.devices ??= model.inferenceDevices ?? model.detectedDevices;
    if (!model.unavailable && !endpoint.models.some((m) => m.selectionId === selectionIdFor(model))) {
      endpoint.models.push({
        id: model.model, selectionId: selectionIdFor(model),
        contextTokens: model.knownContextLength,
        capabilities: [
          ...(model.capabilities?.tools ? ["tool_use"] : []),
          ...(model.capabilities?.uploadImage ? ["image_input"] : []),
          ...(model.capabilities?.reasoning ? ["reasoning"] : []),
          ...(model.capabilities?.fim ? ["fim"] : []),
        ],
        deviceIds: model.deviceIds ?? model.routing?.deviceIds,
        parallelSlots: model.routing?.parallelSlots,
        vramPerSlotMiB: model.routing?.vramPerSlotMiB,
        contextPerSlot: model.routing?.contextPerSlot,
      });
    }
    grouped.set(id, endpoint);
  }
  registry.replaceSource("provider-discovery", [...grouped.values()]);
}
