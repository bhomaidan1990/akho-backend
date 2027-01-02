import { detectSecret } from "../shared/contracts/secretScreen.js";

export { detectSecret };

// Design adapted from aaif-goose/goose (Apache-2.0), memory extension
// (crates/goose-mcp/src/memory). Reimplemented in TypeScript for Continue;
// no goose branding. Facts are stored locally in ~/.continue/memory.json.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { getMemoryFilePath } from "../util/paths.js";
import type { BaseSessionMetadata, IDE } from "../index";
import type {
  MemoryFact,
  MemoryScope,
  MemorySuggestion,
  MemoryWriteMetadata,
  MemoryRecallOptions,
  MemoryProvenance,
  MemoryEvidenceStatus,
} from "../internal/contracts/memory";

export type { MemoryFact };

export interface LearnedFact {
  text: string;
  replacesId?: string;
}

interface LearnedSession {
  summary: string;
  messageCount: number;
  dismissed: string[];
}

interface MemoryData {
  enabled: boolean;
  enabledAt: number;
  facts: MemoryFact[];
  sessions: Record<string, LearnedSession>;
  suggestions: MemorySuggestion[];
}

const emptyMemory = (): MemoryData => ({
  enabled: false,
  enabledAt: 0,
  facts: [],
  sessions: {},
  suggestions: [],
});

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

let memoryEmbedder: ((texts: string[]) => Promise<number[][]>) | undefined;

export function setMemoryEmbedder(
  embedder: (texts: string[]) => Promise<number[][]>,
) {
  memoryEmbedder = embedder;
}

export function getMemoryEmbedder() {
  return memoryEmbedder;
}

export const MAX_MEMORY_FACT_LENGTH = 2000;
export const MAX_MEMORY_FACTS = 500;

export class MemorySecretError extends Error {
  constructor(label: string) {
    super(
      `Refusing to store this in memory: it looks like it contains a ${label}. ` +
        `Memory is plain local JSON; keep secrets in ` +
        `~/.continue/.env or a secret manager instead.`,
    );
    this.name = "MemorySecretError";
  }
}

function validateFactText(text: string): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    throw new Error("Memory fact must not be empty");
  }
  if (trimmed.length > MAX_MEMORY_FACT_LENGTH) {
    throw new Error(
      `Memory fact is too long (${trimmed.length} > ${MAX_MEMORY_FACT_LENGTH} characters)`,
    );
  }
  const secret = detectSecret(trimmed);
  if (secret) {
    throw new MemorySecretError(secret);
  }
  return trimmed;
}

function safeProvenanceText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, limit) : undefined;
}

function normalizeProvenance(
  value: unknown,
  source: unknown,
  recordedAt: number,
  fallbackSessionId?: string,
): MemoryProvenance {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const kind =
    safeProvenanceText(raw.kind, 80) ??
    (source === "automatic"
      ? "direct_user_input"
      : source === "session"
        ? "session_review"
        : source === "tool"
          ? "memory_tool"
          : source === "gui"
            ? "settings"
            : "legacy_record");
  const provenance: MemoryProvenance = {
    kind,
    recordedAt:
      typeof raw.recordedAt === "number" && Number.isFinite(raw.recordedAt)
        ? raw.recordedAt
        : recordedAt,
  };
  const fields: Array<[keyof MemoryProvenance, unknown, number]> = [
    ["sessionId", raw.sessionId ?? fallbackSessionId, 120],
    ["sessionTitle", raw.sessionTitle, 200],
    ["taskId", raw.taskId, 120],
    ["runId", raw.runId, 120],
    ["repository", raw.repository, 200],
    ["commit", raw.commit, 64],
    ["path", raw.path, 500],
    ["quote", raw.quote, 1_000],
  ];
  for (const [key, value, limit] of fields) {
    const safe = safeProvenanceText(value, limit);
    if (safe && !detectSecret(safe)) {
      Object.assign(provenance, { [key]: safe });
    }
  }
  for (const key of ["startLine", "endLine"] as const) {
    const line = raw[key];
    if (typeof line === "number" && Number.isSafeInteger(line) && line > 0) {
      provenance[key] = line;
    }
  }
  return provenance;
}

function normalizedConfidence(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : fallback;
}

