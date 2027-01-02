// Design adapted from aaif-goose/goose (Apache-2.0), memory extension and
// chatrecall. Reimplemented in TypeScript for Continue; no goose branding.
import { ToolImpl } from ".";
import { MAX_INJECTED_MEMORY_CHARS } from "../../modules/context/assembly";
import type { MemoryScope } from "../../internal/contracts/memory";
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
    (!allowPersonal && value === "personal")
  ) {
    throw new Error(
      "Invalid memory scope. Use workspace, project, agent:<id>, task:<id>" +
        (allowPersonal ? ", personal" : "") +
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
    taskId?: string;
    runId?: string;
  };
}): string {
  const source = fact.provenance;
  const reference = source?.repository
    ? ` ref=${source.repository}${source.commit ? `@${source.commit}` : ""}${source.path ? `:${source.path}` : ""}${source.startLine ? `:${source.startLine}${source.endLine && source.endLine !== source.startLine ? `-${source.endLine}` : ""}` : ""}`
    : "";
  const from = fact.validFrom !== undefined ? new Date(fact.validFrom).toISOString() : "unknown";
  const to = fact.validTo !== undefined ? new Date(fact.validTo).toISOString() : "current";
  return `- [${fact.id}; status=${fact.evidenceStatus ?? "legacy_unverified"}; confidence=${(fact.confidence ?? 0.5).toFixed(2)}; source=${source?.kind ?? "unknown"}; valid=${from}..${to}${reference}${source?.sessionTitle ? `; session=${source.sessionTitle}` : ""}${source?.taskId ? `; task=${source.taskId}` : ""}${source?.runId ? `; run=${source.runId}` : ""}] ${fact.text}`;
}

export const rememberFactImpl: ToolImpl = async (args, { ide }) => {
  const fact = getStringArg(args, "fact");
  const scope = memoryScopeArg(args);
  // Scoped agent/task memory is isolated in separate local files. Personal
  // preferences remain controlled through Settings; legacy is read-only.
  const stored = (await getMemoryStore(ide)).add(fact, "tool", scope, {
    evidenceStatus: "user_confirmed",
    confidence: 1,
    provenance: { kind: "memory_tool", recordedAt: Date.now() },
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
  const requestedScope = getOptionalStringArg(args, "scope")?.trim();
  const scope = requestedScope
    ? memoryScopeArg({ ...((args ?? {}) as Record<string, unknown>), scope: requestedScope }, true, true)
    : undefined;
  const asOf = asOfArg(args);
  const facts = (await getMemoryStore(ide)).recall(query, {
    ...(scope ? { scope } : {}),
    ...(asOf === undefined ? {} : { asOf }),
  });
  return [
    {
      name: "Memory",
      description: "Stored memory facts with source, evidence status and temporal validity",
      content:
        facts.length === 0
          ? "No matching facts in this scope and validity interval."
          : facts
              .map(formatMemoryFact)
              .join("\n")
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
