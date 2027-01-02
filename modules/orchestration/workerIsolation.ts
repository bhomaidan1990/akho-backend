import { createHash, randomUUID } from "node:crypto";

import type { ExecutorPacket } from "../../internal/llm/modelRouter";
import {
  capWorkerResult,
  RESULT_CAPS,
  WORKER_RESULT_SCHEMA_VERSION,
  type WorkerResult,
  type WorkerResultStatus,
} from "../../internal/subagents/workerResult";
import {
  consumeToolApproval,
  decideToolAuthorization,
  getSessionToolAuthorization,
  type ToolApproval,
} from "../../internal/tools/permissions/permissionModes";

export const EXCLUDED_PARENT_STATE_KEYS = [
  "messages",
  "messageHistory",
  "history",
  "conversation",
  "todos",
  "todoState",
  "structuredResponse",
  "structuredResponses",
  "skillsMetadata",
  "pinnedSkills",
  "memoryContents",
  "_skillToolsDisclosed",
  "_summarizationEvent",
  "_summarizationSessionId",
  "summarization",
  "summaryState",
  "threadModelCallCount",
  "runModelCallCount",
  "threadToolCallCount",
  "runToolCallCount",
  "toolAccounting",
  "parentToolAccounting",
  "roleAccounting",
  "_deepagentsForkedContext",
  "forkedContext",
  "parentState",
  "siblingState",
  "siblingResults",
] as const;

const EXCLUDED = new Set<string>(EXCLUDED_PARENT_STATE_KEYS);
const SENSITIVE_KEY =
  /secret|password|passwd|credential|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|private[-_]?key|session|tool[-_]?grants?|grants?|authorization|cookie/i;
const MAX_STATE_DEPTH = 8;

function scrubValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_STATE_DEPTH || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value))
      return value.map((item) => scrubValue(item, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (EXCLUDED.has(key) || SENSITIVE_KEY.test(key)) continue;
      const scrubbed = scrubValue(entry, depth + 1, seen);
      if (scrubbed !== undefined) out[key] = scrubbed;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function filterParentStateForWorker(
  state: Record<string, unknown> | undefined,
  declaredKeys?: readonly string[],
): Record<string, unknown> {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {};
  if (!declaredKeys || declaredKeys.length === 0) return {};
  const declared = new Set(declaredKeys);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (!declared.has(key)) continue;
    if (EXCLUDED.has(key) || SENSITIVE_KEY.test(key)) continue;
    const scrubbed = scrubValue(value, 0, new Set());
    if (scrubbed !== undefined) out[key] = scrubbed;
  }
  return out;
}

export interface DelegationGrant {
  grantId: string;
  sessionId: string;
  toolName: string;
  depth: number;
  maxDepth: number;
  capabilities: readonly string[];
}

const issuedGrants = new WeakSet<object>();

function delegationToolName(capability: string): string {
  if (capability === "delegate") return "delegate_research";
  if (capability === "delegate_write") return "delegate_write";
  return capability;
}

function centralBasePolicy(sessionId: string, toolName: string) {
  const authorization = getSessionToolAuthorization(sessionId);
  if (!authorization)
    throw new Error(
      "Delegation denied: no central registry authorization is bound for this session, dispatch fails closed",
    );
  if (
    authorization.effectiveTools &&
    !authorization.effectiveTools.includes(toolName)
  )
    throw new Error(
      `Delegation denied: ${toolName} is inactive in central tool settings, dispatch fails closed`,
    );
  return {
    authorization,
    basePolicy:
      authorization.toolPolicies?.[toolName] ??
      (toolName === "delegate_research"
        ? authorization.delegateResearchPolicy
        : undefined) ??
      ("allowedWithPermission" as const),
  };
}

function registerGrant(grant: DelegationGrant): DelegationGrant {
  const frozen = Object.freeze({
    ...grant,
    capabilities: Object.freeze([...grant.capabilities]),
  });
  issuedGrants.add(frozen);
  return frozen;
}

export function issueDelegationGrant(input: {
  sessionId: string;
  capability?: string;
  capabilities?: readonly string[];
  depth?: number;
  maxDepth?: number;
  approval?: ToolApproval;
}): DelegationGrant {
  const capability = input.capability ?? "delegate";
  const toolName = delegationToolName(capability);
  const depth = input.depth ?? 0;
  const maxDepth = input.maxDepth ?? 1;
  if (
    !input.sessionId?.trim() ||
    !Number.isSafeInteger(depth) ||
    depth < 0 ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 0 ||
    depth >= maxDepth
  )
    throw new Error(
      "Delegation denied: session, depth, and maxDepth must form a bounded delegation, dispatch fails closed",
    );
  const capabilities = input.capabilities ?? [capability];
  if (!capabilities.includes(capability) || capabilities.length === 0)
    throw new Error(
      "Delegation denied: grant capabilities must include the requested capability",
    );
  const { authorization, basePolicy } = centralBasePolicy(
    input.sessionId,
    toolName,
  );
  const decision = decideToolAuthorization({
    sessionMode: authorization.sessionMode,
    toolModeAccess: authorization.toolModeAccess,
    hasPlan: authorization.hasPlan,
    mode: authorization.permissionMode,
    autonomousOptedIn: authorization.autonomousOptedIn,
    toolName,
    basePolicy,
    rules: authorization.permissionRules,
    readonly: toolName === "delegate_research",
  });
  if (decision.policy === "disabled")
    throw new Error(
      `Delegation denied: central registry policy disables ${toolName} (${decision.reason}), dispatch fails closed`,
    );
  if (
    decision.policy === "allowedWithPermission" &&
    !consumeToolApproval(input.approval)
  )
    throw new Error(
      `Delegation denied: central registry policy requires approval for ${toolName} (${decision.reason}), dispatch fails closed`,
    );
  return registerGrant({
    grantId: randomUUID(),
    sessionId: input.sessionId,
    toolName,
    depth,
    maxDepth,
    capabilities,
  });
}

export function assertDelegationAllowed(
  grant: DelegationGrant | undefined,
  capability: string,
): void {
  if (!grant || !issuedGrants.has(grant))
    throw new Error(
      "Delegation denied: grant was not issued by the central registry authorization boundary, dispatch fails closed",
    );
  if (
    !Number.isSafeInteger(grant.depth) ||
    grant.depth < 0 ||
    !Number.isSafeInteger(grant.maxDepth) ||
    grant.maxDepth < 0
  )
    throw new Error(
      "Delegation denied: depth and maxDepth must be non-negative integers",
    );
  if (grant.depth >= grant.maxDepth)
    throw new Error(
      `Delegation denied: recursive delegation at depth ${grant.depth} reaches maxDepth ${grant.maxDepth}, worker cannot create a delegation tree`,
    );
  if (!capability || !grant.capabilities?.includes(capability))
    throw new Error(
      `Delegation denied: capability ${capability || "(empty)"} is not in the authorized grant, dispatch fails closed`,
    );
  const { authorization, basePolicy } = centralBasePolicy(
    grant.sessionId,
    grant.toolName,
  );
  const decision = decideToolAuthorization({
    sessionMode: authorization.sessionMode,
    toolModeAccess: authorization.toolModeAccess,
    hasPlan: authorization.hasPlan,
    mode: authorization.permissionMode,
    autonomousOptedIn: authorization.autonomousOptedIn,
    toolName: grant.toolName,
    basePolicy,
    rules: authorization.permissionRules,
    readonly: grant.toolName === "delegate_research",
  });
  if (decision.policy === "disabled")
    throw new Error(
      `Delegation denied: central registry policy now disables ${grant.toolName} (${decision.reason}), dispatch fails closed`,
    );
}

export function childDelegationGrant(
  grant: DelegationGrant,
  capability: string,
  childCapabilities?: readonly string[],
): DelegationGrant {
  assertDelegationAllowed(grant, capability);
  const child = childCapabilities ?? grant.capabilities;
  for (const entry of child) {
    if (!grant.capabilities.includes(entry))
      throw new Error(
        `Delegation denied: child capability ${entry} widens the parent grant, dispatch fails closed`,
      );
  }
  return registerGrant({
    grantId: randomUUID(),
    sessionId: grant.sessionId,
    toolName: grant.toolName,
    depth: grant.depth + 1,
    maxDepth: grant.maxDepth,
    capabilities: [...child],
  });
}

const RESULT_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "budget_exhausted",
  "blocked",
]);

