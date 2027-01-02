import type { SshConnection } from "../../internal/editor.ts";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  isGenericLocalProviderName,
  isLocalInferenceLoopback,
  LLAMARACK_SECRET_NAME,
  localInferenceHasKey,
  normalizeEndpointApiBase,
  resolveLocalInferenceRoute,
} from "../../internal/llm/localInference.ts";
import {
  deriveModelIdentities,
  isPlaceholderModelAlias,
} from "../../internal/llm/modelSelection.ts";
import { loopbackPort, validateSsh } from "./inferenceSsh.ts";
import { SecretStore, secretRef } from "./secretStore.ts";

/**
 * Workbench (desktop settings) provider edit/remove, Phase 3 slice 3A.
 * Pure helpers over the settings provider list + SecretStore so the
 * deny paths are unit-testable without Electron; main.ts owns file IO
 * and engine restarts.
 *
 * Invariants (ADR-06): settings/config hold only `${{ secrets.NAME }}`
 * references, UI payloads carry `hasKey` only, removing a provider or
 * clearing its key deletes the SecretStore entry, and editing with a
 * new key rotates it in place (same id-derived secret name). An
 * externally supplied env var of the same name is the user's to manage
 * and is never deleted or read here.
 */

/** Per-model limits, keyed by exact model name. Bounded on save. */
export interface ModelOverride {
  contextLength?: number;
  maxTokens?: number;
}

export interface ModelDetail {
  name?: string;
  roles?: string[];
  capabilities?: string[];
  contextLength?: number;
  maxTokens?: number;
  /** Remaining sanitized model fields from migration (no plaintext secrets). */
  extra?: Record<string, unknown>;
}

export interface AppConfigSettings {
  name?: string;
  experimental?: Record<string, unknown>;
  requestOptions?: Record<string, unknown>;
  env?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  context?: unknown[];
  data?: unknown[];
  mcpServers?: unknown[];
  rules?: unknown[];
  prompts?: unknown[];
  docs?: unknown[];
  importedModels?: Record<string, unknown>[];
  localModelDetail?: ModelDetail;
}

export interface ProviderSettingsEntry {
  id: string;
  provider: string;
  title: string;
  models: string[];
  modelOverrides?: Record<string, ModelOverride>;
  modelDetails?: Record<string, ModelDetail>;
  apiBase?: string;
  ssh?: SshConnection;
  /** Only a `${{ secrets.NAME }}` reference; value lives in SecretStore. */
  secretRef?: string;
  /** Legacy pre-SecretStore ciphertext; imported then stripped by main. */
  key?: string;
}

export interface SaveProviderInput {
  id?: string;
  provider: string;
  title: string;
  models: string[];
  modelOverrides?: Record<string, ModelOverride>;
  apiBase?: string;
  ssh?: SshConnection;
  connect?: boolean;
  /** New/rotated key. Omit or blank on edit to keep the current key. */
  apiKey?: string;
  /** Delete the stored key. Cannot be combined with apiKey. */
  clearKey?: boolean;
}

export interface SaveProviderResult {
  providers: ProviderSettingsEntry[];
  provider: ProviderSettingsEntry;
  hasKey: boolean;
  persisted: boolean;
  warning?: string;
}

export const providerKinds = new Set([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "mistral",
  "deepseek",
  "groq",
  "ollama",
  "llamarack",
  "llama.cpp",
]);

/**
 * Model names are runtime discovery data, never settings data.
 * Strip legacy discovered-name lists and SSH explicit model lists
 * from loaded settings. Explicit user limits keyed by model name
 * (modelOverrides/modelDetails) remain: they never instantiate a
 * model and apply only after live discovery returns that name.
 */
export function stripStoredDiscoveredModels<
  T extends {
    providers?: ProviderSettingsEntry[];
    appConfig?: AppConfigSettings;
  },
