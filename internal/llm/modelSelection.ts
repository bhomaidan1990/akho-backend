export interface ModelIdentityMetadata {
  modelName?: string;
  modelFile?: string;
  architecture?: string;
  quantization?: string;
  parameterSize?: string;
  contextLength?: number;
  device?: string;
  slot?: string;
  purpose?: string;
  instanceId?: string;
}

export interface DiscoveredModelIdentity {
  id: string;
  upstreamId: string;
  displayName?: string;
  publishable: boolean;
  legacyAliases: string[];
  metadata: ModelIdentityMetadata;
}

export interface ModelIdentityContext {
  provider?: string;
  origin?: string;
  originName?: string;
  endpointId?: string;
}

const PLACEHOLDER = /^(fleet|instance|slot|worker)[-_ ]?[a-z0-9]{1,2}$/i;

export function isPlaceholderModelAlias(value: unknown): boolean {
  return typeof value === "string" && PLACEHOLDER.test(value.trim());
}

function text(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(text).filter(Boolean);
    return parts.length ? parts.join(", ") : undefined;
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function flatten(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  for (const key of ["metadata", "model_info", "modelInfo", "details", "instance", "model_details"]) {
    const nested = entry[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
        if (out[k] === undefined) out[k] = v;
      }
    }
  }
  return out;
}

function first(entry: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = text(entry[key]);
    if (value) return value;
  }
  return undefined;
}

function metadataOf(entry: Record<string, unknown>): ModelIdentityMetadata {
  const contextLength =
    positiveInt(entry.context_length) ??
    positiveInt(entry.contextLength) ??
    positiveInt(entry.n_ctx) ??
    positiveInt(entry.ctx_size) ??
    positiveInt(entry["ctx-size"]) ??
    positiveInt(entry.max_model_len);
  return {
    modelName: first(entry, ["display_name", "displayName", "model_name", "modelName", "name", "title"]),
    modelFile: first(entry, ["gguf_path", "ggufPath", "model_file", "modelFile", "file", "filename", "path"]),
    architecture: first(entry, ["architecture", "arch"]),
    quantization: first(entry, ["quantization", "quant", "quantisation"]),
    parameterSize: first(entry, ["parameter_size", "parameterSize", "parameters", "params", "size"]),
    contextLength,
    device: first(entry, ["gpu_devices", "gpuDevices", "device", "devices", "gpu", "device_name", "deviceName"]),
    slot: first(entry, ["slot", "slot_id", "slotId", "parallel_slot", "parallelSlot"]),
    purpose: first(entry, ["purpose", "role", "instance_purpose", "instancePurpose"]),
    instanceId: first(entry, ["instance_id", "instanceId", "instance_uuid", "instanceUuid"]),
  };
}

function fileStem(file: string): string {
  const base = file.split(/[\/]/).pop() ?? file;
  return base.replace(/\.(gguf|bin|safetensors)$/i, "");
}

function slugDisplay(upstreamId: string, meta: ModelIdentityMetadata): string | undefined {
  if (!/ctx\d+/i.test(upstreamId) && !/q\d+[-_]k[-_]/i.test(upstreamId)) return undefined;
  const tokens = upstreamId.toLowerCase().split(/[-_]+/).filter(Boolean);
  const base: string[] = [];
  const suffix: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const ctx = /^ctx(\d+)$/.exec(token);
    const parallel = /^p(\d+)$/.exec(token);
    const replica = /^(?:r|replica)(\d+)$/.exec(token);
    if (ctx) {
      meta.contextLength ??= Number(ctx[1]);
      suffix.push(contextLabel(Number(ctx[1])));
    } else if (parallel && tokens.some((t) => /^ctx\d+$/.test(t))) {
      suffix.push("parallel " + parallel[1]);
    } else if (/^(cuda|gpu|metal|cpu)\d*$/.test(token) && tokens.some((t) => /^ctx\d+$/.test(t))) {
      meta.device ??= token.toUpperCase();
      suffix.push(token.toUpperCase());
    } else if (replica && tokens.some((t) => /^ctx\d+$/.test(t))) {
      meta.slot ??= "replica " + replica[1];
      suffix.push("replica " + replica[1]);
    } else if (/^q\d+$/.test(token) && tokens[i + 1] === "k" && /^[a-z]$/.test(tokens[i + 2] ?? "")) {
      const quant = token.toUpperCase() + "_K_" + tokens[i + 2].toUpperCase();
      meta.quantization ??= quant;
      base.push(quant);
      i += 2;
    } else if (/^\d+[bmk]$/.test(token) && /^\d+$/.test(base[base.length - 1] ?? "")) {
      base[base.length - 1] = base[base.length - 1] + "." + token.toUpperCase();
    } else if (/^\d$/.test(token) && /[a-z]\d$/i.test(base[base.length - 1] ?? "")) {
      base[base.length - 1] = base[base.length - 1] + "." + token;
    } else if (/^[a-z]+\d+(?:\.\d+)?$/.test(token)) {
      base.push(token.toUpperCase());
    } else {
      base.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  }
  if (!base.length) return undefined;
  const orderedSuffix = [
    ...suffix.filter((part) => /^(CUDA|GPU|METAL|CPU)/.test(part)),
    ...suffix.filter((part) => /^\d+K$/.test(part)),
    ...suffix.filter((part) => part.startsWith("parallel")),
    ...suffix.filter((part) => part.startsWith("replica")),
  ];
  return [...base, ...orderedSuffix].join(" ");
}

