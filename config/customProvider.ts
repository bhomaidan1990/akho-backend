import * as fs from "fs";
import * as path from "path";
import * as YAML from "yaml";

import {
  editConfigFile,
  getAppConfigPath,
  setConfigFilePermissions,
} from "../util/paths";
import {
  isGenericLocalProviderName,
  isLocalInferenceLoopback,
  LLAMARACK_SECRET_NAME,
  localInferenceHasKey,
  normalizeEndpointApiBase,
  resolveLocalInferenceRoute,
} from "../internal/llm/localInference";
import {
  deriveModelIdentities,
  isPlaceholderModelAlias,
  stableModelIdentityId,
  type DiscoveredModelIdentity,
  type ModelIdentityContext,
} from "../internal/llm/modelSelection";
import type {
  CustomProviderError,
  CustomProviderTestInput,
  CustomProviderTestResult,
  AddCustomProviderModelInput,
  AddCustomProviderModelResult,
  CustomProviderIdentity,
  CustomProviderModelInfo,
  UpdateCustomProviderModelInput,
  UpdateCustomProviderModelResult,
  RemoveCustomProviderModelResult,
} from "../internal/contracts/customProvider";

/**
 * Custom OpenAI-compatible provider support for the Settings GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0), specifically the
 * declarative/custom provider configuration GUI idea in
 * `ui/desktop/src/components/settings/providers/` (CustomProviderForm).
 * This is a clean-room TypeScript reimplementation in Continue's own
 * config/secrets model; no goose code or branding is used.
 *
 * Security invariant (PR-1.3 / ADR-06): a token entered in the GUI is
 * stored by the desktop main-process SecretStore (Electron safeStorage,
 * no plaintext fallback). This module only ever receives a
 * `${{ secrets.NAME }}` reference for app config; a plaintext token
 * without a reference is refused rather than written to `.env`.
 * LocalPlatformClient resolves the reference from the engine env
 * injected by main (or an externally managed env var / legacy .env
 * entry awaiting explicit migration).
 */

export type * from "../internal/contracts/customProvider";

const DEFAULT_TIMEOUT_MS = 10_000;

export function normalizeApiBase(apiBase: string): string {
  const normalized = normalizeEndpointApiBase(apiBase ?? "");
  if (!normalized) throw invalidUrlError(apiBase);
  return normalized;
}

function invalidUrlError(apiBase: string): CustomProviderError {
  return {
    kind: "invalid_url",
    message: `Invalid API base URL: "${apiBase}". Expected an http(s) URL such as http://localhost:8888/v1`,
  };
}

/** GET endpoint for the OpenAI-compatible model list. */
export function modelsUrl(apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function slugify(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Small deterministic hash so same-named providers on different hosts
 * do not overwrite each other's secret. Not a security primitive. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).toUpperCase().padStart(8, "0").slice(0, 6);
}

/**
 * Deterministic secret (env var) name for a custom provider, e.g.
 * CUSTOM_MY_SERVER_A1B2C3_API_KEY. Derived from display name (falling
 * back to host) plus a hash of the normalized apiBase.
 */
export function secretNameForProvider(name: string, apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  const slug = slugify(name) || slugify(new URL(base).hostname) || "PROVIDER";
  return `CUSTOM_${slug}_${shortHash(base)}_API_KEY`;
}

export function secretRefForName(secretName: string): string {
  return `\${{ secrets.${secretName} }}`;
}

export function classifyHttpStatus(status: number): CustomProviderError {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      status,
      message: `Authentication failed (HTTP ${status}). Check the API token for this provider.`,
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      status,
      message:
        "Model list endpoint not found (HTTP 404). Check the API base URL — it should point at an OpenAI-compatible API (usually ending in /v1).",
    };
  }
  return {
    kind: "http",
    status,
    message: `Provider returned HTTP ${status} when listing models.`,
  };
}

export function classifyFetchError(error: unknown): CustomProviderError {
  const err = error as { name?: string; message?: string; cause?: any };
  const causeCode = err?.cause?.code as string | undefined;
  if (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "ETIMEDOUT"
  ) {
    return {
      kind: "timeout",
      message:
        "Connection timed out. Check that the provider is running and the API base URL is reachable.",
    };
  }
  return {
    kind: "network",
    message: `Could not reach the provider${causeCode ? ` (${causeCode})` : ""}. Check the API base URL and that the server is running.`,
  };
}

/** Parse an OpenAI-compatible GET /v1/models payload into model ids. */
export function parseModelIdentities(
  payload: unknown,
  context: ModelIdentityContext = {},
): DiscoveredModelIdentity[] {
  const list = (payload as any)?.data ?? (payload as any)?.models ?? payload;
  if (!Array.isArray(list)) return [];
  const entries = list.map((entry: any) =>
    typeof entry === "string" ? { id: entry } : entry,
  );
  const seen = new Set<string>();
  return deriveModelIdentities(entries, context)
    .filter((identity) => {
      if (seen.has(identity.upstreamId)) return false;
      seen.add(identity.upstreamId);
      return true;
    })
    .sort((a, b) => a.upstreamId.localeCompare(b.upstreamId));
}

