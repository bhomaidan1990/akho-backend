import { assertValidTaskGraph } from "./graph";
import type { AgentTask } from "./types";

export type EvidenceSource =
  "user-request" | "repository-file" | "test" | "ci" | "external-reference";
export type EvidenceConfidence = "confirmed" | "partial";

export interface EvidenceReference {
  path?: string;
  line?: number;
  url?: string;
  testName?: string;
}

export interface EvidenceItem {
  claim: string;
  source: EvidenceSource;
  references: EvidenceReference[];
  confidence: EvidenceConfidence;
}

export interface TaskLedger {
  runId: string;
  planId: string;
  planVersion: number;
  facts: EvidenceItem[];
  unknowns: string[];
  assumptions: EvidenceItem[];
  constraints: string[];
  taskGraph: AgentTask[];
}

export interface TaskLedgerInput {
  runId: string;
  planId: string;
  planVersion: number;
  facts?: EvidenceItem[];
  unknowns?: string[];
  assumptions?: EvidenceItem[];
  constraints?: string[];
  taskGraph: AgentTask[];
}

const SOURCES = new Set<string>([
  "user-request",
  "repository-file",
  "test",
  "ci",
  "external-reference",
]);
const MAX_CLAIM_CHARS = 1000;
const MAX_REFERENCES = 16;
const MAX_ITEMS = 64;

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= max ? text : undefined;
}

export function validateEvidenceItem(item: EvidenceItem): string[] {
  const errors: string[] = [];
  if (!item || typeof item !== "object")
    return ["evidence item must be an object"];
  if (!cleanText(item.claim, MAX_CLAIM_CHARS))
    errors.push("evidence claim must be non-empty bounded text");
  if (!SOURCES.has(item.source))
    errors.push(`unknown evidence source: ${String(item.source)}`);
  if (item.confidence !== "confirmed" && item.confidence !== "partial")
    errors.push(`unknown evidence confidence: ${String(item.confidence)}`);
  if (!Array.isArray(item.references) || item.references.length === 0)
    errors.push("evidence item requires at least one reference");
  else if (item.references.length > MAX_REFERENCES)
    errors.push(`evidence item exceeds ${MAX_REFERENCES} references`);
  else {
    for (const ref of item.references) {
      if (!ref || typeof ref !== "object") {
        errors.push("evidence reference must be an object");
        continue;
      }
      const path = cleanText(ref.path, 300);
      const testName = cleanText(ref.testName, 300);
      if (!path && !ref.url && !testName)
        errors.push("evidence reference requires path, url, or testName");
      if (ref.path !== undefined && !path)
        errors.push("evidence path must be bounded text");
      if (path && (path.startsWith("/") || path.split("/").includes("..")))
        errors.push(`evidence path must stay workspace relative: ${path}`);
      if (ref.line !== undefined) {
        if (!path) errors.push("evidence line requires a path");
        if (!Number.isSafeInteger(ref.line) || ref.line < 1)
          errors.push("evidence line must be a positive integer");
      }
      if (ref.testName !== undefined && !testName)
        errors.push("evidence testName must be bounded text");
      if (ref.url !== undefined) {
        let parsed: URL | undefined;
        try {
          parsed = new URL(ref.url);
        } catch {
          errors.push(`evidence url is not a valid URL: ${String(ref.url)}`);
        }
        if (parsed) {
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
            errors.push("evidence url must use http or https");
          if (parsed.username || parsed.password)
            errors.push("evidence url must not embed credentials");
        }
      }
    }
  }
  return errors;
}

function copyEvidence(
  items: EvidenceItem[] | undefined,
  label: string,
): EvidenceItem[] {
  const list = items ?? [];
  if (!Array.isArray(list) || list.length > MAX_ITEMS)
    throw new Error(
      `TaskLedger ${label} must be an array of at most ${MAX_ITEMS} items`,
    );
  for (const item of list) {
    const errors = validateEvidenceItem(item);
    if (errors.length > 0)
      throw new Error(
        `Invalid TaskLedger ${label} evidence: ${errors.join("; ")}`,
      );
  }
  return list.map((item) => ({
    claim: cleanText(item.claim, MAX_CLAIM_CHARS)!,
    source: item.source,
    confidence: item.confidence,
    references: item.references.map((ref) => ({ ...ref })),
  }));
}

function copyTextList(items: string[] | undefined, label: string): string[] {
  const list = items ?? [];
  if (!Array.isArray(list) || list.length > MAX_ITEMS)
    throw new Error(
      `TaskLedger ${label} must be an array of at most ${MAX_ITEMS} items`,
    );
  return list.map((item) => {
    const text = cleanText(item, MAX_CLAIM_CHARS);
    if (!text)
      throw new Error(
        `TaskLedger ${label} entries must be non-empty bounded text`,
      );
    return text;
  });
}

export function createTaskLedger(input: TaskLedgerInput): TaskLedger {
  const runId = cleanText(input?.runId, 200);
  const planId = cleanText(input?.planId, 200);
  if (!runId) throw new Error("TaskLedger requires a non-empty runId");
  if (!planId) throw new Error("TaskLedger requires a non-empty planId");
  if (!Number.isSafeInteger(input.planVersion) || input.planVersion < 1)
    throw new Error("TaskLedger planVersion must be a positive integer");
  if (!Array.isArray(input.taskGraph) || input.taskGraph.length === 0)
    throw new Error("TaskLedger requires a non-empty taskGraph");
  assertValidTaskGraph(input.taskGraph);
  const assumptions = copyEvidence(input.assumptions, "assumptions");
  if (assumptions.some((item) => item.confidence !== "partial"))
    throw new Error(
      "TaskLedger assumptions are educated guesses and must stay partial confidence",
    );
  return {
    runId,
    planId,
    planVersion: input.planVersion,
    facts: copyEvidence(input.facts, "facts"),
    unknowns: copyTextList(input.unknowns, "unknowns"),
    assumptions,
    constraints: copyTextList(input.constraints, "constraints"),
    taskGraph: input.taskGraph.map((task) => ({
      ...task,
      dependencies: [...task.dependencies],
      acceptanceCriteria: [...task.acceptanceCriteria],
      requiredCapabilities: [...task.requiredCapabilities],
      ...(task.writeCapabilities
        ? { writeCapabilities: [...task.writeCapabilities] }
        : {}),
    })),
  };
}

export function reviseTaskLedger(
  previous: TaskLedger,
  patch: Omit<TaskLedgerInput, "runId" | "planId">,
): TaskLedger {
  if (
    !Number.isSafeInteger(patch.planVersion) ||
    patch.planVersion <= previous.planVersion
  )
    throw new Error(
      `TaskLedger revision planVersion must exceed ${previous.planVersion}, got ${String(patch.planVersion)}`,
    );
  return createTaskLedger({
    ...patch,
    runId: previous.runId,
    planId: previous.planId,
  });
}