function baseDisplay(upstreamId: string, meta: ModelIdentityMetadata): string | undefined {
  let base: string | undefined;
  if (meta.modelName && !isPlaceholderModelAlias(meta.modelName)) base = meta.modelName;
  else if (meta.modelFile) base = fileStem(meta.modelFile);
  else if (meta.architecture) {
    base = [meta.architecture, meta.parameterSize, meta.quantization].filter(Boolean).join(" ");
  } else if (!isPlaceholderModelAlias(upstreamId)) base = slugDisplay(upstreamId, meta) ?? upstreamId;
  if (!base) return undefined;
  const lower = base.toLowerCase();
  for (const extra of [meta.parameterSize, meta.quantization]) {
    if (extra && !lower.includes(extra.toLowerCase())) base = base + " " + extra;
  }
  return base;
}

function contextLabel(tokens: number): string {
  return tokens >= 1024 && tokens % 1024 === 0 ? String(tokens / 1024) + "K" : String(tokens);
}

function differentiators(meta: ModelIdentityMetadata): string[] {
  const parts: string[] = [];
  if (meta.device) parts.push(meta.device);
  if (meta.contextLength) parts.push(contextLabel(meta.contextLength));
  if (meta.purpose && !isPlaceholderModelAlias(meta.purpose)) parts.push(meta.purpose);
  if (meta.slot) parts.push("slot " + meta.slot);
  if (meta.instanceId) parts.push("instance " + meta.instanceId.slice(0, 8));
  return parts;
}

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, 6);
}

export function stableRecordKey(endpointId: string, instanceId: string): string {
  return "model:v2:" + encodeURIComponent(endpointId) + ":" + encodeURIComponent(instanceId);
}

export function stableModelIdentityId(upstreamId: string, context: ModelIdentityContext = {}, instanceId?: string): string {
  const endpointId = context.endpointId || context.originName || context.origin;
  if (instanceId && endpointId) return stableRecordKey(endpointId, instanceId);
  const enc = (v: string) => encodeURIComponent(v);
  return [
    "model:v1",
    enc(context.provider || "provider"),
    enc(context.origin || "local"),
    enc(context.originName || ""),
    enc(upstreamId),
  ].join(":");
}

function legacyAliasesOf(entry: Record<string, unknown>, upstreamId: string, context: ModelIdentityContext): string[] {
  const aliases = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    aliases.add(value);
    if (context.originName) {
      aliases.add(value + " (" + context.originName + ")");
      aliases.add("ssh:" + context.originName + ":" + value);
    }
  };
  add(upstreamId);
  for (const key of ["legacy_ids", "legacyIds", "previous_ids", "previousIds", "previous_model_ids", "aliases"]) {
    const raw = entry[key];
    if (Array.isArray(raw)) raw.forEach((v) => add(text(v)));
    else add(text(raw));
  }
  return [...aliases];
}