function textList(
  value: unknown,
  maxItems: number,
  maxChars: number,
): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is string =>
        typeof item === "string" && item.trim().length > 0,
    )
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxChars));
}

export interface IsolatedWorkerResponse {
  result: WorkerResult;
  strippedKeys: string[];
}

export function isolateWorkerResponse(
  raw: unknown,
  identity: { taskId: string; attemptId: string },
): IsolatedWorkerResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Worker response isolation requires a typed result object");
  const input = raw as Record<string, unknown>;
  if (input.taskId !== identity.taskId)
    throw new Error(
      `Worker response identity mismatch: expected task ${identity.taskId}, got ${String(input.taskId)}`,
    );
  if (
    typeof identity.attemptId !== "string" ||
    !identity.attemptId.trim() ||
    input.attemptId !== identity.attemptId
  )
    throw new Error(
      `Worker response identity mismatch: expected attempt ${identity.attemptId}, got ${String(input.attemptId)}`,
    );
  if (typeof input.status !== "string" || !RESULT_STATUSES.has(input.status))
    throw new Error(
      `Worker response has unknown status: ${String(input.status)}`,
    );
  const declared = new Set([
    "schemaVersion",
    "status",
    "summary",
    "findings",
    "filesRead",
    "blockers",
    "truncated",
    "taskId",
    "attemptId",
    "artifacts",
    "tests",
    "provenance",
  ]);
  const strippedKeys = Object.keys(input).filter((key) => !declared.has(key));
  const findings = (Array.isArray(input.findings) ? input.findings : [])
    .filter(
      (finding): finding is Record<string, unknown> =>
        !!finding && typeof finding === "object" && !Array.isArray(finding),
    )
    .slice(0, RESULT_CAPS.maxFindings)
    .map((finding) => ({
      claim:
        typeof finding.claim === "string"
          ? finding.claim.slice(0, RESULT_CAPS.claimChars)
          : "",
      evidence: (Array.isArray(finding.evidence) ? finding.evidence : [])
        .filter(
          (item): item is Record<string, unknown> =>
            !!item && typeof item === "object" && !Array.isArray(item),
        )
        .slice(0, RESULT_CAPS.maxEvidencePerFinding)
        .map((item) => ({
          path:
            typeof item.path === "string"
              ? item.path.slice(0, RESULT_CAPS.pathChars)
              : "",
          ...(Number.isSafeInteger(item.line) && (item.line as number) >= 1
            ? { line: item.line as number }
            : {}),
          observation:
            typeof item.observation === "string"
              ? item.observation.slice(0, RESULT_CAPS.observationChars)
              : "",
          ...(item.verified === true ? { verified: true } : {}),
        })),
    }));
  const provenance =
    input.provenance &&
    typeof input.provenance === "object" &&
    !Array.isArray(input.provenance)
      ? (input.provenance as WorkerResult["provenance"])
      : undefined;
  const result = capWorkerResult({
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    status: input.status as WorkerResultStatus,
    summary:
      typeof input.summary === "string"
        ? input.summary.slice(0, RESULT_CAPS.summaryChars)
        : "",
    findings,
    filesRead: textList(
      input.filesRead,
      RESULT_CAPS.maxFilesRead,
      RESULT_CAPS.pathChars,
    ),
    blockers: textList(
      input.blockers,
      RESULT_CAPS.maxBlockers,
      RESULT_CAPS.blockerChars,
    ),
    ...(input.truncated === true ? { truncated: true } : {}),
    taskId: identity.taskId,
    attemptId: identity.attemptId,
    ...(Array.isArray(input.artifacts)
      ? { artifacts: textList(input.artifacts, 40, RESULT_CAPS.pathChars) }
      : {}),
    ...(Array.isArray(input.tests)
      ? { tests: textList(input.tests, 40, RESULT_CAPS.blockerChars) }
      : {}),
    ...(provenance?.source === "local-swarm-mcp" &&
    typeof provenance.kind === "string"
      ? { provenance }
      : {}),
  });
  return { result, strippedKeys };
}

