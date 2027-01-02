// Design adapted from aaif-goose/goose (Apache-2.0), memory extension and
// chatrecall. Reimplemented in TypeScript for Continue; no goose branding.
import { ToolImpl } from ".";
import {
  MAX_INJECTED_MEMORY_CHARS,
  MEMORY_EMBED_TIMEOUT_MS,
} from "../../modules/context/assembly";
import type {
  MemoryRecallOptions,
  MemoryScope,
  MemoryEvidenceStatus,
  MemoryFact,
} from "../../internal/contracts/memory";
import { defaultContextPorts } from "../../context/defaultContextPorts";
import { detectSecret, getMemoryStore } from "../../memory/memoryStore";
import historyManager from "../../util/history";
import { getOptionalStringArg, getStringArg } from "../parseArgs";

const MEMORY_SCOPE_PATTERN = /^(?:workspace|project|personal|user|legacy|agent:[A-Za-z0-9][A-Za-z0-9._-]{0,79}|task:[A-Za-z0-9][A-Za-z0-9._-]{0,79})$/;

function memoryScopeArg(
  args: unknown,
  allowLegacy = false,
  allowPersonal = false,
): MemoryScope {
  const value = getOptionalStringArg(args, "scope")?.trim() || "workspace";
  if (
    !MEMORY_SCOPE_PATTERN.test(value) ||
    (!allowLegacy && value === "legacy") ||
    (!allowPersonal && (value === "personal" || value === "user"))
  ) {
    throw new Error(
      "Invalid memory scope. Use workspace, project, agent:<id>, task:<id>" +
        (allowPersonal ? ", personal/user" : "") +
        (allowLegacy ? ", or legacy (read only)" : "") +
        ".",
    );
  }
  return value as MemoryScope;
}

function asOfArg(args: unknown): number | undefined {
  const value = getOptionalStringArg(args, "asOf");
  if (!value) return undefined;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    throw new Error("asOf must be an ISO-8601 timestamp.");
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("asOf must be an ISO-8601 timestamp.");
  }
  return parsed;
}

const MEMORY_EVIDENCE_STATUSES = [
  "user_confirmed",
  "agent_inferred",
  "legacy_unverified",
] as const;