export function deriveModelIdentities(
  entries: unknown[],
  context: ModelIdentityContext = {},
): DiscoveredModelIdentity[] {
  const derived = entries.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const entry = flatten(raw as Record<string, unknown>);
    const upstreamId = first(entry, ["id", "model", "slug", "name"]);
    if (!upstreamId) return [];
    const metadata = metadataOf(entry);
    const base = baseDisplay(upstreamId, metadata);
    return [{
      id: stableModelIdentityId(upstreamId, context, metadata.instanceId),
      upstreamId,
      displayName: base,
      publishable: Boolean(base),
      legacyAliases: legacyAliasesOf(entry, upstreamId, context),
      metadata,
    }];
  });
  const counts = new Map<string, number>();
  for (const item of derived) {
    if (item.displayName) counts.set(item.displayName, (counts.get(item.displayName) ?? 0) + 1);
  }
  for (const item of derived) {
    if (!item.displayName || (counts.get(item.displayName) ?? 0) < 2) continue;
    const parts = differentiators(item.metadata);
    item.displayName = [item.displayName, ...parts].join(" ");
  }
  const seen = new Map<string, number>();
  for (const item of derived) {
    if (!item.displayName) continue;
    const count = (seen.get(item.displayName) ?? 0) + 1;
    seen.set(item.displayName, count);
    if (count > 1) item.displayName = item.displayName + " " + shortHash(item.id);
  }
  return derived;
}

export function modelSelectionKey(model: {
  title?: string;
  model: string;
  origin?: string;
  originName?: string;
  modelIdentity?: DiscoveredModelIdentity;
}): string {
  if (model.modelIdentity?.id) return model.modelIdentity.id;
  return model.origin === "ssh"
    ? "ssh:" + (model.originName ?? "") + ":" + model.model
    : (model.title ?? model.model);
}

export function isGenericLocalSelection(selection: string): boolean {
  return /^(local[-_ ](openai([-_ ]compatible)?|llamarack|llama\.cpp)|llamarack\s*\/\s*llama\.cpp)$/i.test(
    selection.trim(),
  );
}

export function modelMatchesSelection(
  model: {
    title?: string;
    model: string;
    origin?: string;
    originName?: string;
    providerName?: string;
    modelIdentity?: DiscoveredModelIdentity;
    legacyAliases?: string[];
  },
  selection: string,
): boolean {
  return (
    modelSelectionKey(model) === selection ||
    Boolean(model.modelIdentity?.legacyAliases.includes(selection)) ||
    Boolean(model.legacyAliases?.includes(selection)) ||
    (isGenericLocalSelection(selection) &&
      (model.origin === "local" ||
        model.modelIdentity?.id.includes(":local:") ||
        (model.providerName === "llamarack" && model.origin !== "ssh")))
  );
}

export interface PersistedModelRecord {
  endpointId?: string;
  instanceId?: string;
  slug?: string;
  stableId?: string;
  [key: string]: unknown;
}

export function auditSlugOnlyRecords(records: PersistedModelRecord[]): PersistedModelRecord[] {
  return records.filter((r) => Boolean(r.slug) && !(r.endpointId && r.instanceId) && !r.stableId);
}

export function migrateSlugOnlyRecord(
  record: PersistedModelRecord,
  identities: DiscoveredModelIdentity[],
  endpointId: string,
): PersistedModelRecord & { identityState: "stable" | "migrated" | "tolerated-slug-only" } {
  if (record.endpointId && record.instanceId) {
    return { ...record, stableId: stableRecordKey(record.endpointId, record.instanceId), identityState: "stable" };
  }
  const match = identities.find((i) => (i.upstreamId === record.slug || i.legacyAliases.includes(record.slug ?? "")) && i.metadata.instanceId);
  if (match?.metadata.instanceId) {
    return { ...record, endpointId, instanceId: match.metadata.instanceId, stableId: stableRecordKey(endpointId, match.metadata.instanceId), identityState: "migrated" };
  }
  return { ...record, identityState: "tolerated-slug-only" };
}

export function resolveRoutedSlug(
  identities: DiscoveredModelIdentity[],
  selection: string,
): string | undefined {
  const match = identities.find((i) => i.id === selection || i.upstreamId === selection);
  return match?.publishable ? match.upstreamId : undefined;
}

export function formatModelDisplay(identity: DiscoveredModelIdentity): string {
  const display = identity.displayName ?? identity.upstreamId;
  return display === identity.upstreamId ? display : display + " (" + identity.upstreamId + ")";
}
