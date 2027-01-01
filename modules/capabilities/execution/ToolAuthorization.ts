import {
  authorizeToolExecution,
  decideToolAuthorization,
  type PermissionDecision,
  type ToolApproval,
  type ToolAuthorizationInput,
} from "../../../internal/tools/permissions/permissionModes";

export type { PermissionDecision, ToolApproval, ToolAuthorizationInput };

export function authorizeCapabilityTool(
  input: ToolAuthorizationInput,
  approval?: ToolApproval,
): { allowed: boolean; reason: string; decision: PermissionDecision } {
  const decision = decideToolAuthorization(input);
  const gate = authorizeToolExecution(decision, approval);
  return { allowed: gate.allowed, reason: gate.reason, decision };
}