export function parseModelsResponse(payload: unknown): string[] {
  return parseModelIdentities(payload)
    .filter((identity) => identity.publishable)
    .map((identity) => identity.upstreamId);
}

function placeholderName(name: string, model: string): boolean {
  return (
    isPlaceholderModelAlias(name) ||
    name.trim().toLowerCase().startsWith(model.trim().toLowerCase() + " (")
  );
}

function redact(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

export async function testCustomProviderConnection(
  input: CustomProviderTestInput & { timeoutMs?: number },
  fetchFn: typeof fetch = fetch,
): Promise<CustomProviderTestResult> {
  const route = resolveLocalInferenceRoute(input, process.env);
  const apiBase = route.apiBase ?? input.apiBase ?? "";
  const secretName =
    input.secretName ??
    (input.secretRef ? parseSecretRefName(input.secretRef) : undefined) ??
    route.secretName;
  const envKey =
    route.localDefault && secretName === LLAMARACK_SECRET_NAME
      ? process.env[LLAMARACK_SECRET_NAME]?.trim()
      : undefined;
  const apiKey = input.apiKey?.trim() || envKey || undefined;
  const meta = {
    provider: route.provider,
    apiBase: apiBase || undefined,
    hasKey: Boolean(apiKey) || (route.localDefault && localInferenceHasKey()),
    ...(route.localDefault
      ? { secretName: LLAMARACK_SECRET_NAME, secretRef: route.secretRef }
      : {}),
  };
  let url: string;
  try {
    url = modelsUrl(apiBase);
  } catch (error) {
    return {
      ok: false,
      models: [],
      ...meta,
      error: error as CustomProviderError,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = classifyHttpStatus(response.status);
      try {
        const body = redact((await response.text()).slice(0, 200), apiKey);
        if (body.trim()) {
          error.message = `${error.message} Server said: ${body.trim()}`;
        }
      } catch {}
      return { ok: false, models: [], ...meta, error };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        models: [],
        ...meta,
        error: {
          kind: "invalid_response",
          message:
            "Provider responded but did not return JSON. Is this an OpenAI-compatible API base?",
        },
      };
    }
    const modelIdentities = parseModelIdentities(payload, {
      provider: route.provider,
      origin: input.origin,
      originName: input.originName,
    });
    return {
      ok: true,
      models: modelIdentities.filter((i) => i.publishable).map((i) => i.upstreamId),
      modelIdentities,
      ...meta,
    };
  } catch (error) {
    return { ok: false, models: [], ...meta, error: classifyFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let i = 1;
  while (taken.has(`${base} (${i})`)) i++;
  return `${base} (${i})`;
}

/**
 * Add a custom OpenAI-compatible model to app config (preferred,
 * comments/order preserved via the YAML document API).
 * Config only ever receives the `${{ secrets.NAME }}` reference; the
 * token itself lives in the desktop SecretStore.
 */
export function addCustomProviderModel(
  input: AddCustomProviderModelInput,
): AddCustomProviderModelResult {
  const route = resolveLocalInferenceRoute(input, process.env);
  if (route.localDefault && input.origin !== "ssh") {
    try {
      migrateLocalProviderModels();
    } catch {}
  }
  const requestedName =
    input.modelIdentity?.displayName?.trim() ||
    input.name.trim() ||
    input.model.trim() ||
    route.provider;
  let apiBase: string;
  try {
    apiBase = normalizeApiBase(route.apiBase ?? input.apiBase);
  } catch (error) {
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      provider: route.provider,
      error: (error as CustomProviderError).message,
    };
  }
  const autodetect = ["ollama", "llamarack", "llama.cpp"].includes(
    route.provider,
  );
  const model = input.model.trim() || (autodetect ? "AUTODETECT" : "");
  if (!model) {
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      provider: route.provider,
      apiBase,
      error: "Model id is required",
    };
  }
  if (
    isPlaceholderModelAlias(model) &&
    placeholderName(requestedName, model)
  ) {
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      provider: route.provider,
      apiBase,
      error:
        "Placeholder model alias has no live model metadata. Rediscover after the inference service reports a meaningful model identity.",
    };
  }

  let secretName: string | undefined;
  let secretRef: string | undefined;
  if (input.secretRef) {
    // Desktop main already stored the token in SecretStore; config
    // receives only the reference (PR-A secret-ref behavior, kept).
    secretName =
      input.secretName ?? secretNameForProvider(requestedName, apiBase);
    if (input.secretRef !== secretRefForName(secretName)) {
      return {
        added: false,
        name: requestedName,
        hasKey: false,
        error: "secretRef does not match secretName; model not added",
      };
    }
    secretRef = input.secretRef;
  } else if (route.localDefault && localInferenceHasKey() && !input.apiKey) {
    secretName = LLAMARACK_SECRET_NAME;
    secretRef = route.secretRef;
  } else if (input.apiKey) {
    // Deny: no plaintext fallback to .env or config (ADR-06).
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      error:
        "Refusing to store a plaintext API token. Add the provider from " +
        "the desktop app so the token goes to the system keychain, or " +
        "reference an environment variable with ${{ secrets.NAME }}.",
    };
  }

  const modelEntry: Record<string, unknown> = {
    name: requestedName,
    provider: ["ollama", "llamarack", "llama.cpp"].includes(route.provider)
      ? route.provider
      : "openai",
    model,
    apiBase,
    ...(secretRef ? { apiKey: secretRef } : {}),
    ...(input.contextLength && input.contextLength > 0
      ? { contextLength: Math.floor(input.contextLength) }
      : {}),
    ...(input.origin === "ssh"
      ? { origin: "ssh", originName: input.originName?.trim() || requestedName }
      : route.localDefault
        ? { origin: "local" }
        : input.origin === "local" ||
            input.origin === "remote" ||
            input.origin === "cloud"
          ? {
              origin: input.origin,
              ...(input.originName?.trim()
                ? { originName: input.originName.trim() }
                : {}),
            }
          : {}),
    ...(input.origin === "ssh" &&
    ["llamarack", "llama.cpp"].includes(input.provider ?? "")
      ? {
          capabilities: ["tool_use"],
          routing: {
            parallelSlots: 1,
            ...(input.modelIdentity?.metadata.instanceId
              ? { instanceId: input.modelIdentity.metadata.instanceId }
              : {}),
            ...(input.contextLength && input.contextLength > 0
              ? { contextPerSlot: Math.floor(input.contextLength) }
              : {}),
          },
        }
      : input.modelIdentity?.metadata.instanceId
        ? { routing: { instanceId: input.modelIdentity.metadata.instanceId } }
        : {}),
    ...(input.modelIdentity?.legacyAliases?.length
      ? {
          legacyModelIds: [
            ...new Set(
              input.modelIdentity.legacyAliases.filter(
                (alias) => alias !== model && !alias.includes(":"),
              ),
            ),
          ].slice(0, 16),
        }
      : {}),
    roles: ["chat", "edit", "apply"],
  };

  // App-owned runtime config generated from app settings. Desktop
  // main harvests this entry back into settings before regenerating.
  const yamlPath = getAppConfigPath();
  const doc = YAML.parseDocument(fs.readFileSync(yamlPath, "utf8"));
  const existing: any[] = doc.toJSON()?.models ?? [];
  const instanceId = input.modelIdentity?.metadata.instanceId;
  const identityAliases = new Set(input.modelIdentity?.legacyAliases ?? []);
  const sameEndpoint = (m: any) =>
    String(m?.originName ?? "") === String(modelEntry.originName ?? "") &&
    (m?.origin ?? modelEntry.origin) === (modelEntry.origin ?? m?.origin);
  const sameInstance = (m: any) =>
    Boolean(instanceId) && sameEndpoint(m) && m?.routing?.instanceId === instanceId;
  const slugOnlyLegacy = (m: any) =>
    Boolean(instanceId) &&
    sameEndpoint(m) &&
    !m?.routing?.instanceId &&
    m?.model !== model &&
    identityAliases.has(m?.model);
  const identityMigration = (m: any) =>
    sameInstance(m) ||
    slugOnlyLegacy(m) ||
    (Boolean(instanceId) &&
      sameEndpoint(m) &&
      m?.model === model &&
      m?.routing?.instanceId !== instanceId);
  const placeholderCandidates = existing
    .filter(
      (m) =>
        isPlaceholderModelAlias(m?.model) &&
        (input.modelIdentity?.legacyAliases?.includes(m.model) ||
          (input.origin === "ssh" &&
            m?.origin === "ssh" &&
            String(m?.originName ?? "") === String(modelEntry.originName ?? "")) ||
          sameApiBase(m?.apiBase, apiBase)),
    )
    .sort((a, b) => String(a.model).localeCompare(String(b.model)));
  const chosenPlaceholder =
    placeholderCandidates.find((m) =>
      input.modelIdentity?.legacyAliases?.includes(m.model),
    ) ?? placeholderCandidates[0];
  const migratesPlaceholder = (m: any) => m === chosenPlaceholder;
  const duplicate =
    existing.find(
      (m) =>
        !migratesPlaceholder(m) &&
        !identityMigration(m) &&
        m?.provider === modelEntry.provider &&
        m?.model === modelEntry.model &&
        m?.apiBase === apiBase,
    ) ??
    (route.localDefault && input.origin !== "ssh" && model !== "AUTODETECT"
      ? existing.find(
          (m) => isLocalProviderEntry(m) && m?.model === "AUTODETECT",
        )
      : undefined);
  if (duplicate) {
    return {
      added: false,
      name: duplicate.name ?? requestedName,
      hasKey: Boolean(secretRef || duplicate.apiKey),
      secretName,
      secretRef,
      provider: route.provider,
      apiBase,
      error:
        "This model from this API base is already in app settings" +
        (secretName ? "; the stored token was updated in the keychain." : "."),
    };
  }
  // Re-registering an SSH model replaces its stale entry from an
  // older registration shape (for example provider openai with a
  // /v1 base, which never read Ollama model metadata).
  const isStaleLocal = (m: any) =>
    route.localDefault &&
    input.origin !== "ssh" &&
    isLocalProviderEntry(m) &&
    (model === "AUTODETECT" ||
      m?.model === modelEntry.model ||
      m?.name === requestedName);
  const isStale = (m: any) =>
    migratesPlaceholder(m) ||
    identityMigration(m) ||
    isStaleLocal(m) ||
    (input.origin === "ssh" &&
      m?.origin === "ssh" &&
      m?.model === modelEntry.model &&
      String(m?.originName ?? "") === String(modelEntry.originName ?? "") &&
      (m?.provider !== modelEntry.provider || m?.apiBase !== apiBase)) ||
    (route.localDefault &&
      ["llamarack", "llama.cpp"].includes(m?.provider) &&
      m?.origin !== "ssh" &&
      m?.apiBase !== apiBase &&
      (m?.name === requestedName || m?.model === modelEntry.model));
  const kept = existing.filter((m) => !isStale(m));
  const migrated =
    existing.find((m) => migratesPlaceholder(m)) ??
    existing.find((m) => identityMigration(m));
  if (migrated) {
    if (!modelEntry.contextLength && migrated.contextLength) {
      modelEntry.contextLength = migrated.contextLength;
    }
    if (Array.isArray(migrated.roles) && migrated.roles.length) {
      modelEntry.roles = migrated.roles;
    }
    if (!modelEntry.apiKey && migrated.apiKey) {
      modelEntry.apiKey = migrated.apiKey;
    }
    const aliases = new Set<string>([
      ...((modelEntry.legacyModelIds as string[] | undefined) ?? []),
      String(migrated.model ?? ""),
      entryName(migrated),
      ...(Array.isArray(migrated.legacyModelIds) ? migrated.legacyModelIds : []),
    ]);
    aliases.delete("");
    aliases.delete(model);
    aliases.delete(requestedName);
    for (const alias of [...aliases]) if (alias.includes(":")) aliases.delete(alias);
    if (aliases.size) modelEntry.legacyModelIds = [...aliases].slice(0, 16);
  }
  const staleLocal = existing.filter((m) => isStaleLocal(m));
  if (staleLocal.length) {
    const aliases = new Set<string>([
      ...((modelEntry.legacyModelIds as string[] | undefined) ?? []),
      ...staleLocal.flatMap((m) => [
        entryName(m),
        String(m?.model ?? ""),
        ...(Array.isArray(m?.legacyModelIds) ? m.legacyModelIds : []),
      ]),
    ]);
    aliases.delete("");
    aliases.delete("AUTODETECT");
    for (const alias of [...aliases]) if (isGenericLocalProviderName(alias)) aliases.delete(alias);
    aliases.delete(requestedName);
    aliases.delete(model);
    if (aliases.size) modelEntry.legacyModelIds = [...aliases].slice(0, 16);
    for (const stale of staleLocal) {
      if (!modelEntry.contextLength && stale.contextLength) {
        modelEntry.contextLength = stale.contextLength;
      }
      if (Array.isArray(stale.roles) && stale.roles.length && model === "AUTODETECT") {
        modelEntry.roles = stale.roles;
      }
    }
  }
  for (let i = existing.length - 1; i >= 0; i--) {
    if (isStale(existing[i])) doc.deleteIn(["models", i]);
  }
  modelEntry.name = uniqueName(
    requestedName,
    new Set(kept.map((m) => m?.name).filter(Boolean)),
  );
  if (!doc.has("models")) {
    doc.set("models", []);
  }
  doc.addIn(["models"], modelEntry);
  fs.writeFileSync(yamlPath, doc.toString());
  setConfigFilePermissions(yamlPath);
  return {
    added: true,
    name: modelEntry.name as string,
    hasKey: Boolean(secretRef),
    secretName,
    secretRef,
    provider: route.provider,
    apiBase,
  };
}