function normalizeFact(value: any): MemoryFact | undefined {
  if (
    !value ||
    typeof value.id !== "string" ||
    typeof value.text !== "string" ||
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    typeof value.updatedAt !== "number" ||
    !Number.isFinite(value.updatedAt)
  ) {
    return undefined;
  }
  const validFrom =
    typeof value.validFrom === "number" && Number.isFinite(value.validFrom)
      ? value.validFrom
      : value.createdAt;
  const statusValues: MemoryEvidenceStatus[] = [
    "user_confirmed",
    "model_proposed",
    "agent_inferred",
    "legacy_unverified",
  ];
  const evidenceStatus = statusValues.includes(value.evidenceStatus)
    ? value.evidenceStatus
    : ["gui", "tool", "automatic", "session"].includes(value.source)
      ? "user_confirmed"
      : "legacy_unverified";
  const provenance = normalizeProvenance(
    value.provenance,
    value.source,
    value.createdAt,
    typeof value.sessionId === "string" ? value.sessionId : undefined,
  );
  const confidence = normalizedConfidence(
    value.confidence,
    evidenceStatus === "user_confirmed" ? 1 : 0.5,
  );
  const validTo =
    typeof value.validTo === "number" && Number.isFinite(value.validTo)
      ? value.validTo
      : undefined;
  return {
    ...value,
    validFrom,
    evidenceStatus,
    confidence,
    provenance,
    ...(validTo === undefined ? {} : { validTo }),
  };
}

function validAt(fact: MemoryFact, asOf: number): boolean {
  const validFrom = fact.validFrom ?? fact.createdAt;
  return validFrom <= asOf && (fact.validTo === undefined || asOf < fact.validTo);
}

function writeProvenance(
  source: string,
  now: number,
  options: MemoryWriteMetadata,
): MemoryProvenance {
  return normalizeProvenance(options.provenance, source, now);
}