function memoryRecallOptions(args: unknown): MemoryRecallOptions {
  const values = args as Record<string, unknown> | undefined;
  const requestedScope = getOptionalStringArg(args, "scope")?.trim();
  const scope = requestedScope
    ? memoryScopeArg(values, true, true)
    : undefined;
  const statusValue = getOptionalStringArg(args, "evidenceStatus");
  if (
    statusValue &&
    !MEMORY_EVIDENCE_STATUSES.includes(statusValue as MemoryEvidenceStatus)
  ) {
    throw new Error(
      `evidenceStatus must be one of: ${MEMORY_EVIDENCE_STATUSES.join(", ")}.`,
    );
  }
  const minimum = getOptionalStringArg(args, "minConfidence");
  const minConfidence = minimum === undefined ? undefined : Number(minimum);
  if (
    minConfidence !== undefined &&
    (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1)
  ) {
    throw new Error("minConfidence must be a number between 0 and 1.");
  }
  const asOf = asOfArg(args);
  const optional = (key: string) => getOptionalStringArg(args, key)?.trim();
  const source = optional("source");
  const sessionId = optional("sessionId");
  const taskId = optional("taskId");
  const runId = optional("runId");
  const repository = optional("repository");
  const path = optional("path");
  return {
    ...(scope ? { scope } : {}),
    ...(asOf === undefined ? {} : { asOf }),
    ...(statusValue
      ? { evidenceStatus: statusValue as MemoryEvidenceStatus }
      : {}),
    ...(source ? { source } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
    ...(repository ? { repository } : {}),
    ...(path ? { path } : {}),
    ...(minConfidence === undefined ? {} : { minConfidence }),
  };
}

async function semanticMemoryMatches(
  query: string,
  facts: MemoryFact[],
): Promise<MemoryFact[]> {
  if (!query.trim() || facts.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const embed = defaultContextPorts().memory.embed;
    const vectors = await Promise.race([
      embed([query, ...facts.slice(0, 100).map(({ text }) => text)]),
      new Promise<number[][]>((resolve) => {
        timer = setTimeout(resolve, MEMORY_EMBED_TIMEOUT_MS, []);
        timer.unref?.();
      }),
    ]);
    if (vectors.length < 2) return [];
    const [target, ...factVectors] = vectors;
    if (!target?.length) return [];
    return facts
      .slice(0, factVectors.length)
      .map((fact, index) => {
        const vector = factVectors[index];
        if (!vector || vector.length !== target.length) {
          return { fact, score: -Infinity };
        }
        const dot = vector.reduce(
          (sum, value, dimension) => sum + value * target[dimension],
          0,
        );
        const targetNorm = Math.sqrt(
          target.reduce((sum, value) => sum + value * value, 0),
        );
        const vectorNorm = Math.sqrt(
          vector.reduce((sum, value) => sum + value * value, 0),
        );
        const score =
          targetNorm > 0 && vectorNorm > 0
            ? dot / (targetNorm * vectorNorm)
            : -Infinity;
        return { fact, score };
      })
      .filter(({ score }) => score >= 0.25)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(({ fact }) => fact);
  } catch {
    // Semantic recall is an enhancement; lexical matches remain available.
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function formatMemoryFact(fact: {
  id: string;
  text: string;
  validFrom?: number;
  validTo?: number;
  evidenceStatus?: string;
  confidence?: number;
  provenance?: {
    kind?: string;
    recordedAt?: number;
    sessionTitle?: string;
    repository?: string;
    commit?: string;
    path?: string;
    startLine?: number;
    endLine?: number;
    quote?: string;
    taskId?: string;
    runId?: string;
  };
}): string {
  const source = fact.provenance;
  const reference = source?.repository
    ? ` ref=${source.repository}${source.commit ? `@${source.commit}` : ""}${source.path ? `:${source.path}` : ""}${source.startLine ? `:${source.startLine}${source.endLine && source.endLine !== source.startLine ? `-${source.endLine}` : ""}` : ""}`
    : "";
  const quote = source?.quote ? `; quote=${source.quote.slice(0, 240)}` : "";
  const from = fact.validFrom !== undefined ? new Date(fact.validFrom).toISOString() : "unknown";
  const to = fact.validTo !== undefined ? new Date(fact.validTo).toISOString() : "current";
  return `- [${fact.id}; status=${fact.evidenceStatus ?? "legacy_unverified"}; confidence=${(fact.confidence ?? 0.5).toFixed(2)}; source=${source?.kind ?? "unknown"}; valid=${from}..${to}${reference}${source?.sessionTitle ? `; session=${source.sessionTitle}` : ""}${source?.taskId ? `; task=${source.taskId}` : ""}${source?.runId ? `; run=${source.runId}` : ""}${quote}] ${fact.text}`;
}

export const rememberFactImpl: ToolImpl = async (args, { ide, sessionId }) => {
  const fact = getStringArg(args, "fact");
  const scope = memoryScopeArg(args);
  // Scoped agent/task memory is isolated in separate local files. Personal
  // preferences remain controlled through Settings; legacy is read-only.
  const stored = (await getMemoryStore(ide)).add(fact, "tool", scope, {
    evidenceStatus: "user_confirmed",
    confidence: 1,
    provenance: {
      kind: "memory_tool",
      recordedAt: Date.now(),
      ...(sessionId ? { sessionId } : {}),
    },
  });
  return [
    {
      name: "Memory",
      description: "Stored memory fact with provenance",
      content: formatMemoryFact(stored),
    },
  ];
};

export const recallMemoryImpl: ToolImpl = async (args, { ide }) => {
  const query = getOptionalStringArg(args, "query");
  const filters = memoryRecallOptions(args);
  const store = await getMemoryStore(ide);
  const lexical = store.recall(query, filters);
  const candidates = query ? store.recall(undefined, filters) : [];
  const semantic = query
    ? await semanticMemoryMatches(query, candidates)
    : [];
  const byId = new Map<string, MemoryFact>();
  for (const fact of [...lexical, ...semantic, ...(query ? [] : candidates)]) {
    if (!byId.has(fact.id)) byId.set(fact.id, fact);
  }
  const facts = [...byId.values()];
  return [
    {
      name: "Memory",
      description: "Local lexical and semantic memory results with source, evidence status and temporal validity",
      content:
        facts.length === 0
          ? "No matching facts in this scope and validity interval."
          : facts
              .map(formatMemoryFact)
              .join("\\n")
              .slice(0, MAX_INJECTED_MEMORY_CHARS),
    },
  ];
};

export const forgetFactImpl: ToolImpl = async (args, { ide }) => {
  const id = getStringArg(args, "id");
  const scope = memoryScopeArg(args);
  const store = await getMemoryStore(ide);
  store.requireEnabled();
  const deleted = store.delete(id, scope);
  return [
    {
      name: "Memory",
      description: "Deleted memory fact and its correction history",
      content: deleted
        ? `Forgot memory fact ${id} and its correction history in scope ${scope}.`
        : `No memory fact with id ${id} exists in scope ${scope}.`,
    },
  ];
};

export const searchSessionsImpl: ToolImpl = async (args, { ide }) => {
  const query = getStringArg(args, "query");
  const store = await getMemoryStore(ide);
  store.requireEnabled();
  const results = historyManager
    .search(query, 20, store.workspaceKey)
    .filter((result) => !detectSecret(`${result.title} ${result.snippet}`))
    .map((result) => ({
      ...result,
      summary: store.sessionSummary(result.sessionId),
    }));
  return [
    {
      name: "Past sessions",
      description: "Session search results",
      content:
        results.length === 0
          ? `No past sessions match "${query}".`
          : results
              .map(
                (result) =>
                  `- "${result.title}" (${result.matchCount} match${
                    result.matchCount === 1 ? "" : "es"
                  }): ${result.summary ? `${result.summary} ` : ""}${result.snippet}`,
              )
              .join("\n"),
    },
  ];
};














































































































































































































































































































































































































































    const output = result.map(({ content }) => content).join("\n");