/* ------------------------------------------------------------------ */
/* Phase 3 slice 3A: list / edit / remove custom providers             */
/* ------------------------------------------------------------------ */

const SECRET_REF_NAME_RE = /^\$\{\{\s*secrets\.([A-Za-z0-9_./-]+)\s*\}\}$/;

/** Secret name inside a `${{ secrets.NAME }}` value, or undefined. */
export function parseSecretRefName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return SECRET_REF_NAME_RE.exec(value.trim())?.[1];
}

function isCustomEntry(entry: any): boolean {
  return (
    ["openai", "ollama", "llamarack", "llama.cpp"].includes(entry?.provider) &&
    typeof entry?.apiBase === "string" &&
    entry.apiBase.trim() !== "" &&
    typeof entry?.model === "string"
  );
}

function entryRoute(entry: any) {
  return resolveLocalInferenceRoute(
    {
      provider: entry?.provider,
      apiBase: entry?.apiBase,
      origin: entry?.origin,
    },
    process.env,
  );
}

function entryName(entry: any): string {
  return String(entry?.name ?? entry?.title ?? "");
}

function sameApiBase(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  try {
    return normalizeApiBase(a) === normalizeApiBase(b);
  } catch {
    return a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
  }
}

function matchesIdentity(entry: any, identity: CustomProviderIdentity) {
  if (!isCustomEntry(entry) && !isLocalProviderEntry(entry)) return false;
  const route = entryRoute(entry);
  const legacy = Array.isArray(entry.legacyModelIds) ? entry.legacyModelIds : [];
  if (
    route.localDefault &&
    (legacy.includes(identity.name) || legacy.includes(identity.model))
  ) {
    return true;
  }
  return (
    (entryName(entry) === identity.name ||
      (isPlaceholderModelAlias(entry.model) &&
        placeholderName(entryName(entry), entry.model))) &&
    entry.model === identity.model &&
    (sameApiBase(entry.apiBase, identity.apiBase) ||
      (route.apiBase ? sameApiBase(route.apiBase, identity.apiBase) : false))
  );
}

