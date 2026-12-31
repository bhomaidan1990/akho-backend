import { globalAdmissionManager, ReservationManager } from "./admission";

export type InferenceEndpointKind = "llamarack" | "ollama" | "cloud" | "local-swarm" | "other";
export interface InferenceModel { id: string; contextTokens?: number; capabilities?: string[] }
export interface InferenceEndpoint {
  id: string; kind: InferenceEndpointKind; connected: boolean; healthy: boolean;
  models: InferenceModel[]; capacity: number; active: number; queueDepth?: number;
  latencyMs?: number; vramFreeMiB?: number; vramTotalMiB?: number; observedAt: number;
}
export interface InferenceRouteRequest {
  modelId?: string; capability?: string; minContextTokens?: number; minVramFreeMiB?: number;
  priority: "interactive" | "background"; idempotent: boolean; submitted?: boolean; uncertain?: boolean;
}
export interface InferenceRoute { endpoint: InferenceEndpoint; model: InferenceModel; score: number; reason: string }
const MAX_AGE_MS = 60_000;
function valid(e: InferenceEndpoint, now: number): boolean {
  return !!e.id && e.connected && e.healthy && Number.isFinite(e.observedAt) && now - e.observedAt <= MAX_AGE_MS && now >= e.observedAt && Number.isInteger(e.capacity) && e.capacity >= 1 && e.active >= 0;
}
export class MultiMachineInferenceRegistry {
  private endpoints = new Map<string, InferenceEndpoint>();
  upsert(endpoint: InferenceEndpoint): void {
    const models = endpoint.connected ? endpoint.models.filter(m => !!m.id) : [];
    this.endpoints.set(endpoint.id, { ...endpoint, models, capacity: Math.max(1, Math.min(64, endpoint.capacity || 1)), active: Math.max(0, endpoint.active || 0) });
  }
  disconnect(id: string): void { const e = this.endpoints.get(id); if (e) this.endpoints.set(id, { ...e, connected: false, healthy: false, models: [] }); }
  remove(id: string): void { this.endpoints.delete(id); }
  list(now = Date.now()): InferenceEndpoint[] { return [...this.endpoints.values()].filter(e => valid(e, now)).map(e => ({ ...e, models: [...e.models] })); }
  models(now = Date.now()): Array<{ endpointId: string; model: InferenceModel }> { return this.list(now).flatMap(e => e.models.map(model => ({ endpointId: e.id, model }))); }
  route(request: InferenceRouteRequest, now = Date.now(), exclude = new Set<string>()): InferenceRoute | undefined {
    const routes: InferenceRoute[] = [];
    for (const endpoint of this.list(now)) {
      if (exclude.has(endpoint.id) || endpoint.active >= endpoint.capacity) continue;
      if (request.minVramFreeMiB !== undefined && (endpoint.vramFreeMiB === undefined || endpoint.vramFreeMiB < request.minVramFreeMiB)) continue;
      for (const model of endpoint.models) {
        if (request.modelId && model.id !== request.modelId) continue;
        if (request.capability && !(model.capabilities ?? []).includes(request.capability)) continue;
        if (request.minContextTokens !== undefined && (model.contextTokens === undefined || model.contextTokens < request.minContextTokens)) continue;
        const load = endpoint.active / endpoint.capacity;
        const queue = endpoint.queueDepth ?? 0;
        const latency = endpoint.latencyMs ?? 1000;
        const contextBonus = Math.min(model.contextTokens ?? 0, 131072) / 131072;
        const score = (request.priority === "interactive" ? latency / 100 : latency / 1000) + load * 100 + queue * 10 - contextBonus;
        routes.push({ endpoint, model, score, reason: `endpoint ${endpoint.id} model ${model.id} load ${endpoint.active}/${endpoint.capacity} queue ${queue} latency ${latency}ms` });
      }
    }
    return routes.sort((a, b) => a.score - b.score || a.endpoint.id.localeCompare(b.endpoint.id))[0];
  }
  async execute<T>(request: InferenceRouteRequest, holderId: string, run: (route: InferenceRoute) => Promise<T>, admission: ReservationManager = globalAdmissionManager): Promise<{ result: T; route: InferenceRoute; attempts: string[] }> {
    if (request.submitted || request.uncertain) throw new Error("Failover refused after submission or uncertain submission.");
    const attempted = new Set<string>(); const attempts: string[] = [];
    while (true) {
      const route = this.route(request, Date.now(), attempted);
      if (!route) throw new Error("No connected healthy inference endpoint satisfies the request.");
      const acquired = admission.tryAcquire(holderId, [{ poolKey: `inference-endpoint:${route.endpoint.id}`, capacity: route.endpoint.capacity }]);
      if (!acquired.ok) { attempted.add(route.endpoint.id); continue; }
      attempts.push(route.endpoint.id);
      try {
        const result = await run(route);
        return { result, route, attempts };
      } catch (error) {
        attempted.add(route.endpoint.id);
        if (!request.idempotent) throw error;
        if (!this.route(request, Date.now(), attempted)) throw error;
      } finally { acquired.reservation.release(); }
    }
  }
}
export const globalInferenceRegistry = new MultiMachineInferenceRegistry();
