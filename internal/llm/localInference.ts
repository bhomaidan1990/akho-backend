import { AsyncLocalStorage } from "node:async_hooks";
export const LLAMARACK_SECRET_NAME = "LLAMARACK_INFERENCE_API_KEY";
export const LLAMARACK_SECRET_REF = `\${{ secrets.${LLAMARACK_SECRET_NAME} }}`;
export const DEFAULT_LLAMARACK_API_BASE = "http://llamarack:8000/v1";

export interface LocalInferenceRoute {
  provider: string;
  apiBase?: string;
  origin?: string;
  localDefault: boolean;
  secretName?: string;
  secretRef?: string;
}

export function configuredLlamarackApiBase(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = (env.AKHO_LLAMARACK_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return undefined;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function isLoopbackApiBase(apiBase?: string): boolean {
  if (!apiBase?.trim()) return false;
  try {
    const host = new URL(
      /^https?:\/\//i.test(apiBase.trim())
        ? apiBase.trim()
        : `http://${apiBase.trim()}`,
    ).hostname.toLowerCase();
    return ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "host.docker.internal", "gateway.docker.internal"].includes(host);
  } catch {
    return false;
  }
}

export function isLocalInferenceLoopback(apiBase?: string): boolean {
  if (!isLoopbackApiBase(apiBase)) return false;
  try {
    const url = new URL(
      /^https?:\/\//i.test(apiBase!.trim())
        ? apiBase!.trim()
        : `http://${apiBase!.trim()}`,
    );
    return ["8888", "8080"].includes(url.port);
  } catch {
    return false;
  }
}

export function isGenericLocalProviderName(name?: string): boolean {
  return /^(local[-_ ]?)?(openai([-_ ]compatible)?|llamarack|llama\.cpp|llamacpp)$/i.test(
    (name ?? "").trim(),
  ) || /^llamarack\s*\/\s*llama\.cpp$/i.test((name ?? "").trim());
}

export function resolveLocalInferenceRoute(
  input: { provider?: string; apiBase?: string; origin?: string },
  env: Record<string, string | undefined> = process.env,
): LocalInferenceRoute {
  const provider = (input.provider ?? "").trim().toLowerCase();
  const apiBase = input.apiBase?.trim().replace(/\/+$/, "") || undefined;
  const configured = configuredLlamarackApiBase(env);
  const preferred = provider === "llamarack" || provider === "llama.cpp";
  const localOrigin = !input.origin || input.origin === "local";
  const hostForm = !apiBase || isLoopbackApiBase(apiBase);
  const onConfigured =
    Boolean(configured) &&
    Boolean(apiBase) &&
    apiBase!.replace(/\/+$/, "") === configured;
  const legacyOpenAi =
    (provider === "openai" || provider === "openai-compatible") &&
    (isLocalInferenceLoopback(apiBase) || onConfigured);
  if (
    (preferred || legacyOpenAi) &&
    localOrigin &&
    configured &&
    (hostForm || onConfigured)
  ) {
    return {
      provider: "llamarack",
      apiBase: configured,
      origin: "local",
      localDefault: true,
      secretName: LLAMARACK_SECRET_NAME,
      secretRef: LLAMARACK_SECRET_REF,
    };
  }
  return {
    provider: provider || "openai",
    apiBase,
    origin: input.origin,
    localDefault: false,
  };
}

export function localInferenceHasKey(
  env: Record<string, string | undefined> = process.env,
  extraNames: Iterable<string> = [],
): boolean {
  if (env[LLAMARACK_SECRET_NAME]?.trim()) return true;
  for (const name of extraNames) {
    if (name === LLAMARACK_SECRET_NAME) return true;
  }
  return false;
}

export function normalizeEndpointApiBase(value: string): string | undefined {
  const trimmed = (value ?? "").trim().replace(/\/+$/, "");
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed)
  )
    return undefined;
  try {
    const url = new URL(
      /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`,
    );
    if (!url.hostname) return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    let path = url.pathname.replace(/\/+$/, "");
    path = path.replace(/(\/v1)+(\/models|\/chat\/completions)?$/i, "/v1");
    url.pathname = path || "/";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function extractInferenceRequestId(input: {
  headers?: Record<string, string | string[] | undefined> | { get(name: string): string | null };
  body?: unknown;
}): string | undefined {
  const clean = (value: unknown): string | undefined => {
    const text = Array.isArray(value) ? value[0] : value;
    return typeof text === "string" && text.trim() && text.trim().length <= 200
      ? text.trim()
      : undefined;
  };
  const headers = input.headers;
  if (headers && typeof (headers as { get?: unknown }).get === "function") {
    const get = (headers as { get(name: string): string | null }).get.bind(headers);
    const found = clean(get("x-request-id") ?? get("x-llamarack-request-id") ?? get("request-id"));
    if (found) return found;
  } else if (headers) {
    const record = headers as Record<string, string | string[] | undefined>;
    for (const [name, value] of Object.entries(record)) {
      if (["x-request-id", "x-llamarack-request-id", "request-id"].includes(name.toLowerCase())) {
        const found = clean(value);
        if (found) return found;
      }
    }
  }
  if (input.body && typeof input.body === "object") {
    const body = input.body as Record<string, unknown>;
    const bodyId = clean(body.id);
    return clean(body.requestId) ?? clean(body.request_id) ?? (bodyId?.startsWith("chatcmpl-") ? bodyId : undefined);
  }
  return undefined;
}

export interface InferenceRequestStore {
  onRequestId: (requestId: string) => void;
  seen?: Set<string>;
  headerSeen?: boolean;
}
export const inferenceRequestContext = new AsyncLocalStorage<InferenceRequestStore>();
export function noteInferenceRequestId(requestId: string | undefined, source: "header" | "body" = "body"): void {
  const id = requestId?.trim().slice(0, 200);
  const store = inferenceRequestContext.getStore();
  if (!id || !store) return;
  store.seen ??= new Set();
  if (source === "body" && store.headerSeen) return;
  if (store.seen.has(id)) return;
  store.seen.add(id);
  if (source === "header") store.headerSeen = true;
  store.onRequestId(id);
}
export function resetInferenceRequestTurn(): void {
  const store = inferenceRequestContext.getStore();
  if (store) { store.seen = new Set(); store.headerSeen = false; }
}
