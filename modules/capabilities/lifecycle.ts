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

export interface CapabilityLifecycleInput<T> {
  registry: CapabilityRegistry;
  discover: () =>
    | readonly CapabilityDescriptor[]
    | Promise<readonly CapabilityDescriptor[]>;
  kind: CapabilityKind;
  name: string;
  authorization?: ToolAuthorizationInput;
  decision?: PermissionDecision;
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
      reason: string;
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
    input.observe?.(event);
  };
  const discovered = await input.discover();
  emit("discover", `${input.kind}:${input.name}`, `${discovered.length} found`);
  const registrations = input.registry.registerAll(discovered);
  const rejected = registrations.filter((result) => !result.descriptor);
  emit(
    "register",
    `${input.kind}:${input.name}`,
    `${registrations.length - rejected.length} registered, ${rejected.length} rejected`,
  );
  const resolution = input.registry.resolve(input.kind, input.name);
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
    return { ok: false, reason, events };
  }
  emit("select", descriptor.id, descriptor.provenance.source);
  const decision =
    input.decision ??
    decideToolAuthorization(input.authorization as ToolAuthorizationInput);
  emit("permission", descriptor.id, decision.policy);
  const gate = input.decision
    ? { allowed: true, reason: decision.reason }
    : authorizeToolExecution(decision, input.approval);
  if (!gate.allowed) {
    emit("observability", descriptor.id, gate.reason);
    return { ok: false, reason: gate.reason, descriptor, decision, events };
  }
  await input.activate?.(descriptor);
  emit("activate", descriptor.id);
  const value = await input.execute(descriptor);
  emit("execute", descriptor.id);
  emit("result", descriptor.id);
  emit("observability", descriptor.id, decision.reason);
  return { ok: true, value, descriptor, decision, events };
}