function toInfo(entry: any): CustomProviderModelInfo {
  const apiKey = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
  const route = entryRoute(entry);
  const origin = route.localDefault ? "local" : entry.origin;
  const storedName = entryName(entry);
  const unidentified =
    isPlaceholderModelAlias(entry.model) &&
    placeholderName(storedName, entry.model);
  const genericLocal =
    route.localDefault && isGenericLocalProviderName(storedName);
  const displayName = unidentified
    ? "Unidentified model" + (entry.originName ? " (" + entry.originName + ")" : "")
    : genericLocal
      ? entry.model === "AUTODETECT"
        ? "LlamaRack"
        : (deriveModelIdentities([{ id: entry.model }], {
            provider: route.provider,
            origin: "local",
          })[0]?.displayName ?? entry.model)
      : storedName;
  return {
    name: displayName,
    displayName,
    identityId: stableModelIdentityId(
      entry.model,
      {
        provider: route.provider,
        origin: origin ?? entry.origin,
        originName: entry.originName,
      },
      entry.routing?.instanceId,
    ),
    legacyAliases: [
      entry.model,
      ...(genericLocal ? [] : [storedName]),
      ...(Array.isArray(entry.legacyModelIds) ? entry.legacyModelIds : []),
    ].filter(
      (alias) => !route.localDefault || !isGenericLocalProviderName(alias),
    ),
    model: entry.model,
    apiBase: route.apiBase ?? entry.apiBase,
    provider: route.provider,
    ...(typeof entry.contextLength === "number" && entry.contextLength > 0
      ? { contextLength: entry.contextLength }
      : {}),
    ...(origin === "ssh" ||
    origin === "local" ||
    origin === "remote" ||
    origin === "cloud"
      ? {
          origin: origin as "local" | "ssh" | "remote" | "cloud",
          ...(entry.originName &&
          String(entry.originName).trim().toLowerCase() !==
            String(origin).toLowerCase() &&
          String(entry.originName).trim().toLowerCase() !== "local"
            ? {
                originName: String(entry.originName)
                  .trim()
                  .replace(/^ssh\s+/i, ""),
              }
            : {}),
        }
      : {}),
    hasKey: apiKey !== "" || (route.localDefault && localInferenceHasKey()),
    ...(apiKey !== "" && !parseSecretRefName(apiKey)
      ? { plaintextKey: true }
      : {}),
  };
}