export interface WorkspacePolicyPort {
  authorize(
    target: string,
    intent: "read" | "write" | "list" | "delete",
  ): string;
}

function normalizedRelative(value: string): string | undefined {
  const clean = value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !clean ||
    clean.includes("\0") ||
    clean.startsWith("/") ||
    clean.startsWith("~") ||
    /^[a-zA-Z]:/.test(clean) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(clean) ||
    clean.split("/").includes("..")
  )
    return undefined;
  return clean;
}

export function validateWorkerFileAccess(input: {
  policy: WorkspacePolicyPort;
  path: string;
  intent: "read" | "write" | "list" | "delete";
  kind: "read" | "write";
  filesInScope: readonly string[];
}): string {
  if (!input.policy || typeof input.policy.authorize !== "function")
    throw new Error(
      "Worker file access denied: workspace policy is required, fails closed",
    );
  if (
    (input.intent === "write" || input.intent === "delete") &&
    input.kind !== "write"
  )
    throw new Error(
      `Worker file access denied: ${input.intent} requires a write packet, read and write stay separated`,
    );
  const relative = normalizedRelative(input.path);
  if (!relative)
    throw new Error(
      `Worker file access denied: path must stay workspace relative: ${input.path}`,
    );
  const scope = input.filesInScope
    .map((entry) => normalizedRelative(entry))
    .filter((entry): entry is string => entry !== undefined);
  if (
    input.filesInScope.length > 0 &&
    scope.length !== input.filesInScope.length
  )
    throw new Error(
      "Worker file access denied: packet filesInScope contains an unsafe path",
    );
  if (scope.length === 0)
    throw new Error(
      `Worker file access denied: packet filesInScope is empty, ${input.intent} fails closed`,
    );
  const inScope = scope.some(
    (entry) =>
      relative === entry ||
      relative.startsWith(`${entry}/`) ||
      (input.intent === "list" && entry.startsWith(`${relative}/`)),
  );
  if (!inScope)
    throw new Error(
      `Worker file access denied: ${relative} is outside the packet filesInScope`,
    );
  return input.policy.authorize(relative, input.intent);
}

export interface PacketFileAccess {
  kind: "read" | "write";
  filesInScope: readonly string[];
  scopeHash: string;
  authorize(intent: "read" | "write" | "list" | "delete", path: string): string;
}

export function createPacketFileAccess(input: {
  policy: WorkspacePolicyPort;
  kind: "read" | "write";
  filesInScope: readonly string[];
  scopeHash: string;
}): PacketFileAccess {
  if (!input.policy || typeof input.policy.authorize !== "function")
    throw new Error(
      "Worker file access denied: workspace policy is required, fails closed",
    );
  const filesInScope = Object.freeze([...input.filesInScope]);
  return Object.freeze({
    kind: input.kind,
    filesInScope,
    scopeHash: input.scopeHash,
    authorize: (intent: "read" | "write" | "list" | "delete", path: string) =>
      validateWorkerFileAccess({
        policy: input.policy,
        path,
        intent,
        kind: input.kind,
        filesInScope,
      }),
  });
}

export interface ArtifactStorePort {
  put(id: string, content: string): void;
  get(id: string): string | undefined;
}

export function createMemoryArtifactStore(maxEntries = 128): ArtifactStorePort {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new Error("Artifact store maxEntries must be a positive integer");
  const entries = new Map<string, string>();
  return {
    put(id, content) {
      if (!entries.has(id) && entries.size >= maxEntries)
        throw new Error(
          `Artifact store cap ${maxEntries} reached, offloading fails closed`,
        );
      entries.set(id, content);
    },
    get(id) {
      return entries.get(id);
    },
  };
}

