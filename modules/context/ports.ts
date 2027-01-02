import type {
  ChatContextWindow,
  ChatMessage,
  IDE,
  ILLM,
  LLMFullCompletionOptions,
} from "../../index.js";
import type { MemoryProvenance, MemoryEvidenceStatus } from "../../internal/contracts/memory";
import type { ContextWindow, ContextWindowInput } from "./window";

export interface MemoryFactLike {
  id: string;
  text: string;
  updatedAt: number;
  createdAt?: number;
  validFrom?: number;
  validTo?: number;
  source?: string;
  evidenceStatus?: MemoryEvidenceStatus;
  confidence?: number;
  provenance?: MemoryProvenance;
}

export interface MemoryStoreLike {
  enabled: boolean;
  capture(text: string): void;
  recall(): MemoryFactLike[];
}

export interface MemoryRetrievalPort {
  store(ide: IDE): Promise<MemoryStoreLike>;
  isSecret(text: string): boolean;
  embed(texts: string[]): Promise<number[][]>;
}

export interface SkillSummary {
  name: string;
  metadata?: Record<string, string>;
  content?: string;
}

export interface SkillRetrievalPort {
  list(ide: IDE): Promise<SkillSummary[]>;
  load(ide: IDE, skillName: string): Promise<SkillSummary | undefined>;
  rankExact(skills: SkillSummary[], query: string): string[];
  normalize(text: string): string;
  truncate(content: string): string;
}

export interface TokenCountingPort {
  count(model: string, message: ChatMessage): number;
}

export interface ContextWindowPort {
  resolve(input: ContextWindowInput): ContextWindow;
}

export interface AssemblyInputs {
  messages: ChatMessage[];
  ide: IDE;
  model: Pick<ILLM, "compileChatMessages" | "model">;
  options: LLMFullCompletionOptions;
  composerText?: string;
  mode: "compile" | "stream" | "precompiled";
  window?: ChatContextWindow;
  recallText?: string;
}

export interface ContextAssemblyPorts {
  memory: MemoryRetrievalPort;
  skills: SkillRetrievalPort;
  tokens: TokenCountingPort;
  window: ContextWindowPort;
}