function durableFact(input: string, stored = false) {
  if (
    input.length > MAX_MEMORY_FACT_LENGTH ||
    /[\r\n?`<>]|https?:\/\//i.test(input) ||
    detectSecret(input)
  )
    return;
  const statement = input
    .trim()
    .replace(/^(?:actually|correction|from now on)[,:]?\s+/i, "")
    .replace(/[.!]$/, "");
  const text = statement
    .replace(/^(?:please\s+)?remember(?:\s+that)?[:,]?\s+/i, "")
    .trim();
  if (
    !text ||
    /[.!]\s|\b(?:today|right now|temporarily|for now|this once)\b/i.test(text)
  )
    return;
  const subject = text.match(
    /^((?:my|our) [\w -]+?|(?:the |this )?(?:repo|repository|project|workspace|package manager|test command|build command|default branch)) (?:is|are|uses?|runs? on) (?:now )?(.+)$/i,
  );
  const preference = text.match(/^(i|we) (?:now )?(prefer|use|like) (.+)$/i);
  if (!stored && !subject && !preference && text === statement) return;
  const value = (subject?.[2] ?? preference?.[3] ?? text).toLowerCase();
  const categories = [
    ["package manager", /\b(?:pnpm|npm|yarn|bun)\b/],
    ["indentation", /\b(?:\d+ )?(?:tabs?|spaces?)\b/],
    [
      "programming language",
      /\b(?:typescript|javascript|python|ruby|rust|java|golang)\b/,
    ],
    [
      "response language",
      /\b(?:english|german|french|spanish|arabic|chinese|japanese|italian)\b/,
    ],
    ["response style", /\b(?:concise|brief|short|verbose|detailed|terse)\b/],
  ] as const;
  const field = subject?.[1].toLowerCase().replace(/^(?:our|the|this) /, "");
  if (field && !/^(?:repo|repository|project|workspace)$/.test(field)) {
    return { text, key: field };
  }
  const actor = preference
    ? `${preference[1]} ${preference[2]}`.toLowerCase()
    : field
      ? "we use"
      : "remember";
  const topic = categories.find(([, pattern]) => pattern.test(value));
  const qualifier = topic
    ? value.replace(topic[1], topic[0])
    : value.replace(/\s+v?\d[\d.]*$/, "");
  return { text, key: `${actor}:${qualifier}` };
}

export class MemoryStore {
  constructor(private filepath: string) {}

  get workspaceKey() {
    return path.basename(this.filepath, ".json");
  }

  private file(scope: MemoryScope) {
    if (scope === "workspace" || scope === "project") return this.filepath;
    if (scope === "personal" || scope === "user")
      return path.join(path.dirname(this.filepath), "personal.json");
    if (scope === "legacy")
      return path.join(path.dirname(this.filepath), "..", "memory.json");
    const scoped = /^(agent|task):([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/.exec(scope);
    if (scoped) {
      const digest = crypto
        .createHash("sha256")
        .update(scoped[2])
        .digest("hex")
        .slice(0, 32);
      return path.join(
        path.dirname(this.filepath),
        "scoped",
        `${scoped[1]}-${digest}.json`,
      );
    }
    throw new Error("Unknown memory scope");
  }

  private read(scope: MemoryScope = "workspace"): MemoryData {
    const filepath = this.file(scope);
    const empty = emptyMemory();
    if (!fs.existsSync(filepath)) {
      return empty;
    }
    const raw = fs.readFileSync(filepath, "utf8");
    if (!raw.trim()) {
      return empty;
    }
    try {
      const parsed = JSON.parse(raw);
      const facts = Array.isArray(parsed) ? parsed : parsed?.facts;
      if (!Array.isArray(facts)) {
        throw new Error("memory file has no facts array");
      }
      return {
        enabled: parsed.enabled === true,
        enabledAt: parsed.enabledAt ?? 0,
        sessions: parsed.sessions ?? {},
        suggestions: parsed.suggestions ?? [],
        facts: facts.flatMap((fact: unknown) => {
          const normalized = normalizeFact(fact);
          return normalized ? [normalized] : [];
        }),
      };
    } catch (e) {
      // Never silently destroy user data: move the corrupt file aside.
      const backup = `${filepath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(filepath, backup);
        console.warn(
          `Memory file ${filepath} was unreadable (${e}); moved to ${backup}`,
        );
      } catch {
        console.warn(`Memory file ${filepath} was unreadable: ${e}`);
      }
      return empty;
    }
  }

  private write(scope: MemoryScope, data: MemoryData): void {
    const filepath = this.file(scope);
    fs.mkdirSync(path.dirname(filepath), { recursive: true });
    const tmp = `${filepath}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 2, ...data }, undefined, 2),
      {
        mode: 0o600,
      },
    );
    fs.renameSync(tmp, filepath);
    try {
      fs.chmodSync(filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
  }

  get enabled() {
    return this.read().enabled;
  }

  setEnabled(enabled: boolean) {
    if (typeof enabled !== "boolean")
      throw new Error("Expected a memory switch value");
    const data = this.read();
    if (enabled && !data.enabled) data.enabledAt = Date.now();
    this.write("workspace", { ...data, enabled });
    return enabled;
  }

  requireEnabled() {
    if (!this.enabled) throw new Error("Memory is off for this workspace");
  }

  list(
    query?: string,
    scope: MemoryScope = "workspace",
    asOf?: number,
  ): MemoryFact[] {
    const data = this.read(scope);
    // A logical millisecond is advanced if two corrections share the same
    // wall-clock tick. For "now" queries, use the latest stored version
    // boundary so the just-written correction is immediately current.
    const latestVersionTime = data.facts.reduce(
      (latest, fact) => Math.max(latest, fact.validFrom ?? fact.createdAt),
      0,
    );
    const effectiveAsOf =
      asOf === undefined ? Math.max(Date.now(), latestVersionTime) : asOf;
    const facts = data.facts
      .filter((fact) => validAt(fact, effectiveAsOf))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const q = query?.trim().toLowerCase();
    if (!q) return facts;
    const terms = q.split(/\s+/).filter(Boolean);
    return facts.filter((fact) => {
      const haystack = fact.text.toLowerCase();
      return terms.every((term) => {
        if (!/[\p{L}\p{N}]/u.test(term)) return haystack.includes(term);
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(
          `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`,
          "u",
        ).test(haystack);
      });
    });
  }

  recall(query?: string, options: MemoryRecallOptions = {}) {
    if (!this.enabled) return [];
    const asOf = Number.isFinite(options.asOf) ? options.asOf : undefined;
    const scopes: MemoryScope[] = options.scope
      ? [options.scope]
      : ["workspace", "personal"];
    const statuses = options.evidenceStatus
      ? new Set(
          Array.isArray(options.evidenceStatus)
            ? options.evidenceStatus
            : [options.evidenceStatus],
        )
      : undefined;
    const contains = (actual: string | undefined, expected: string | undefined) =>
      !expected || actual?.toLowerCase().includes(expected.toLowerCase()) === true;
    const minimumConfidence =
      typeof options.minConfidence === "number" &&
      Number.isFinite(options.minConfidence)
        ? Math.max(0, Math.min(1, options.minConfidence))
        : undefined;
    const seen = new Set<string>();
    return scopes
      .flatMap((scope) => this.list(query, scope, asOf))
      .filter((fact) => {
        // Proposals live in the review queue, not the retrievable fact set.
        if (fact.evidenceStatus === "model_proposed") return false;
        if (statuses && !statuses.has(fact.evidenceStatus ?? "legacy_unverified"))
          return false;
        if (
          minimumConfidence !== undefined &&
          (fact.confidence ?? 0) < minimumConfidence
        )
          return false;
        if (
          options.source &&
          !contains(fact.source, options.source) &&
          !contains(fact.provenance?.kind, options.source)
        )
          return false;
        if (options.sessionId && fact.provenance?.sessionId !== options.sessionId)
          return false;
        if (options.taskId && fact.provenance?.taskId !== options.taskId)
          return false;
        if (options.runId && fact.provenance?.runId !== options.runId)
          return false;
        if (!contains(fact.provenance?.repository, options.repository)) return false;
        if (!contains(fact.provenance?.path, options.path)) return false;
        const key = fact.text.trim().toLowerCase();
        if (seen.has(key) || detectSecret(fact.text)) return false;
        seen.add(key);
        return true;
      });
  }

  capture(input: string) {
    if (!this.enabled) return;
    const fact = durableFact(input);
    if (!fact) return;
    const previous = this.list().find(
      (item) =>
        item.source === "automatic" &&
        durableFact(item.text, true)?.key === fact.key,
    );
    if (previous) {
      if (previous.text.toLowerCase() !== fact.text.toLowerCase())
        this.update(previous.id, fact.text, "workspace", "automatic", {
          evidenceStatus: "user_confirmed",
          provenance: { kind: "direct_user_input", recordedAt: Date.now() },
        });
    } else {
      this.add(fact.text, "automatic", "workspace", {
        evidenceStatus: "user_confirmed",
        provenance: { kind: "direct_user_input", recordedAt: Date.now() },
      });
    }
  }


  add(
    text: string,
    source: string = "gui",
    scope: MemoryScope = "workspace",
    options: MemoryWriteMetadata = {},
  ): MemoryFact {
    const trimmed = validateFactText(text);
    this.requireEnabled();
    if (scope === "legacy") throw new Error("Legacy memory is review only");
    const data = this.read(scope);
    const now = Date.now();
    const latestVersionTime = data.facts.reduce(
      (latest, fact) => Math.max(latest, fact.validFrom ?? fact.createdAt),
      0,
    );
    const validFrom = Math.max(now, latestVersionTime);
    const existing = data.facts.find(
      (fact) =>
        validAt(fact, validFrom) &&
        fact.text.toLowerCase() === trimmed.toLowerCase(),
    );
    if (existing) {
      if (
        existing.evidenceStatus === "model_proposed" &&
        (options.evidenceStatus ?? "user_confirmed") === "user_confirmed"
      ) {
        existing.evidenceStatus = "user_confirmed";
        existing.confidence = normalizedConfidence(options.confidence, 1);
        existing.provenance = writeProvenance(source, now, options);
        existing.updatedAt = now;
        this.write(scope, data);
      }
      return existing;
    }
    if (data.facts.length >= MAX_MEMORY_FACTS) {
      throw new Error(
        `Memory is full (${MAX_MEMORY_FACTS} facts); delete some facts first`,
      );
    }
    const fact: MemoryFact = {
      id: crypto.randomUUID(),
      text: trimmed,
      createdAt: now,
      updatedAt: now,
      validFrom,
      source,
      evidenceStatus: options.evidenceStatus ?? "user_confirmed",
      confidence: normalizedConfidence(options.confidence, 1),
      provenance: writeProvenance(source, now, options),
    };
    data.facts.push(fact);
    this.write(scope, data);
    return fact;
  }

  update(
    id: string,
    text: string,
    scope: MemoryScope = "workspace",
    source = "gui",
    options: MemoryWriteMetadata = {},
  ): MemoryFact {
    const trimmed = validateFactText(text);
    this.requireEnabled();
    if (scope === "legacy") throw new Error("Legacy memory is review only");
    const data = this.read(scope);
    const previous = data.facts.find((fact) => fact.id === id);
    const isCurrent = this.list(undefined, scope).some((fact) => fact.id === id);
    if (!previous || !isCurrent) {
      throw new Error(`Active memory fact ${id} not found`);
    }
    if (sameText(previous.text, trimmed)) {
      if (
        previous.evidenceStatus === "model_proposed" &&
        (options.evidenceStatus ?? "user_confirmed") === "user_confirmed"
      ) {
        previous.evidenceStatus = "user_confirmed";
        previous.confidence = normalizedConfidence(options.confidence, 1);
        previous.provenance = writeProvenance(source, Date.now(), options);
        this.write(scope, data);
      }
      return previous;
    }
    const now = Date.now();
    const latestVersionTime = data.facts.reduce(
      (latest, fact) => Math.max(latest, fact.validFrom ?? fact.createdAt),
      0,
    );
    const validFrom = Math.max(
      now,
      (previous.validFrom ?? previous.createdAt) + 1,
      latestVersionTime,
    );
    previous.validTo = validFrom;
    previous.updatedAt = now;
    const fact: MemoryFact = {
      id: crypto.randomUUID(),
      text: trimmed,
      createdAt: now,
      updatedAt: now,
      validFrom,
      source,
      replacesId: previous.id,
      evidenceStatus: options.evidenceStatus ?? "user_confirmed",
      confidence: normalizedConfidence(options.confidence, 1),
      provenance: writeProvenance(source, now, options),
    };
    data.facts.push(fact);
    this.write(scope, data);
    return fact;
  }

  delete(id: string, scope: MemoryScope = "workspace"): boolean {
    const data = this.read(scope);
    if (!data.facts.some((fact) => fact.id === id)) return false;

    // Forgetting any version removes its ancestors and every descendant
    // correction, so historical text cannot survive through a later fact.
    const lineage = new Set<string>([id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const fact of data.facts) {
        if (
          lineage.has(fact.id) &&
          fact.replacesId &&
          !lineage.has(fact.replacesId)
        ) {
          lineage.add(fact.replacesId);
          changed = true;
        }
        if (
          fact.replacesId &&
          lineage.has(fact.replacesId) &&
          !lineage.has(fact.id)
        ) {
          lineage.add(fact.id);
          changed = true;
        }
      }
    }
    this.write(scope, {
      ...data,
      facts: data.facts.filter((fact) => !lineage.has(fact.id)),
    });
    return true;
  }

  clear(): void {
    const data = this.read();
    for (const session of Object.values(data.sessions)) session.summary = "";
    this.write("workspace", { ...data, facts: [], suggestions: [] });
    const scopedDirectory = path.join(path.dirname(this.filepath), "scoped");
    if (fs.existsSync(scopedDirectory)) {
      for (const entry of fs.readdirSync(scopedDirectory)) {
        if (/^(?:agent|task)-[a-f0-9]{32}\.json$/.test(entry)) {
          fs.rmSync(path.join(scopedDirectory, entry), { force: true });
        }
      }
    }
  }


  needsLearning({ sessionId, dateCreated, messageCount }: BaseSessionMetadata) {
    const { enabledAt, sessions } = this.read();
    return (
      !!messageCount &&
      Number(dateCreated) >= enabledAt &&
      sessions[sessionId]?.messageCount !== messageCount
    );
  }

  recordSession(
    { sessionId, title, messageCount = 0 }: BaseSessionMetadata,
    { summary, facts }: { summary: string; facts: LearnedFact[] },
  ) {
    const data = this.read();
    const dismissed = data.sessions[sessionId]?.dismissed ?? [];
    data.sessions[sessionId] = { summary, messageCount, dismissed };
    data.suggestions = data.suggestions.filter(
      (item) => item.sessionId !== sessionId,
    );
    const known = [
      ...this.recall().map(({ text }) => text),
      ...data.suggestions.map(({ text }) => text),
      ...dismissed,
    ];
    for (const { text, replacesId } of facts) {
      if (known.some((other) => sameText(other, text))) continue;
      known.push(text);
      const replaced = this.list().find((fact) => fact.id === replacesId);
      const recordedAt = Date.now();
      data.suggestions.push({
        id: crypto.randomUUID(),
        text,
        sessionId,
        sessionTitle: title,
        createdAt: recordedAt,
        evidenceStatus: "model_proposed",
        provenance: {
          kind: "model_proposal",
          recordedAt,
          sessionId,
          sessionTitle: title,
        },
        ...(replaced && {
          replaces: { id: replaced.id, text: replaced.text },
        }),
      });
    }
    this.write("workspace", data);
  }


  suggestions() {
    return this.read().suggestions;
  }

  sessionSummary(sessionId: string) {
    return this.read().sessions[sessionId]?.summary;
  }

  keepSuggestion(id: string, text?: string): MemoryFact {
    const suggestion = this.findSuggestion(id);
    const { replaces, sessionId, sessionTitle } = suggestion;
    const kept = text ?? suggestion.text;
    const provenance = normalizeProvenance(
      {
        kind: "session_review",
        recordedAt: Date.now(),
        sessionId,
        sessionTitle,
      },
      "session",
      Date.now(),
    );
    const metadata: MemoryWriteMetadata = {
      evidenceStatus: "user_confirmed",
      confidence: 1,
      provenance,
    };
    const replaced = this.list().find((fact) => fact.id === replaces?.id);
    const fact = replaced
      ? this.update(replaced.id, kept, "workspace", "session", metadata)
      : this.add(kept, "session", "workspace", metadata);
    const data = this.read();
    const stored = data.facts.find((item) => item.id === fact.id)!;
    stored.sessionId = sessionId;
    data.suggestions = data.suggestions.filter((item) => item.id !== id);
    this.write("workspace", data);
    return stored;
  }


  dismissSuggestion(id: string) {
    const { sessionId, text } = this.findSuggestion(id);
    const data = this.read();
    data.sessions[sessionId]?.dismissed.push(text);
    data.suggestions = data.suggestions.filter((item) => item.id !== id);
    this.write("workspace", data);
  }

  forgetSession(sessionId?: string) {
    const data = this.read();
    const hasReferences =
      data.suggestions.length > 0 ||
      data.facts.some(
        (fact) =>
          fact.sessionId !== undefined ||
          fact.provenance?.sessionId !== undefined,
      );
    if (
      sessionId
        ? !data.sessions[sessionId] &&
          !data.suggestions.some((item) => item.sessionId === sessionId) &&
          !data.facts.some(
            (fact) =>
              fact.sessionId === sessionId ||
              fact.provenance?.sessionId === sessionId,
          )
        : !Object.keys(data.sessions).length && !hasReferences
    ) {
      return;
    }
    if (sessionId) delete data.sessions[sessionId];
    else data.sessions = {};
    data.suggestions = data.suggestions.filter(
      (item) => sessionId && item.sessionId !== sessionId,
    );
    for (const fact of data.facts) {
      if (
        !sessionId ||
        fact.sessionId === sessionId ||
        fact.provenance?.sessionId === sessionId
      ) {
        delete fact.sessionId;
        if (fact.provenance) {
          const {
            sessionId: _sessionId,
            sessionTitle: _sessionTitle,
            ...provenance
          } = fact.provenance;
          fact.provenance = provenance;
        }
      }
    }
    this.write("workspace", data);
  }


  private findSuggestion(id: string) {
    const suggestion = this.suggestions().find((item) => item.id === id);
    if (!suggestion) throw new Error(`Memory suggestion ${id} not found`);
    return suggestion;
  }
}

export function forgetSessionMemory(sessionId?: string) {
  const dir = path.join(path.dirname(getMemoryFilePath()), "memory");
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const workspacePath = path.join(dir, name);
    new MemoryStore(workspacePath).forgetSession(sessionId);
    const scopedDirectory = path.join(path.dirname(workspacePath), "scoped");
    if (!fs.existsSync(scopedDirectory)) continue;
    for (const scopedName of fs.readdirSync(scopedDirectory)) {
      if (/^(?:agent|task)-[a-f0-9]{32}\.json$/.test(scopedName)) {
        new MemoryStore(path.join(scopedDirectory, scopedName)).forgetSession(sessionId);
      }
    }
  }
}

export async function getMemoryStore(ide: Pick<IDE, "getWorkspaceDirs">) {
  const roots = (await ide.getWorkspaceDirs()).map((uri) => {
    const local = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
    if (!path.isAbsolute(local))
      throw new Error("Memory requires a local workspace");
    return fs.realpathSync.native(local);
  });
  if (!roots.length) throw new Error("Open a workspace to use memory");
  const key = crypto
    .createHash("sha256")
    .update(JSON.stringify([...new Set(roots)].sort()))
    .digest("hex");
  return new MemoryStore(
    path.join(path.dirname(getMemoryFilePath()), "memory", `${key}.json`),
  );
}