interface LoadedConfig {
  kind: "yaml" | "json";
  path: string;
  /** YAML document (comments preserved) when kind is yaml. */
  doc?: ReturnType<typeof YAML.parseDocument>;
  /** Parsed config object when kind is json. */
  json?: any;
  models: any[];
}

function loadPrimaryConfig(): LoadedConfig {
  const yamlPath = getAppConfigPath();
  const doc = YAML.parseDocument(fs.readFileSync(yamlPath, "utf8"));
  return {
    kind: "yaml",
    path: yamlPath,
    doc,
    models: doc.toJSON()?.models ?? [],
  };
}

function writeLoadedConfig(loaded: LoadedConfig): string {
  const content =
    loaded.kind === "yaml"
      ? loaded.doc!.toString()
      : JSON.stringify(loaded.json, null, 2) + "\n";
  fs.writeFileSync(loaded.path, content);
  setConfigFilePermissions(loaded.path);
  return content;
}

/**
 * Secret names from `candidates` that the written config no longer
 * references anywhere (models, MCP, …), so main can delete exactly
 * those from the SecretStore. A secret shared with another entry is
 * kept. Only the primary config file is scanned.
 */
function unreferencedSecrets(
  candidates: (string | undefined)[],
  writtenContent: string,
): string[] {
  return [...new Set(candidates.filter(Boolean) as string[])].filter(
    (name) =>
      name !== LLAMARACK_SECRET_NAME &&
      !writtenContent.includes(`secrets.${name}`),
  );
}

