export type MemoryScope =
  | "workspace"
  | "project"
  | "personal"
  | "user"
  | "legacy"
  | `agent:${string}`
  | `task:${string}`;

export type MemoryEvidenceStatus =
  | "user_confirmed"
  | "model_proposed"
  | "agent_inferred"
  | "legacy_unverified";

export interface MemoryProvenance {
  kind: string;
  recordedAt: number;
  sessionId?: string;
  sessionTitle?: string;
  taskId?: string;
  runId?: string;
  repository?: string;
  commit?: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  quote?: string;
}

export interface MemoryFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Where the fact came from: "gui", "tool", "automatic", "session", or another source. */
  source?: string;
  sessionId?: string;
  /** Start of this version's validity interval (inclusive). */
  validFrom?: number;
  /** End of this version's validity interval (exclusive). Missing means current. */
  validTo?: number;
  /** Previous version in a correction chain. */
  replacesId?: string;
  evidenceStatus?: MemoryEvidenceStatus;
  confidence?: number;
  provenance?: MemoryProvenance;
}

export interface MemoryWriteMetadata {
  evidenceStatus?: MemoryEvidenceStatus;
  confidence?: number;
  provenance?: MemoryProvenance;
}

export interface MemoryRecallOptions {
  scope?: MemoryScope;
  asOf?: number;
  evidenceStatus?: MemoryEvidenceStatus | MemoryEvidenceStatus[];
  source?: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  repository?: string;
  path?: string;
  minConfidence?: number;
}

export interface MemorySuggestion {
  id: string;
  text: string;
  sessionId: string;
  sessionTitle: string;
  createdAt?: number;
  evidenceStatus?: "model_proposed";
  provenance?: MemoryProvenance;
  replaces?: Pick<MemoryFact, "id" | "text">;
}