export interface ArtifactRef {
  artifactId: string;
  sha256: string;
  bytes: number;
  label: string;
  preview: string;
}

export type OffloadedOutput =
  | { inline: string; ref?: undefined }
  | { inline?: undefined; ref: ArtifactRef };

export interface ArtifactOffloader {
  offload(label: string, content: string): OffloadedOutput;
  retrieve(artifactId: string): string;
}

export function createArtifactOffloader(
  store: ArtifactStorePort,
  options: { maxInlineChars?: number; maxArtifactBytes?: number } = {},
): ArtifactOffloader {
  if (
    !store ||
    typeof store.put !== "function" ||
    typeof store.get !== "function"
  )
    throw new Error("Artifact offloading requires a store port, fails closed");
  const maxInlineChars = options.maxInlineChars ?? RESULT_CAPS.resultChars;
  const maxArtifactBytes = options.maxArtifactBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxInlineChars) || maxInlineChars < 1)
    throw new Error("Artifact maxInlineChars must be a positive integer");
  if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1)
    throw new Error("Artifact maxArtifactBytes must be a positive integer");
  const refs = new Map<string, ArtifactRef>();
  return {
    offload(label, content) {
      if (typeof content !== "string")
        throw new Error("Artifact offloading requires text content");
      if (content.length <= maxInlineChars) return { inline: content };
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > maxArtifactBytes)
        throw new Error(
          `Artifact offloading denied: ${bytes} bytes exceeds cap ${maxArtifactBytes}, fails closed`,
        );
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      const safeLabel =
        label
          .replace(/[^A-Za-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 64) || "output";
      const artifactId = `artifact:${safeLabel}:${sha256.slice(0, 32)}`;
      store.put(artifactId, content);
      const ref: ArtifactRef = {
        artifactId,
        sha256,
        bytes,
        label: safeLabel,
        preview: content.slice(0, 200),
      };
      refs.set(artifactId, ref);
      return { ref };
    },
    retrieve(artifactId) {
      const content = store.get(artifactId);
      if (content === undefined)
        throw new Error(
          `Artifact retrieval denied: unknown artifact ${artifactId}`,
        );
      const ref = refs.get(artifactId);
      if (ref) {
        const sha256 = createHash("sha256")
          .update(content, "utf8")
          .digest("hex");
        if (
          sha256 !== ref.sha256 ||
          Buffer.byteLength(content, "utf8") !== ref.bytes
        )
          throw new Error(
            `Artifact retrieval denied: hash mismatch for ${artifactId}`,
          );
      }
      return content;
    },
  };
}

export interface WorkerIsolationEnvelope {
  ledger: ExecutorPacket["ledger"];
  taskId: string;
  scopeHash: string;
  filteredState: Record<string, unknown>;
  childGrant: Omit<DelegationGrant, "sessionId" | "toolName">;
}

export function buildWorkerIsolationEnvelope(input: {
  packet: ExecutorPacket;
  parentState?: Record<string, unknown>;
  declaredStateKeys?: readonly string[];
  delegation: DelegationGrant;
  capability?: string;
}): WorkerIsolationEnvelope {
  const { packet } = input;
  if (
    !packet?.ledger?.runId ||
    !packet.ledger.planId ||
    !Number.isSafeInteger(packet.ledger.planVersion) ||
    !packet.task?.id ||
    !packet.scopeHash
  )
    throw new Error(
      "Worker isolation envelope requires Stage 4 packet with Stage 3 ledger identity and scopeHash, dispatch fails closed",
    );
  const capability = input.capability ?? "delegate";
  const childGrant = childDelegationGrant(input.delegation, capability);
  return {
    ledger: { ...packet.ledger },
    taskId: packet.task.id,
    scopeHash: packet.scopeHash,
    filteredState: filterParentStateForWorker(
      input.parentState,
      input.declaredStateKeys,
    ),
    childGrant: {
      grantId: childGrant.grantId,
      depth: childGrant.depth,
      maxDepth: childGrant.maxDepth,
      capabilities: childGrant.capabilities,
    },
  };
}
