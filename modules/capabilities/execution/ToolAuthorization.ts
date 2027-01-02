import {
  decideToolAuthorization,
  type PermissionDecision,
  type ToolApproval,
  type ToolAuthorizationInput,
} from "../../../internal/tools/permissions/permissionModes";
import { markAuthorizedDecision, type AuthorizedDecision } from "../lifecycle";

export type { PermissionDecision, ToolApproval, ToolAuthorizationInput };

export function authorizeCapabilityTool(
  input: ToolAuthorizationInput,
  approval?: ToolApproval,
): {
  allowed: boolean;
  reason: string;
  decision: PermissionDecision;
  authorized?: AuthorizedDecision;
} {
  const decision = decideToolAuthorization(input);
  const authorized = markAuthorizedDecision(decision, approval);
  return {
    allowed: Boolean(authorized),
    reason: authorized?.reason ?? decision.reason,
    decision,
    authorized,
  };
}