/** Custom providers in the primary config, hasKey only (no values/refs). */
export function listCustomProviderModels(): CustomProviderModelInfo[] {
  const infos = loadPrimaryConfig()
    .models.filter((entry) => isCustomEntry(entry) || isLocalProviderEntry(entry))
    .map(toInfo);
  const local = infos.filter((info) => info.origin === "local");
  const autodetect = local.find((info) => info.model === "AUTODETECT");
  if (autodetect && local.length > 1) {
    for (const info of local) {
      if (info === autodetect) continue;
      autodetect.legacyAliases = [
        ...new Set([...(autodetect.legacyAliases ?? []), ...(info.legacyAliases ?? [])]),
      ];
    }
    return infos.filter((info) => info.origin !== "local" || info === autodetect);
  }
  const seen = new Map<string, CustomProviderModelInfo>();
  return infos.filter((info) => {
    if (info.origin !== "local") return true;
    const current = seen.get(info.model);
    if (!current) {
      seen.set(info.model, info);
      return true;
    }
    const winner = current.provider === "llamarack" ? current : info;
    const loser = winner === current ? info : current;
    winner.legacyAliases = [
      ...new Set([...(winner.legacyAliases ?? []), ...(loser.legacyAliases ?? [])]),
    ];
    seen.set(info.model, winner);
    return winner === info;
  });
}

/**
 * Edit one custom-provider entry in place. Key semantics: omit apiKey
 * to keep the current key (secretRef or legacy plaintext, untouched —
 * migration stays explicit), pass secretName/secretRef (stored by
 * desktop main) to rotate, or clearKey to drop the key. A plaintext
 * apiKey without a reference is denied and nothing is written.
 */