>(settings: T): T {
  const providers = settings.providers?.map((provider) => {
    const clean = { ...provider } as ProviderSettingsEntry &
      Record<string, unknown>;
    delete clean.discoveredModels;
    if (clean.ssh) clean.models = [];
    return clean;
  });
  let appConfig = settings.appConfig;
  if (appConfig) {
    const clean = { ...appConfig } as AppConfigSettings &
      Record<string, unknown>;
    delete clean.discoveredLocalModels;
    if (clean.importedModels) {
      clean.importedModels = clean.importedModels.filter(
        (model) => model.origin !== "ssh",
      );
    }
    appConfig = clean;
  }
  return {
    ...settings,
    ...(providers ? { providers } : {}),
    ...(appConfig ? { appConfig } : {}),
  };
}

export function providerSecretName(provider: { id: string }): string {
  return `DESKTOP_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function normalizeApiBase(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, "");
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed)
  ) {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  if (url.username || url.password) {
    throw new Error("Provider endpoint must not contain credentials");
  }
  const host = url.hostname;
  const local =
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host) ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  if (url.protocol === "http:" && !local) {
    throw new Error(
      "Remote provider endpoints must use https (keys would travel in plaintext)",
    );
  }
  return (
    normalizeEndpointApiBase(withScheme) ?? url.toString().replace(/\/+$/, "")
  );
}

function endpointOrigin(entry: { provider: string; apiBase?: string }): string {
  return entry.apiBase ? new URL(entry.apiBase).origin : entry.provider;
}

/**
 * Add a provider, or edit the one named by `input.id`. Editing keeps
 * the id (and therefore the secret name): a supplied apiKey rotates
 * the stored secret, a blank one keeps it, clearKey deletes it.
 * Unknown id / kind, empty models, and clearKey+apiKey are denied and
 * change nothing.
 */
/**
 * Keep only bounded integer per-model limits. Anything else (negative,
 * fractional, absurd, non-numeric) is dropped, never persisted, so a
 * hand-edited settings file cannot inject arbitrary config values.
 */
export function sanitizeModelOverrides(
  input: Record<string, ModelOverride> | undefined,
): Record<string, ModelOverride> | undefined {
  if (!input || typeof input !== "object") return undefined;
  const bounded = (value: unknown, max: number) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 256 &&
    value <= max
      ? value
      : undefined;
  const out: Record<string, ModelOverride> = {};
  for (const [model, override] of Object.entries(input)) {
    if (!model.trim() || !override || typeof override !== "object") continue;
    const contextLength = bounded(
      override.contextLength,
      Number.MAX_SAFE_INTEGER,
    );
    const maxTokens = bounded(override.maxTokens, 262144);
    if (contextLength || maxTokens) {
      out[model] = {
        ...(contextLength ? { contextLength } : {}),
        ...(maxTokens ? { maxTokens } : {}),
      };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export async function saveProviderSettings(
  providers: ProviderSettingsEntry[],
  input: SaveProviderInput,
  store: SecretStore,
  makeId: () => string,
  persist: (providers: ProviderSettingsEntry[]) => void,
): Promise<SaveProviderResult> {
  if (!providerKinds.has(input.provider)) {
    throw new Error(`Unknown provider: ${input.provider}`);
  }
  if (!Array.isArray(input.models)) {
    throw new Error("Add at least one model");
  }
  const ssh =
    input.ssh &&
    validateSsh(
      input.ssh.mode === "managed"
        ? {
            ...input.ssh,
            provider:
              input.ssh.provider ??
              (["ollama", "llamarack", "llama.cpp"].includes(input.provider)
                ? (input.provider as "ollama" | "llamarack" | "llama.cpp")
                : undefined),
          }
        : input.ssh,
    );
  // SSH model names come only from live discovery after connect.
  // Never persist a caller-supplied SSH model list.
  const models = ssh
    ? []
    : input.models
        .map((m) => (typeof m === "string" ? m.trim() : ""))
        .filter(Boolean);
  const isOllama = input.provider === "ollama";
  const autodetect = ["ollama", "llamarack", "llama.cpp"].includes(
    input.provider,
  );
  if (!models.length && !autodetect) {
    throw new Error("Add at least one model");
  }
  if (isOllama && !ssh && !input.apiBase?.trim()) {
    throw new Error("Enter the Ollama server address");
  }
  if (input.clearKey && input.apiKey?.trim()) {
    throw new Error("clearKey cannot be combined with a new API key");
  }
  const existing = input.id
    ? providers.find((p) => p.id === input.id)
    : undefined;
  if (input.id && !existing) {
    throw new Error("That provider no longer exists; nothing changed");
  }
  if (ssh && (!autodetect || input.apiKey || existing?.secretRef)) {
    throw new Error(
      "SSH connections use a local inference provider and system SSH authentication only.",
    );
  }
  if (
    ssh &&
    (!input.title?.trim() ||
      providers.some(
        (p) => p !== existing && p.ssh && p.title === input.title.trim(),
      ))
  ) {
    throw new Error("Choose a unique SSH connection name.");
  }
  const rawApiBase =
    !ssh && input.apiBase?.trim() ? normalizeApiBase(input.apiBase) : undefined;
  const route = ssh
    ? undefined
    : resolveLocalInferenceRoute(
        { provider: input.provider, apiBase: rawApiBase, origin: "local" },
        process.env,
      );
  const apiBase = route?.apiBase ?? rawApiBase;
  const providerKind = route?.provider ?? input.provider;
  const localEnvKey =
    Boolean(route?.localDefault) &&
    (localInferenceHasKey() || store.hasKey(LLAMARACK_SECRET_NAME));
  if (input.clearKey && localEnvKey && !input.apiKey?.trim()) {
    throw new Error(
      "The local LlamaRack key is provisioned by secret name in the backend environment or secret store; remove it there to clear it.",
    );
  }
  const localPort = ssh?.localPort ?? loopbackPort(apiBase);
  if (
    localPort &&
    providers.some(
      (p) =>
        p !== existing &&
        (ssh || p.ssh) &&
        (p.ssh?.localPort ?? loopbackPort(p.apiBase)) === localPort,
    )
  ) {
    throw new Error(`Port ${localPort} is already assigned to another server.`);
  }
  const provider: ProviderSettingsEntry = {
    id: existing?.id ?? makeId(),
    provider: providerKind,
    title:
      (typeof input.title === "string" ? input.title.trim() : "") ||
      providerKind,
    models,
    // Omitted on edit keeps stored overrides; supplied (even empty,
    // from the GUI clearing every row) replaces them.
    ...(sanitizeModelOverrides(
      "modelOverrides" in input
        ? input.modelOverrides
        : existing?.modelOverrides,
    )
      ? {
          modelOverrides: sanitizeModelOverrides(
            "modelOverrides" in input
              ? input.modelOverrides
              : existing?.modelOverrides,
          ),
        }
      : {}),
    apiBase,
    ...(existing?.modelDetails ? { modelDetails: existing.modelDetails } : {}),
    ...(ssh ? { ssh } : {}),
    secretRef: existing?.secretRef,
  };
  const name = providerSecretName(provider);
  if (
    existing &&
    !input.clearKey &&
    !input.apiKey?.trim() &&
    store.hasKey(name) &&
    endpointOrigin(existing) !== endpointOrigin(provider)
  ) {
    throw new Error(
      `The endpoint changed from ${endpointOrigin(existing)} to ${endpointOrigin(provider)}. Enter the API key for the new endpoint, or tick "Remove stored key": the stored key is not sent to a new address.`,
    );
  }
  const undoSecret = store.undoPoint(name);
  let warning: string | undefined;
  if (input.clearKey) {
    store.delete(name);
    provider.secretRef = undefined;
  } else if (input.apiKey?.trim()) {
    // No plaintext fallback: keychain, or session-only with a
    // user-visible warning (persistence disabled).
    const result = await store.set(name, input.apiKey.trim());
    provider.secretRef = result.secretRef;
    if (!result.persisted) {
      warning =
        "No system keychain is available, so persistence is disabled: " +
        "this key is kept for this session only (or set the " +
        `${name} environment variable). No plaintext fallback was written.`;
    }
  } else if (store.hasKey(name)) {
    provider.secretRef = secretRef(name);
  } else if (localEnvKey) {
    provider.secretRef = secretRef(LLAMARACK_SECRET_NAME);
  } else {
    provider.secretRef = undefined;
  }
  const next = existing
    ? providers.map((p) => (p === existing ? provider : p))
    : [...providers, provider];
  try {
    persist(next);
  } catch (error) {
    undoSecret();
    throw error;
  }
  return {
    providers: next,
    provider,
    hasKey: store.hasKey(name) || localEnvKey,
    persisted: store.hasPersisted(name) || localEnvKey,
    ...(warning ? { warning } : {}),
  };
}

/** Remove a provider and delete its stored secret. Unknown id: no-op. */
export function removeProviderSettings(
  providers: ProviderSettingsEntry[],
  id: string,
  store: SecretStore,
  persist: (providers: ProviderSettingsEntry[]) => void,
): { providers: ProviderSettingsEntry[]; removed: boolean; hasKey: false } {
  const removed = providers.find((p) => p.id === id);
  if (!removed) {
    return { providers, removed: false, hasKey: false };
  }
  const next = providers.filter((p) => p.id !== id);
  persist(next);
  store.delete(providerSecretName(removed));
  return {
    providers: next,
    removed: true,
    hasKey: false,
  };
}

/** UI payload: hasKey only, no key, no secretRef. */
export function toUiProviders(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
) {
  return providers.map((provider) => {
    const {
      key: _key,
      secretRef: _ref,
      discoveredModels: _discovered,
      ...rest
    } = provider as ProviderSettingsEntry & Record<string, unknown>;
    const route = provider.ssh
      ? undefined
      : resolveLocalInferenceRoute(
          {
            provider: provider.provider,
            apiBase: provider.apiBase,
            origin: "local",
          },
          process.env,
        );
    return {
      ...rest,
      provider: route?.provider ?? provider.provider,
      ...(route?.apiBase ? { apiBase: route.apiBase } : {}),
      title: provider.ssh ? deriveSshLabel(provider) : provider.title,
      hasKey:
        store.hasKey(providerSecretName(provider)) ||
        Boolean(
          route?.localDefault &&
          (localInferenceHasKey() || store.hasKey(LLAMARACK_SECRET_NAME)),
        ),
    };
  });
}

/**
 * Machine label for an SSH provider: never machine plus model.
 * Auto-generated combined machine-plus-model labels migrate to
 * the machine part only. A user-renamed
 * provider whose last word is not a model family of its own models
 * is preserved untouched.
 */
export function cleanSshTitle(title: string, models: string[] = []): string {
  let cleaned = title
    .trim()
    .replace(/^SSH:\s*/i, "")
    .replace(/\s*\(SSH\)$/i, "")
    .trim();
  const families = new Set(
    models.map((m) => m.split(/[-:]/)[0].toLowerCase()).filter(Boolean),
  );
  const parts = cleaned.split(/\s+/);
  if (parts.length > 1 && families.has(parts[parts.length - 1].toLowerCase())) {
    cleaned = parts.slice(0, -1).join(" ");
  }
  return cleaned;
}

/**
 * Single source for SSH machine label. Precedence: user alias
 * (provider title, editable in provider settings) wins; an
 * auto-generated combined machine-plus-model title is not an alias
 * and falls through to the SSH host alias, then user@host display
 * form, then "SSH". No machine or model name is hardcoded.
 */
export function deriveSshLabel(provider: ProviderSettingsEntry): string {
  const title = provider.title?.trim() ?? "";
  const cleaned = cleanSshTitle(title, provider.models);
  const wasCombined = cleaned !== cleanSshTitle(title);
  if (title && !wasCombined) return cleaned;
  const ssh = provider.ssh;
  if (ssh?.mode === "managed") {
    const host = ssh.host.trim();
    if (host && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
    if (host && ssh.user) return `${ssh.user}@${host}`;
    if (host) return host;
  }
  return cleaned || "SSH";
}

function discoveredOverrides(
  overrides: Record<string, ModelOverride> | undefined,
): Record<string, ModelOverride> | undefined {
  if (!overrides) return undefined;
  const entries = Object.entries(overrides).filter(
    ([model]) => model !== "AUTODETECT",
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function detailLines(
  detail: ModelDetail | undefined,
  override: ModelOverride | undefined,
): Record<string, unknown> {
  if (!detail && !override) return {};
  const extra = { ...(detail?.extra ?? {}) };
  delete extra.origin;
  delete extra.originName;
  const defaultCompletionOptions = {
    ...((extra.defaultCompletionOptions as
      Record<string, unknown> | undefined) ?? {}),
    ...(detail?.maxTokens ? { maxTokens: detail.maxTokens } : {}),
    ...(override?.maxTokens ? { maxTokens: override.maxTokens } : {}),
  };
  delete extra.defaultCompletionOptions;
  return {
    ...extra,
    ...(detail?.roles?.length ? { roles: detail.roles } : {}),
    ...(detail?.capabilities?.length
      ? { capabilities: detail.capabilities }
      : {}),
    ...((override?.contextLength ?? detail?.contextLength)
      ? { contextLength: override?.contextLength ?? detail?.contextLength }
      : {}),
    ...(Object.keys(defaultCompletionOptions).length
      ? { defaultCompletionOptions }
      : {}),
  };
}

function providerApiKeyRef(
  provider: ProviderSettingsEntry,
  store: SecretStore,
  localDefault = false,
): string | undefined {
  const name = providerSecretName(provider);
  if (store.hasKey(name)) return secretRef(name);
  if (
    localDefault &&
    (localInferenceHasKey() || store.hasKey(LLAMARACK_SECRET_NAME))
  ) {
    return secretRef(LLAMARACK_SECRET_NAME);
  }
  // A migrated secret reference is preserved by name even when the
  // value is supplied by the environment at engine start.
  if (provider.secretRef && SECRET_REF_PATTERN.test(provider.secretRef)) {
    return provider.secretRef;
  }
  return undefined;
}

const SECRET_REF_PATTERN = /^\$\{\{ secrets\.([A-Z0-9_]+) \}\}$/;

function modelIdentity(entry: Record<string, unknown>): string {
  return [
    entry.provider,
    entry.model,
    entry.name,
    entry.apiBase ?? "",
    entry.origin ?? "",
    entry.originName ?? "",
  ].join("|");
}

/**
 * App-owned runtime config body, generated from app settings into
 * userData (never the legacy global config). Only secret references
 * are written. Default local route is LlamaRack AUTODETECT; Ollama
 * is legacy and enters only as an explicitly configured provider.
 * SSH providers publish zero models while disconnected and one
 * AUTODETECT entry while connected, so names enter runtime only
 * from live discovery. Cloud and custom providers list explicit
 * user-configured models.
 */
export function appConfigYaml(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
  _legacyOllamaUrl?: string,
  appConfig?: AppConfigSettings,
): string {
  const hasPreferred =
    providers.some(
      (provider) =>
        ["llamarack", "llama.cpp"].includes(provider.provider) && !provider.ssh,
    ) ||
    (appConfig?.importedModels ?? []).some((entry) => {
      if (entry.origin === "ssh") return false;
      const route = resolveLocalInferenceRoute(
        {
          provider: String(entry.provider ?? ""),
          apiBase: typeof entry.apiBase === "string" ? entry.apiBase : undefined,
          origin: typeof entry.origin === "string" ? entry.origin : undefined,
        },
        process.env,
      );
      return route.localDefault || isLocalInferenceLoopback(String(entry.apiBase ?? ""));
    });
  const models: Record<string, unknown>[] = [];
  if (!hasPreferred) {
    const llamarackUrl = (process.env.AKHO_LLAMARACK_URL ?? "").trim();
    const llamarackKeyName = "LLAMARACK_INFERENCE_API_KEY";
    const hasLlamarackKey =
      store.hasKey(llamarackKeyName) ||
      Boolean(process.env[llamarackKeyName]?.trim());
    models.push({
      name: "LlamaRack",
      provider: "llamarack",
      model: "AUTODETECT",
      ...(llamarackUrl ? { apiBase: llamarackUrl } : {}),
      ...(hasLlamarackKey ? { apiKey: secretRef(llamarackKeyName) } : {}),
      ...detailLines(appConfig?.localModelDetail, undefined),
      origin: "local",
    });
  }
  for (const provider of providers) {
    if (provider.ssh && !provider.apiBase) {
      // Machine/status only in Settings. No placeholder, unavailable,
      // stored, or explicit SSH model enters engine config.
      continue;
    }
    const label = provider.ssh ? deriveSshLabel(provider) : provider.title;
    const overrides = sanitizeModelOverrides(provider.modelOverrides);
    const route = provider.ssh
      ? undefined
      : resolveLocalInferenceRoute(
          {
            provider: provider.provider,
            apiBase: provider.apiBase,
            origin: "local",
          },
          process.env,
        );
    const providerKind = route?.provider ?? provider.provider;
    const apiKeyRef = providerApiKeyRef(
      provider,
      store,
      Boolean(route?.localDefault),
    );
    const apiBase = route?.apiBase ?? provider.apiBase;
    const common = {
      provider: providerKind,
      ...(apiBase ? { apiBase } : {}),
      ...(provider.ssh
        ? { origin: "ssh", originName: deriveSshLabel(provider) }
        : route?.localDefault ||
            (["llamarack", "llama.cpp"].includes(providerKind) && !apiBase)
          ? { origin: "local" }
          : {}),
      ...(apiKeyRef ? { apiKey: apiKeyRef } : {}),
    };
    const discovered = discoveredOverrides(overrides);
    if (
      ["ollama", "llamarack", "llama.cpp"].includes(providerKind) &&
      (provider.ssh || !provider.models.length)
    ) {
      models.push({
        name:
          provider.ssh || route?.localDefault
            ? label
            : apiBase
              ? `${label} (${new URL(apiBase).host})`
              : label,
        model: "AUTODETECT",
        ...common,
        ...detailLines(
          provider.modelDetails?.AUTODETECT,
          overrides?.AUTODETECT,
        ),
        ...(discovered ? { modelOverrides: discovered } : {}),
      });
      continue;
    }
    const names = [...provider.models, ...Object.keys(discovered ?? {})].filter(
      (model, i, all) =>
        model !== "AUTODETECT" &&
        all.indexOf(model) === i &&
        (!isPlaceholderModelAlias(model) ||
          Boolean(provider.modelDetails?.[model]?.name)),
    );
    if (!names.length) {
      models.push({ name: label, model: "AUTODETECT", ...common });
      continue;
    }
    for (const model of names) {
      const detail = provider.modelDetails?.[model];
      models.push({
        name: detail?.name ?? (provider.ssh ? model : `${model} (${label})`),
        model,
        ...common,
        ...detailLines(detail, overrides?.[model] ?? overrides?.AUTODETECT),
      });
    }
  }
  const seen = new Set(models.map(modelIdentity));
  for (const imported of appConfig?.importedModels ?? []) {
    if (imported.origin === "ssh") continue;
    const clean = { ...imported };
    if (
      typeof clean.apiKey === "string" &&
      !SECRET_REF_PATTERN.test(clean.apiKey)
    ) {
      delete clean.apiKey;
    }
    const route = resolveLocalInferenceRoute(
      {
        provider: String(clean.provider ?? ""),
        apiBase: typeof clean.apiBase === "string" ? clean.apiBase : undefined,
        origin: typeof clean.origin === "string" ? clean.origin : undefined,
      },
      process.env,
    );
    if (route.localDefault) {
      clean.provider = route.provider;
      clean.apiBase = route.apiBase;
      clean.origin = "local";
      delete clean.originName;
      if (
        !clean.apiKey &&
        (localInferenceHasKey() || store.hasKey(LLAMARACK_SECRET_NAME))
      ) {
        clean.apiKey = secretRef(LLAMARACK_SECRET_NAME);
      }
    }
    const identity = modelIdentity(clean);
    if (seen.has(identity)) continue;
    seen.add(identity);
    models.push(clean);
  }
  const localEntries = models.filter((entry) => {
    if (entry.origin === "ssh") return false;
    const route = resolveLocalInferenceRoute(
      {
        provider: String(entry.provider ?? ""),
        apiBase: typeof entry.apiBase === "string" ? entry.apiBase : undefined,
        origin: typeof entry.origin === "string" ? entry.origin : undefined,
      },
      process.env,
    );
    return (
      route.localDefault ||
      (entry.origin === "local" &&
        ["openai", "openai-compatible", "llamarack", "llama.cpp"].includes(
          String(entry.provider),
        ))
    );
  });
  if (localEntries.length) {
    const autodetect = localEntries.find((entry) => entry.model === "AUTODETECT");
    const keepers = new Map<string, Record<string, unknown>>();
    if (autodetect) keepers.set("AUTODETECT", autodetect);
    else {
      for (const entry of localEntries) {
        const model = String(entry.model ?? "");
        const current = keepers.get(model);
        if (!current || entry.provider === "llamarack") keepers.set(model, entry);
      }
    }
    const keeperSet = new Set(keepers.values());
    for (const keeper of keeperSet) {
      const route = resolveLocalInferenceRoute(
        {
          provider: String(keeper.provider ?? ""),
          apiBase: typeof keeper.apiBase === "string" ? keeper.apiBase : undefined,
          origin: "local",
        },
        process.env,
      );
      const aliases = new Set<string>([
        ...(Array.isArray(keeper.legacyModelIds)
          ? (keeper.legacyModelIds as string[])
          : []),
      ]);
      for (const entry of localEntries) {
        if (keeperSet.has(entry)) continue;
        if (!autodetect && entry.model !== keeper.model) continue;
        const name = String(entry.name ?? "");
        aliases.add(name);
        aliases.add(String(entry.model ?? ""));
        const suffix = name.match(/\(([^()]+)\)$/)?.[1]?.trim();
        if (suffix) aliases.add(suffix);
        if (Array.isArray(entry.legacyModelIds)) {
          for (const alias of entry.legacyModelIds as string[]) aliases.add(alias);
        }
        if (!keeper.contextLength && entry.contextLength) {
          keeper.contextLength = entry.contextLength;
        }
        if (!keeper.roles && entry.roles) keeper.roles = entry.roles;
      }
      if (isGenericLocalProviderName(String(keeper.name ?? ""))) {
        aliases.add(String(keeper.name));
        keeper.name =
          keeper.model === "AUTODETECT"
            ? "LlamaRack"
            : (deriveModelIdentities([{ id: String(keeper.model) }], {
                provider: "llamarack",
                origin: "local",
              })[0]?.displayName ?? String(keeper.model));
      }
      aliases.delete("");
      aliases.delete("AUTODETECT");
      aliases.delete(String(keeper.name));
      aliases.delete(String(keeper.model));
      if (aliases.size) keeper.legacyModelIds = [...aliases].slice(0, 16);
      keeper.provider = "llamarack";
      if (
        route.apiBase &&
        String(keeper.apiBase ?? "").replace(/\/+$/, "") !== route.apiBase
      ) {
        keeper.apiBase = route.apiBase;
      }
      keeper.origin = "local";
      delete keeper.originName;
    }
    for (let i = models.length - 1; i >= 0; i--) {
      if (localEntries.includes(models[i]) && !keeperSet.has(models[i])) {
        models.splice(i, 1);
      }
    }
  }
  const body: Record<string, unknown> = {
    name: appConfig?.name ?? "Continue Desktop",
    version: "1.0.0",
    schema: "v1",
    models,
  };
  for (const key of [
    "experimental",
    "requestOptions",
    "env",
    "metadata",
    "context",
    "data",
    "mcpServers",
    "rules",
    "prompts",
    "docs",
  ] as const) {
    const value = appConfig?.[key];
    if (value !== undefined && (!Array.isArray(value) || value.length)) {
      body[key] = value;
    }
  }
  return stringifyYaml(body);
}

/**
 * Harvest custom-provider edits made through the engine (which writes
 * the app-owned runtime file) back into app settings, so regeneration
 * from settings never loses them. Only custom-like entries (openai
 * provider with an apiBase) that no settings provider generates are
 * harvested; deletions and edits of previously harvested entries are
 * reflected because the harvested set replaces the old custom subset.
 * Identities in `exclude` (just-removed providers) are not revived.
 */
export function harvestCustomModels(
  existingText: string,
  providers: ProviderSettingsEntry[],
  appConfig: AppConfigSettings | undefined,
  store: SecretStore,
  ollamaUrl?: string,
  exclude: Set<string> = new Set(),
): AppConfigSettings | undefined {
  let parsed: unknown;
  try {
    parsed = parseYaml(existingText);
  } catch {
    return appConfig;
  }
  const fileModels = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(fileModels)) return appConfig;
  const generated = new Set(
    (
      parseYaml(
        appConfigYaml(providers, store, ollamaUrl, {
          ...appConfig,
          importedModels: [],
        }),
      ) as { models: Record<string, unknown>[] }
    ).models.map(modelIdentity),
  );
  const isCustom = (entry: Record<string, unknown>) =>
    ["openai", "ollama", "llamarack", "llama.cpp"].includes(
      String(entry.provider),
    ) &&
    typeof entry.apiBase === "string" &&
    entry.apiBase.trim() !== "" &&
    typeof entry.model === "string" &&
    entry.origin !== "ssh";
  const keptImported = (appConfig?.importedModels ?? []).filter(
    (entry) => !isCustom(entry),
  );
  const harvested: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const raw of fileModels) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = { ...(raw as Record<string, unknown>) };
    if (!isCustom(entry)) continue;
    const identity = modelIdentity(entry);
    if (
      generated.has(identity) ||
      exclude.has(identity) ||
      seen.has(identity)
    ) {
      continue;
    }
    if (
      typeof entry.apiKey === "string" &&
      !SECRET_REF_PATTERN.test(entry.apiKey)
    ) {
      delete entry.apiKey;
    }
    seen.add(identity);
    harvested.push(entry);
  }
  const importedModels = [...keptImported, ...harvested];
  // An AUTODETECT entry edited in the runtime file carries the local
  // instance limits (contextLength, routing). Harvest them into
  // localModelDetail so regeneration re-emits them instead of an
  // empty AUTODETECT entry with unknown context evidence.
  const autodetect = fileModels.find(
    (raw): raw is Record<string, unknown> =>
      Boolean(raw) &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as Record<string, unknown>).model === "AUTODETECT" &&
      ["llamarack", "llama.cpp", "ollama"].includes(
        String((raw as Record<string, unknown>).provider),
      ) &&
      (raw as Record<string, unknown>).origin !== "ssh",
  );
  let localModelDetail = appConfig?.localModelDetail;
  if (autodetect) {
    const {
      name: _name,
      provider: _provider,
      model: _model,
      apiBase: _apiBase,
      apiKey: _apiKey,
      origin: _origin,
      originName: _originName,
      modelOverrides: _modelOverrides,
      contextLength,
      roles,
      capabilities,
      defaultCompletionOptions,
      ...extra
    } = autodetect;
    const maxTokens = (
      defaultCompletionOptions as Record<string, unknown> | undefined
    )?.maxTokens;
    localModelDetail = {
      ...(Array.isArray(roles) ? { roles: roles as string[] } : {}),
      ...(Array.isArray(capabilities)
        ? { capabilities: capabilities as string[] }
        : {}),
      ...(Number.isSafeInteger(contextLength) && (contextLength as number) > 0
        ? { contextLength: contextLength as number }
        : {}),
      ...(Number.isSafeInteger(maxTokens) && (maxTokens as number) > 0
        ? { maxTokens: maxTokens as number }
        : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
    };
    if (!Object.keys(localModelDetail).length) {
      localModelDetail = undefined;
    }
  }
  const next = {
    ...(appConfig ?? {}),
    importedModels,
    ...(localModelDetail ? { localModelDetail } : {}),
  };
  if (!localModelDetail) {
    delete (next as Record<string, unknown>).localModelDetail;
  }
  return JSON.stringify(next) === JSON.stringify(appConfig ?? {})
    ? appConfig
    : next;
}

/** Identities a provider generates, for harvest exclusion on removal. */
export function providerModelIdentities(
  provider: ProviderSettingsEntry,
  store: SecretStore,
): Set<string> {
  const text = appConfigYaml([provider], store, undefined, {
    importedModels: [],
  });
  const models = (parseYaml(text) as { models: Record<string, unknown>[] })
    .models;
  return new Set(models.map(modelIdentity));
}
