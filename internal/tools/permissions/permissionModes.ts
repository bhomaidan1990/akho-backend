// Permission modes: Manual, Smart, Autonomous.

import type { ToolPolicy } from "../terminalSecurity";
import { BuiltInToolNames } from "../builtIn";
import { KNOWN_SECRET_FORMATS } from "../../util/errorReport";
import {
  isToolAvailableInMode,
  modeAccess,
  TOOL_MODES,
  toolRisk,
  toolSetting,
  type ToolLike,
  type ToolModeAccessOverrides,
  type ToolRisk,
} from "../toolSettings";

export type { ToolRisk } from "../toolSettings";

export type PermissionMode = "manual" | "smart" | "autonomous";

export interface McpPermissionScope {
  serverId: string;
  toolName: string;
  /** Fingerprint of the exact arguments approved. Raw args never stored. */
  argsFingerprint: string;
  /** Fingerprint of the pinned tool definition approved. */
  definitionFingerprint: string;
}

export interface PermissionRule {
  id: string;
  toolName: string;
  decision: "allow" | "deny";
  /** Shell only: command prefix, or anchored glob when it contains "*". */
  argPattern?: string;
  /**
   * Exact-arguments scope for remembered allows: the same tool with
   * changed arguments asks again. Fingerprint only, never raw args.
   */
  argsFingerprint?: string;
  /** MCP remembered allow scope: exact server, tool, args, definition. */
  mcpScope?: McpPermissionScope;
  createdAt: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Scope fingerprint for exact-args matching. Not a secret store. */
export function argsFingerprint(value: unknown): string {
  const stable = stableStringify(value ?? {});
  return `${cyrb53(stable, 1).toString(16)}-${cyrb53(stable, 2).toString(16)}-${stable.length}`;
}

export type PermissionAuditOutcome =
  "auto-approved" | "approved" | "ask" | "denied";

export interface PermissionAuditEntry {
  timestamp: number;
  toolName: string;
  risk: ToolRisk;
  mode: PermissionMode;
  reason: PermissionReason;
  /** Final outcome. Optional only for pre-3D persisted entries. */
  outcome?: PermissionAuditOutcome;
  /** Redacted, length-capped summary. Never raw args or secrets. */
  argSummary: string;
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "manual",
  "smart",
  "autonomous",
];
export const TOOL_RISKS: readonly ToolRisk[] = [
  "read",
  "write",
  "shell",
  "network",
  "sensitive",
  "unknown",
];
export const PERMISSION_AUDIT_OUTCOMES: readonly PermissionAuditOutcome[] = [
  "auto-approved",
  "approved",
  "ask",
  "denied",
];

/**
 * Fail-closed mode sanitization for persisted/untrusted values: the
 * single backend default is Manual, matching autonomyPolicy. Missing
 * or invalid values never degrade to a more permissive mode.
 */
export function sanitizePermissionMode(value: unknown): PermissionMode {
  if (value === undefined || value === null) {
    return "manual";
  }
  return (PERMISSION_MODES as readonly unknown[]).includes(value)
    ? (value as PermissionMode)
    : "manual";
}

export function outcomeForPolicy(policy: ToolPolicy): PermissionAuditOutcome {
  return policy === "allowedWithoutPermission"
    ? "auto-approved"
    : policy === "disabled"
      ? "denied"
      : "ask";
}

export type PermissionReason =
  | "base-disabled"
  | "remembered-deny"
  | "remembered-allow"
  | "manual-ask"
  | "smart-read-auto"
  | "smart-ask"
  | "explicit-tool-auto"
  | "explicit-tool-ask"
  | "autonomous-auto"
  | "autonomous-not-opted-in"
  | "mcp-pinning-ask"
  | "mcp-indeterminate-ask"
  | "edit-diff-review"
  | "invalid-mode-ask"
  | "invalid-policy-deny"
  | "plan-mode-deny"
  | "chat-mode-deny"
  | "tool-mode-deny"
  | "unknown-tool-deny"
  | "invalid-arguments-deny"
  | "dynamic-policy-ask"
  | "dynamic-policy-deny"
  | "audit-unavailable"
  | "approval-required"
  | "user-approved"
  | "web-search";

export const PERMISSION_REASONS: readonly PermissionReason[] = [
  "base-disabled",
  "remembered-deny",
  "remembered-allow",
  "manual-ask",
  "smart-read-auto",
  "smart-ask",
  "explicit-tool-auto",
  "explicit-tool-ask",
  "autonomous-auto",
  "autonomous-not-opted-in",
  "mcp-pinning-ask",
  "mcp-indeterminate-ask",
  "edit-diff-review",
  "invalid-mode-ask",
  "invalid-policy-deny",
  "plan-mode-deny",
  "chat-mode-deny",
  "tool-mode-deny",
  "unknown-tool-deny",
  "invalid-arguments-deny",
  "dynamic-policy-ask",
  "dynamic-policy-deny",
  "audit-unavailable",
  "approval-required",
  "user-approved",
  "web-search",
];

export interface PermissionDecision {
  policy: ToolPolicy;
  risk: ToolRisk;
  reason: PermissionReason;
  /** True when this decision auto-approves and must be audit-logged. */
  autoApproved: boolean;
}

export interface PermissionInput {
  mode: PermissionMode;
  /** True only after explicit opt-in for the current session. */
  autonomousOptedIn: boolean;
  toolName: string;
  ruleToolName?: string;
  args?: Record<string, unknown>;
  /** Per-tool policy after MCP trust/pinning checks have been applied. */
  basePolicy: ToolPolicy;
  /**
   * The tool's default policy. When basePolicy allows without permission but
   * the default does not, the user explicitly auto-approved this tool in
   * settings; Smart mode respects that explicit choice.
   */
  defaultToolPolicy?: ToolPolicy;
  rules?: PermissionRule[];
  /** Exact-args fingerprint of this call, for args-scoped rules. */
  argsFingerprint?: string;
  /** Resolved MCP identity plus args and definition fingerprints. */
  mcpScope?: McpPermissionScope;
  isMcp?: boolean;
  readonly?: boolean;
  mcpValidationStatus?: "valid" | "invalid" | "indeterminate";
}

export function classifyToolRisk(
  toolName: string,
  opts: { isMcp?: boolean; readonly?: boolean; args?: Record<string, unknown> } = {},
): ToolRisk {
  if (toolName === "delegate_status") {
    return opts.args?.action === "cancel" || opts.args?.action === "retry" ? "write" : "read";
  }
  const risk = toolRisk(toolName, opts);
  return risk === "unknown" && opts.readonly === true && !opts.isMcp
    ? "read"
    : risk;
}

function shellCommand(args?: Record<string, unknown>): string {
  const command = args?.command;
  return typeof command === "string" ? command.trim() : "";
}

export function matchesArgPattern(pattern: string, command: string): boolean {
  const p = pattern.trim();
  const c = command.trim();
  if (!p || !c) {
    return false;
  }
  if (p.includes("*")) {
    const escaped = p
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^;&|`$<>\\r\\n]*");
    return new RegExp(`^${escaped}$`).test(c);
  }
  // Prefix match on a token boundary: "git status" matches
  // "git status --short" but not "git statusx" or "git stash".
  return (
    c === p ||
    ((c.startsWith(`${p} `) || c.startsWith(`${p}\t`)) &&
      !/[;&|`$<>\r\n]/.test(c.slice(p.length)))
  );
}

