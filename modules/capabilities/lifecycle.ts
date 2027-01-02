import {
  authorizeToolExecution,
  decideToolAuthorization,
  type PermissionDecision,
  type ToolApproval,
  type ToolAuthorizationInput,
} from "../../internal/tools/permissions/permissionModes";
import type { CapabilityRegistry } from "./registry";
import type { CapabilityDescriptor, CapabilityKind } from "./types";

export const CAPABILITY_LIFECYCLE_STAGES = [
  "discover",
  "register",
  "resolve",
  "select",
  "permission",
  "activate",
  "execute",
  "result",
  "observability",
] as const;

export type CapabilityLifecycleStage =
  (typeof CAPABILITY_LIFECYCLE_STAGES)[number];

export interface CapabilityLifecycleEvent {
  stage: CapabilityLifecycleStage;
  capabilityId: string;
  detail?: string;
}

export interface AuthorizedDecision {
  readonly decision: PermissionDecision;
  readonly reason: string;
}

const authorizedDecisions = new WeakSet<AuthorizedDecision>();

export function markAuthorizedDecision(
  decision: PermissionDecision,
  approval?: ToolApproval,
): AuthorizedDecision | undefined {
  const gate = authorizeToolExecution(decision, approval);
  if (!gate.allowed) return undefined;
  const authorized = Object.freeze({ decision, reason: gate.reason });
  authorizedDecisions.add(authorized);
  return authorized;
}

export interface CapabilityLifecycleInput<T> {
  registry: CapabilityRegistry;
  discover: () =>
    readonly CapabilityDescriptor[] | Promise<readonly CapabilityDescriptor[]>;
  kind: CapabilityKind;
  name: string;
  authorization?: ToolAuthorizationInput;
  decision?: AuthorizedDecision;
  approval?: ToolApproval;
  activate?: (descriptor: CapabilityDescriptor) => Promise<void> | void;
  execute: (descriptor: CapabilityDescriptor) => Promise<T> | T;
  observe?: (event: CapabilityLifecycleEvent) => void;
}

export type CapabilityLifecycleResult<T> =
  | {
      ok: true;
      value: T;
      descriptor: CapabilityDescriptor;
      decision: PermissionDecision;
      events: CapabilityLifecycleEvent[];
    }
  | {
      ok: false;
      stage: CapabilityLifecycleStage;
      reason: string;
      error?: unknown;
      descriptor?: CapabilityDescriptor;
      decision?: PermissionDecision;
      events: CapabilityLifecycleEvent[];
    };

export async function runCapabilityLifecycle<T>(
  input: CapabilityLifecycleInput<T>,
): Promise<CapabilityLifecycleResult<T>> {
  const events: CapabilityLifecycleEvent[] = [];
  const emit = (
    stage: CapabilityLifecycleStage,
    capabilityId: string,
    detail?: string,
  ) => {
    const event = { stage, capabilityId, detail };
    events.push(event);
    try {
      const observed = input.observe?.(event) as unknown;
      if (observed instanceof Promise) observed.catch(() => {});
    } catch {}
  };
  const fail = (
    stage: CapabilityLifecycleStage,
    capabilityId: string,
    error: unknown,
    descriptor?: CapabilityDescriptor,
    decision?: PermissionDecision,
  ): CapabilityLifecycleResult<T> => {
    const reason = error instanceof Error ? error.message : String(error);
    emit(stage, capabilityId, `failed: ${reason}`);
    emit("observability", capabilityId, `failed: ${reason}`);
    return { ok: false, stage, reason, error, descriptor, decision, events };
  };
  let discovered!: readonly CapabilityDescriptor[];
  try {
    discovered = await input.discover();
  } catch (error) {
    return fail("discover", `${input.kind}:${input.name}`, error);
  }
  emit("discover", `${input.kind}:${input.name}`, `${discovered.length} found`);
  let registrations!: ReturnType<CapabilityRegistry["registerAll"]>;
  try {
    registrations = input.registry.registerAll(discovered);
  } catch (error) {
    return fail("register", `${input.kind}:${input.name}`, error);
  }
  const rejected = registrations.filter((result) => !result.descriptor);
  emit(
    "register",
    `${input.kind}:${input.name}`,
    `${registrations.length - rejected.length} registered, ${rejected.length} rejected`,
  );
  let resolution!: ReturnType<CapabilityRegistry["resolve"]>;
  try {
    resolution = input.registry.resolve(input.kind, input.name);
  } catch (error) {
    return fail("resolve", `${input.kind}:${input.name}`, error);
  }
  emit(
    "resolve",
    resolution.winner?.id ?? `${input.kind}:${input.name}`,
    resolution.collision ? "collision" : "unique",
  );
  const descriptor = resolution.winner;
  if (!descriptor) {
    const reason = `capability ${input.kind} ${input.name} not found or not eligible`;
    emit("select", `${input.kind}:${input.name}`, reason);
    emit("observability", `${input.kind}:${input.name}`, reason);
    return { ok: false, stage: "select", reason, events };
  }
  emit("select", descriptor.id, descriptor.provenance.source);
  let decision: PermissionDecision | undefined;
  try {
    decision =
      input.decision?.decision ??
      (input.authorization
        ? decideToolAuthorization(input.authorization)
        : undefined);
  } catch (error) {
    return fail("permission", descriptor.id, error, descriptor);
  }
  if (!decision) {
    const reason = "capability execution requires authorization";
    emit("permission", descriptor.id, reason);
    emit("observability", descriptor.id, reason);
    return { ok: false, stage: "permission", reason, descriptor, events };
  }
  emit("permission", descriptor.id, decision.policy);
  const gate = input.decision
    ? authorizedDecisions.has(input.decision)
      ? { allowed: true, reason: input.decision.reason }
      : { allowed: false, reason: "supplied decision was not authorized" }
    : authorizeToolExecution(decision, input.approval);
  if (!gate.allowed) {
    emit("observability", descriptor.id, gate.reason);
    return {
      ok: false,
      stage: "permission",
      reason: gate.reason,
      descriptor,
      decision,
      events,
    };
  }
  try {
    await input.activate?.(descriptor);
  } catch (error) {
    return fail("activate", descriptor.id, error, descriptor, decision);
  }
  emit("activate", descriptor.id);
  let value!: T;
  try {
    value = await input.execute(descriptor);
  } catch (error) {
    return fail("execute", descriptor.id, error, descriptor, decision);
  }
  emit("execute", descriptor.id);
  emit("result", descriptor.id);
  emit("observability", descriptor.id, decision.reason);
  return { ok: true, value, descriptor, decision, events };
}