export function updateCustomProviderModel(
  input: UpdateCustomProviderModelInput,
): UpdateCustomProviderModelResult {
  const fail = (error: string): UpdateCustomProviderModelResult => ({
    updated: false,
    name: input.original?.name ?? "",
    hasKey: false,
    error,
  });
  const loaded = loadPrimaryConfig();
  const index = loaded.models.findIndex((m) =>
    matchesIdentity(m, input.original),
  );
  if (index < 0) {
    return fail("That custom provider is no longer in config; nothing changed");
  }
  const current = loaded.models[index];
  const route = resolveLocalInferenceRoute(
    {
      provider: input.provider ?? current.provider,
      apiBase: input.apiBase,
      origin: input.origin ?? current.origin,
    },
    process.env,
  );
  const name =
    input.name?.trim() || input.model?.trim() || entryName(current) || "";
  let apiBase: string;
  try {
    apiBase = normalizeApiBase(route.apiBase ?? input.apiBase);
  } catch (error) {
    return fail((error as CustomProviderError).message);
  }
  const autodetect = ["ollama", "llamarack", "llama.cpp"].includes(
    route.provider,
  );
  const model = input.model?.trim() || (autodetect ? "AUTODETECT" : "");
  if (!model) return fail("Model id is required");
  if (input.clearKey && (input.apiKey || input.secretRef)) {
    return fail("clearKey cannot be combined with a new API token");
  }
  if (input.clearKey && route.localDefault && localInferenceHasKey()) {
    return fail(
      "The local LlamaRack key is provisioned by secret name in the backend environment or secret store; remove it there to clear it.",
    );
  }
  let secretName: string | undefined;
  let secretRef: string | undefined;
  if (input.secretRef) {
    secretName = input.secretName ?? secretNameForProvider(name, apiBase);
    if (input.secretRef !== secretRefForName(secretName)) {
      return fail("secretRef does not match secretName; model not updated");
    }
    secretRef = input.secretRef;
  } else if (
    route.localDefault &&
    localInferenceHasKey() &&
    !input.apiKey &&
    (!current.apiKey ||
      parseSecretRefName(current.apiKey) === LLAMARACK_SECRET_NAME)
  ) {
    secretName = LLAMARACK_SECRET_NAME;
    secretRef = route.secretRef;
  } else if (input.apiKey) {
    return fail(
      "Refusing to store a plaintext API token. Edit the provider from " +
        "the desktop app so the token goes to the system keychain, or " +
        "reference an environment variable with ${{ secrets.NAME }}.",
    );
  }

  if (
    typeof current.apiKey === "string" &&
    parseSecretRefName(current.apiKey) !== LLAMARACK_SECRET_NAME &&
    current.apiKey.trim() &&
    typeof current.apiBase === "string" &&
    !secretRef &&
    !input.clearKey &&
    new URL(normalizeApiBase(current.apiBase)).origin !==
      new URL(apiBase).origin
  ) {
    return fail(
      "The server address changed. Enter the API token for the new server, or remove the stored key: it is not sent to a new address.",
    );
  }
  const clash = loaded.models.some(
    (m, i) =>
      i !== index &&
      ((isCustomEntry(m) &&
        m.model === model &&
        sameApiBase(m.apiBase, apiBase)) ||
        entryName(m) === name),
  );
  if (clash) {
    return fail(
      "Another model already uses that name, or that model from this API base; nothing changed",
    );
  }

  const previousSecretName = parseSecretRefName(current.apiKey);
  const next: Record<string, unknown> = { ...current };
  if (loaded.kind === "yaml") {
    next.name = name;
    delete next.title;
  } else {
    next.title = name;
    delete next.name;
  }
  next.provider = ["ollama", "llamarack", "llama.cpp"].includes(route.provider)
    ? route.provider
    : "openai";
  next.model = model;
  next.apiBase = apiBase;
  if (route.localDefault) {
    next.origin = "local";
    delete next.originName;
  } else if (input.origin) {
    next.origin = input.origin;
    if (input.originName?.trim()) next.originName = input.originName.trim();
  }
  if (input.contextLength !== undefined) {
    if (input.contextLength && input.contextLength > 0) {
      next.contextLength = Math.floor(input.contextLength);
    } else {
      delete next.contextLength;
    }
  }
  if (input.clearKey) {
    delete next.apiKey;
  } else if (secretRef) {
    next.apiKey = secretRef;
  }
  // Otherwise apiKey is carried over byte-for-byte: a secretRef keeps
  // resolving after a rename, and a legacy plaintext key is neither
  // silently migrated nor dropped (explicit migration, ADR-06).

  if (loaded.kind === "yaml") {
    loaded.doc!.setIn(["models", index], next);
  } else {
    loaded.json.models[index] = next;
  }
  const written = writeLoadedConfig(loaded);
  const removedSecretNames = unreferencedSecrets(
    [previousSecretName === secretName ? undefined : previousSecretName],
    written,
  );
  return {
    updated: true,
    name,
    hasKey: typeof next.apiKey === "string" && next.apiKey.trim() !== "",
    secretName,
    secretRef,
    ...(removedSecretNames.length ? { removedSecretNames } : {}),
  };
}

/**
 * Remove one custom-provider entry. Returns the secret name main must
 * delete from the SecretStore when nothing else in config references
 * it. Unknown identity: removed=false, nothing written, no secret
 * named for deletion.
 */
export function removeCustomProviderModel(
  identity: CustomProviderIdentity,
): RemoveCustomProviderModelResult {
  const loaded = loadPrimaryConfig();
  const index = loaded.models.findIndex((m) => matchesIdentity(m, identity));
  if (index < 0) {
    return {
      removed: false,
      name: identity?.name ?? "",
      hasKey: false,
      error: "That custom provider is no longer in config; nothing changed",
    };
  }
  const previousSecretName = parseSecretRefName(loaded.models[index].apiKey);
  if (loaded.kind === "yaml") {
    loaded.doc!.deleteIn(["models", index]);
  } else {
    loaded.json.models.splice(index, 1);
  }
  const written = writeLoadedConfig(loaded);
  const removedSecretNames = unreferencedSecrets([previousSecretName], written);
  return {
    removed: true,
    name: identity.name,
    hasKey: false,
    ...(removedSecretNames.length ? { removedSecretNames } : {}),
  };
}

function isLocalProviderEntry(entry: any): boolean {
  if (!entry || entry.origin === "ssh") return false;
  const provider = String(entry.provider ?? "").toLowerCase();
  if (!["openai", "openai-compatible", "llamarack", "llama.cpp"].includes(provider)) {
    return false;
  }
  if (typeof entry.model !== "string" || !entry.model) return false;
  const route = entryRoute(entry);
  if (route.localDefault) return true;
  if (isLocalInferenceLoopback(entry.apiBase)) return true;
  return (
    ["llamarack", "llama.cpp"].includes(provider) &&
    (!entry.apiBase || isLocalInferenceLoopback(entry.apiBase))
  );
}

function localEntryRank(entry: any): number {
  const provider = String(entry.provider ?? "").toLowerCase();
  let rank = provider === "llamarack" ? 0 : provider === "llama.cpp" ? 1 : 2;
  if (entry.model === "AUTODETECT") rank -= 4;
  if (isGenericLocalProviderName(entryName(entry))) rank += 2;
  return rank;
}