function commandSegments(command: string): string[] {
  return [command, ...command.split(/[;&|`()\r\n]|\$\(/)];
}

export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  args?: Record<string, unknown>,
  scope?: { argsFingerprint?: string; mcpScope?: McpPermissionScope },
): boolean {
  if (!rule || rule.toolName !== toolName) {
    return false;
  }
  if (rule.mcpScope) {
    const current = scope?.mcpScope;
    if (
      !current ||
      current.serverId !== rule.mcpScope.serverId ||
      current.toolName !== rule.mcpScope.toolName ||
      current.argsFingerprint !== rule.mcpScope.argsFingerprint ||
      current.definitionFingerprint !== rule.mcpScope.definitionFingerprint
    ) {
      return false;
    }
  } else if (rule.argsFingerprint) {
    if (scope?.argsFingerprint !== rule.argsFingerprint) {
      return false;
    }
  }
  if (rule.argPattern === undefined || rule.argPattern === "") {
    return true;
  }
  // Argument patterns are only defined for shell commands. A pattern on any
  // other tool never matches (fail closed for allow; validate on creation).
  if (toolName !== BuiltInToolNames.RunTerminalCommand) {
    return false;
  }
  const { argPattern } = rule;
  const command = shellCommand(args);
  if (rule.decision === "deny") {
    return commandSegments(command)
      .flatMap((segment) => [segment, segment.replace(/[$<>]/g, " ")])
      .some((segment) => matchesArgPattern(argPattern, segment));
  }
  return matchesArgPattern(argPattern, command);
}

export function validatePermissionRule(
  rule: Omit<PermissionRule, "id" | "createdAt">,
): string | undefined {
  if (!rule.toolName.trim()) {
    return "Tool name is required";
  }
  if (
    rule.toolName === BuiltInToolNames.InteractiveTerminal &&
    rule.decision === "allow"
  ) {
    return "Interactive terminal cannot have a remembered allow rule";
  }
  if (rule.decision !== "allow" && rule.decision !== "deny") {
    return "Decision must be allow or deny";
  }
  if (
    rule.argPattern &&
    rule.toolName !== BuiltInToolNames.RunTerminalCommand
  ) {
    return "Argument patterns are only supported for run_terminal_command";
  }
  return undefined;
}

const SECRET_PATTERNS: RegExp[] = [
  // Auth schemes first: "Authorization: Bearer/Basic <cred>" must not leave
  // the credential (the generic pattern below would only eat the scheme).
  /\b(bearer|basic)\s+\S+/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]?\s*\S+/gi,
  // Known credential formats, even when short or embedded in a URL/flag.
  ...KNOWN_SECRET_FORMATS,
  // Long opaque blobs (hex/base64-ish) are likely keys or hashes.
  /\b[A-Za-z0-9+/=_-]{32,}\b/g,
];

/**
 * Defense-in-depth re-redaction of an already-built summary. The durable
 * audit store applies this to every entry it persists, so a caller bug (or
 * a forged audit/append message) cannot write a secret to disk.
 */
export function redactAuditSummary(summary: string): string {
  let out = String(summary ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out.slice(0, 120);
}

export function redactArgSummary(
  toolName: string,
  args?: Record<string, unknown>,
): string {
  if (toolName === BuiltInToolNames.InteractiveTerminal) {
    const action = args?.action;
    const validActions = [
      "start",
      "write",
      "read",
      "resize",
      "interrupt",
      "close",
    ];
    return typeof action === "string" && validActions.includes(action)
      ? "interactive_terminal action=" + action + "; input=[redacted]"
      : "interactive_terminal arguments redacted";
  }
  if (toolName === BuiltInToolNames.RunTerminalCommand) {
    let command = shellCommand(args);
    for (const pattern of SECRET_PATTERNS) {
      command = command.replace(pattern, "[redacted]");
    }
    return redactAuditSummary(command);
  }
  // For other tools, record only argument names, never values (file contents,
  // URLs with query tokens, etc. stay out of the audit log).
  const keys = args ? Object.keys(args).sort() : [];
  return keys.length ? `args: ${keys.join(", ")}`.slice(0, 120) : "";
}

export function decidePermission(input: PermissionInput): PermissionDecision {
  const risk = classifyToolRisk(input.toolName, {
    isMcp: input.isMcp,
    readonly: input.readonly,
    args: input.args,
  });
  const rules = input.rules ?? [];
  const decide = (
    policy: ToolPolicy,
    reason: PermissionReason,
  ): PermissionDecision => ({
    policy,
    risk,
    reason,
    autoApproved: policy === "allowedWithoutPermission",
  });

  if (
    input.basePolicy !== "disabled" &&
    input.basePolicy !== "allowedWithPermission" &&
    input.basePolicy !== "allowedWithoutPermission"
  ) {
    return decide("disabled", "invalid-policy-deny");
  }
  if (input.basePolicy === "disabled") {
    return decide("disabled", "base-disabled");
  }

  const matching = rules.filter((rule) =>
    ruleMatches(rule, input.ruleToolName ?? input.toolName, input.args, {
      argsFingerprint: input.argsFingerprint,
      mcpScope: input.mcpScope,
    }),
  );
  if (matching.some((rule) => rule.decision === "deny")) {
    return decide("disabled", "remembered-deny");
  }
  if (input.isMcp && input.mcpValidationStatus === "indeterminate") {
    return decide("allowedWithPermission", "mcp-indeterminate-ask");
  }
  const askOutsideAutonomous =
    toolSetting(input.toolName)?.askOutsideAutonomous === true;
  // Selecting Autonomous is the opt-in; authorization is the selected
  // permission mode plus tool policy plus remembered rules only.
  const autonomousActive = input.mode === "autonomous";
  if (
    autonomousActive &&
    (input.isMcp ||
      askOutsideAutonomous ||
      !matching.some((rule) => rule.decision === "allow"))
  ) {
    return decide("allowedWithoutPermission", "autonomous-auto");
  }
  if (askOutsideAutonomous) {
    return decide("allowedWithPermission", "dynamic-policy-ask");
  }
  if (matching.some((rule) => rule.decision === "allow")) {
    // Remembered allow must not bypass MCP pinning downgrade.
    const scopedMcpAllow = matching.some(
      (rule) => rule.decision === "allow" && rule.mcpScope,
    );
    if (
      input.isMcp &&
      input.basePolicy !== "allowedWithoutPermission" &&
      !scopedMcpAllow
    ) {
      return decide("allowedWithPermission", "mcp-pinning-ask");
    }
    return decide("allowedWithoutPermission", "remembered-allow");
  }

  const explicitToolAuto =
    input.basePolicy === "allowedWithoutPermission" &&
    input.defaultToolPolicy !== "allowedWithoutPermission";
  // User explicitly set this tool to ask-first although its default is
  // auto-approve; Smart must not silently override that choice.
  const explicitToolAsk =
    input.basePolicy === "allowedWithPermission" &&
    input.defaultToolPolicy === "allowedWithoutPermission";

  switch (input.mode) {
    case "manual":
      return decide("allowedWithPermission", "manual-ask");
    case "autonomous":
      return decide("allowedWithoutPermission", "autonomous-auto");
    case "smart": {
      if (explicitToolAsk) {
        return decide("allowedWithPermission", "explicit-tool-ask");
      }
      if (risk === "read") {
        return decide("allowedWithoutPermission", "smart-read-auto");
      }
      if (explicitToolAuto) {
        return decide("allowedWithoutPermission", "explicit-tool-auto");
      }
      return decide("allowedWithPermission", "smart-ask");
    }
    default:
      // Unknown/corrupt mode: fail closed to asking, never Smart.
      return decide("allowedWithPermission", "invalid-mode-ask");
  }
}

export interface ToolAuthorizationInput extends PermissionInput {
  sessionMode?: string;
  toolModeAccess?: ToolModeAccessOverrides;
  uri?: string;
  hasPlan?: boolean;
  targetTool?: ToolLike;
}

export interface SessionToolAuthorization {
  sessionMode?: string;
  permissionMode: PermissionMode;
  autonomousOptedIn: boolean;
  toolModeAccess?: ToolModeAccessOverrides;
  toolPolicies?: Record<string, ToolPolicy>;
  delegateResearchPolicy?: ToolPolicy;
  permissionRules?: PermissionRule[];
  hasPlan?: boolean;
  effectiveTools?: string[];
}

const sessionToolAuthorizations = new Map<string, SessionToolAuthorization>();

export function bindSessionToolAuthorization(
  sessionId: string | undefined,
  authorization: SessionToolAuthorization,
): void {
  if (!sessionId) return;
  const previous = sessionToolAuthorizations.get(sessionId);
  // Central registry activation persists across turns: a later bind
  // that omits a field never reactivates tools the user turned off.
  // An explicit empty effectiveTools list is a real deactivation and
  // replaces the previous list.
  sessionToolAuthorizations.set(sessionId, {
    ...previous,
    ...authorization,
    toolModeAccess: authorization.toolModeAccess ?? previous?.toolModeAccess,
    toolPolicies: authorization.toolPolicies ?? previous?.toolPolicies,
    delegateResearchPolicy:
      authorization.delegateResearchPolicy ?? previous?.delegateResearchPolicy,
    permissionRules: authorization.permissionRules ?? previous?.permissionRules,
    hasPlan: authorization.hasPlan ?? previous?.hasPlan,
    effectiveTools: authorization.effectiveTools ?? previous?.effectiveTools,
  });
}

export function getSessionToolAuthorization(
  sessionId: string | undefined,
): SessionToolAuthorization | undefined {
  return sessionId ? sessionToolAuthorizations.get(sessionId) : undefined;
}

export interface ToolApproval {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  argsFingerprint: string;
}

export const TOOL_APPROVAL_TTL_MS = 5 * 60 * 1000;

const toolApprovals = new Map<string, ToolApproval & { expiresAt: number }>();

function approvalKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

function validApproval(
  approval: ToolApproval | undefined,
): approval is ToolApproval {
  return Boolean(
    approval &&
    approval.sessionId?.trim() &&
    approval.toolCallId?.trim() &&
    approval.toolName?.trim() &&
    approval.argsFingerprint?.trim(),
  );
}

export function registerToolApproval(
  approval: ToolApproval,
  now: number = Date.now(),
): boolean {
  if (!validApproval(approval)) {
    return false;
  }
  for (const [key, stored] of toolApprovals) {
    if (stored.expiresAt < now) {
      toolApprovals.delete(key);
    }
  }
  toolApprovals.set(approvalKey(approval.sessionId, approval.toolCallId), {
    ...approval,
    expiresAt: now + TOOL_APPROVAL_TTL_MS,
  });
  return true;
}

export function consumeToolApproval(
  approval: ToolApproval | undefined,
  now: number = Date.now(),
): boolean {
  if (!validApproval(approval)) {
    return false;
  }
  const key = approvalKey(approval.sessionId, approval.toolCallId);
  const stored = toolApprovals.get(key);
  toolApprovals.delete(key);
  return Boolean(
    stored &&
    stored.expiresAt >= now &&
    stored.toolName === approval.toolName &&
    stored.argsFingerprint === approval.argsFingerprint,
  );
}

export function authorizeToolExecution(
  decision: PermissionDecision,
  approval?: ToolApproval,
  now: number = Date.now(),
): { allowed: boolean; reason: PermissionReason } {
  const approved = consumeToolApproval(approval, now);
  if (decision.policy === "disabled") {
    return { allowed: false, reason: decision.reason };
  }
  if (decision.policy === "allowedWithoutPermission") {
    return { allowed: true, reason: decision.reason };
  }
  return approved
    ? { allowed: true, reason: "user-approved" }
    : { allowed: false, reason: "approval-required" };
}

export function forgetSessionToolAuthorization(sessionId?: string): void {
  if (sessionId) {
    sessionToolAuthorizations.delete(sessionId);
    for (const key of toolApprovals.keys()) {
      if (key.startsWith(JSON.stringify([sessionId]).slice(0, -1) + ",")) {
        toolApprovals.delete(key);
      }
    }
  } else {
    sessionToolAuthorizations.clear();
    toolApprovals.clear();
  }
}

export function decideToolAuthorization(
  input: ToolAuthorizationInput,
): PermissionDecision {
  const tool = {
    function: { name: input.toolName },
    readonly: input.readonly,
    uri: input.uri,
  };
  const trustedMode =
    input.sessionMode &&
    (TOOL_MODES as readonly string[]).includes(input.sessionMode)
      ? input.sessionMode
      : undefined;
  const unknownTransport =
    toolSetting(input.toolName)?.transport === true &&
    !input.targetTool &&
    !modeAccess(trustedMode ?? "chat", input.toolModeAccess).includes("write");
  const modeDenied = trustedMode
    ? !isToolAvailableInMode(tool, trustedMode, input.toolModeAccess, {
        hasPlan: input.hasPlan ?? true,
        targetTool: input.targetTool,
      })
    : Boolean(input.sessionMode) ||
      !isToolAvailableInMode(tool, "chat", undefined, {
        hasPlan: false,
        targetTool: input.targetTool,
      });
  if (unknownTransport || modeDenied) {
    return {
      policy: "disabled",
      risk: classifyToolRisk(input.toolName, {
        isMcp: input.isMcp,
        readonly: input.readonly,
        args: input.args,
      }),
      reason: "tool-mode-deny",
      autoApproved: false,
    };
  }
  return decidePermission(input);
}

export function makeAuditEntry(
  input: PermissionInput,
  decision: PermissionDecision,
  now: number = Date.now(),
): PermissionAuditEntry {
  return {
    timestamp: now,
    toolName: input.toolName,
    risk: decision.risk,
    mode: input.mode,
    reason: decision.reason,
    outcome: outcomeForPolicy(decision.policy),
    argSummary: redactArgSummary(input.toolName, input.args),
  };
}

export const MAX_PERMISSION_AUDIT_ENTRIES = 200;