function foldLocalEntryFields(entry: any, folded: { entry: any }[]): void {
  for (const { entry: other } of folded) {
    if (!entry.contextLength && other.contextLength) entry.contextLength = other.contextLength;
    if (!entry.roles && Array.isArray(other.roles)) entry.roles = other.roles;
    if (!entry.capabilities && other.capabilities) entry.capabilities = other.capabilities;
    if (!entry.routing && other.routing) entry.routing = other.routing;
  }
}

export function migrateLocalProviderModels(): number {

  const loaded = loadPrimaryConfig();
  const candidates = loaded.models
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => isLocalProviderEntry(entry));
  if (!candidates.length) return 0;
  const autodetect = candidates
    .filter(({ entry }) => entry.model === "AUTODETECT")
    .sort((a, b) => localEntryRank(a.entry) - localEntryRank(b.entry))[0];
  const keepers = new Map<string, { entry: any; index: number }>();
  if (autodetect) {
    keepers.set("AUTODETECT", autodetect);
  } else {
    for (const candidate of candidates) {
      const current = keepers.get(candidate.entry.model);
      if (!current || localEntryRank(candidate.entry) < localEntryRank(current.entry)) {
        keepers.set(candidate.entry.model, candidate);
      }
    }
  }
  const keeperIndexes = new Set([...keepers.values()].map((k) => k.index));
  const removed = candidates.filter(({ index }) => !keeperIndexes.has(index));
  let changed = removed.length > 0;
  for (const keeper of keepers.values()) {
    const entry = { ...keeper.entry };
    const route = entryRoute(entry);
    const folded = removed.filter(
      ({ entry: other }) =>
        autodetect || other.model === entry.model,
    );
    const aliases = new Set<string>([
      ...(Array.isArray(entry.legacyModelIds) ? entry.legacyModelIds : []),
      ...folded.flatMap(({ entry: other }) => [
        entryName(other),
        String(other.model ?? ""),
        ...(Array.isArray(other.legacyModelIds) ? other.legacyModelIds : []),
      ]),
    ]);
    if (isGenericLocalProviderName(entryName(entry)) && entry.model !== "AUTODETECT") {
      entry.name =
        deriveModelIdentities([{ id: entry.model }], {
          provider: "llamarack",
          origin: "local",
        })[0]?.displayName ?? entry.model;
    }
    if (entry.model === "AUTODETECT" && isGenericLocalProviderName(entryName(entry))) {
      entry.name = "LlamaRack";
    }
    aliases.delete("");
    aliases.delete("AUTODETECT");
    for (const alias of [...aliases]) if (isGenericLocalProviderName(alias)) aliases.delete(alias);
    aliases.delete(entry.name);
    aliases.delete(entry.model);
    if (aliases.size) entry.legacyModelIds = [...aliases].slice(0, 16);
    else delete entry.legacyModelIds;
    entry.provider = "llamarack";
    if (
      route.apiBase &&
      String(entry.apiBase ?? "").replace(/\/+$/, "") !== route.apiBase
    ) {
      entry.apiBase = route.apiBase;
    }
    entry.origin = "local";
    delete entry.originName;
    if (entry.apiKey && !parseSecretRefName(String(entry.apiKey))) delete entry.apiKey;
    if (!entry.apiKey && localInferenceHasKey()) {
      entry.apiKey = secretRefForName(LLAMARACK_SECRET_NAME);
    }
    foldLocalEntryFields(entry, folded);
    if (JSON.stringify(entry) !== JSON.stringify(keeper.entry)) changed = true;
    if (loaded.kind === "yaml") loaded.doc!.setIn(["models", keeper.index], entry);
    else loaded.json.models[keeper.index] = entry;
  }
  for (const { index } of [...removed].sort((a, b) => b.index - a.index)) {
    if (loaded.kind === "yaml") loaded.doc!.deleteIn(["models", index]);
    else loaded.json.models.splice(index, 1);
  }
  if (changed) writeLoadedConfig(loaded);
  return removed.length || (changed ? 1 : 0);
}

/** SSH model names are live discovery only: purge stored entries. */
export function purgeSshProviderModels(originName?: string): number {
  const loaded = loadPrimaryConfig();
  const stale = loaded.models
    .map((model, index) => ({ model, index }))
    .filter(
      ({ model }) =>
        model?.origin === "ssh" &&
        (!originName || String(model.originName ?? "") === originName),
    );
  for (const { index } of stale.reverse()) {
    if (loaded.kind === "yaml") loaded.doc!.deleteIn(["models", index]);
    else loaded.json.models.splice(index, 1);
  }
  if (stale.length) writeLoadedConfig(loaded);
  return stale.length;
}
