import { LLMOptions } from "../../index.js";
import {
  configuredLlamarackApiBase,
  DEFAULT_LLAMARACK_API_BASE,
  LLAMARACK_SECRET_NAME,
  resolveLocalInferenceRoute,
} from "../../internal/llm/localInference";

import {
  deriveModelIdentities,
  type DiscoveredModelIdentity,
} from "../../internal/llm/modelSelection";
import OpenAI from "./OpenAI.js";

export { LLAMARACK_SECRET_NAME };

export function llamarackApiBaseFromEnv(
  env: Record<string, string | undefined> = process.env,
): string {
  return `${configuredLlamarackApiBase(env) ?? DEFAULT_LLAMARACK_API_BASE}/`;
}

function withEnvDefaults(options: LLMOptions): LLMOptions {
  const route = resolveLocalInferenceRoute(
    {
      provider: "llamarack",
      apiBase: options.apiBase,
      origin: (options as { origin?: string }).origin,
    },
    process.env,
  );
  const envBase = llamarackApiBaseFromEnv();
  const apiBase = route.localDefault
    ? `${route.apiBase}/`
    : options.apiBase?.trim()
      ? options.apiBase
      : envBase;
  const onEnvEndpoint =
    apiBase.replace(/\/+$/, "") === envBase.replace(/\/+$/, "");
  const envKey = process.env[LLAMARACK_SECRET_NAME]?.trim();
  return {
    ...options,
    apiBase,
    ...(route.localDefault ? { origin: "local" as const } : {}),
    ...(options.apiKey || !onEnvEndpoint || !envKey ? {} : { apiKey: envKey }),
  };
}

// LlamaRack serves an OpenAI-compatible /v1 API where the model id is the
// exact Instance slug. Discovery, streaming, cancellation and auth reuse
// the OpenAI provider; no model name is stored before live discovery.
// AKHO_LLAMARACK_URL selects the default endpoint; the inference key
// arrives only through the secret environment, never from config text.
class LlamaRack extends OpenAI {
  detectedContextLengths: Record<string, number> = {};
  detectedCapabilities: Record<string, string[]> = {};
  detectedIdentities: Record<string, DiscoveredModelIdentity> = {};
  private detectedContextLength?: number;
  static providerName = "llamarack";
  static get defaultOptions(): Partial<LLMOptions> {
    return { apiBase: llamarackApiBaseFromEnv() };
  }

  constructor(options: LLMOptions) {
    super(withEnvDefaults(options));
    const detected = options.detectedContextLength;
    if (Number.isSafeInteger(detected) && (detected as number) > 0) {
      this.detectedContextLength = detected;
      if (options.contextLength === undefined) {
        this._contextLength = detected;
      }
    }
  }

  get loadedContextLength(): number | undefined {
    return this.detectedContextLength;
  }

  // The inference key only reaches /v1; instance context metadata is
  // read from the model list when the server reports it, never from
  // management credentials, which agents must not receive.
  async listModels(): Promise<string[]> {
    const response = await this.fetch(this._getEndpoint("models"), {
      method: "GET",
      headers: this._getHeaders(),
    });
    const data = await response.json();
    const models = Array.isArray(data) ? data : (data.data ?? []);
    const identities = deriveModelIdentities(models, {
      provider: "llamarack",
      origin: this.origin ?? "local",
      originName: this.originName,
    });
    this.detectedIdentities = Object.fromEntries(
      identities.map((identity) => [identity.upstreamId, identity]),
    );
    this.detectedContextLengths = {};
    this.detectedCapabilities = {};
    for (const model of models) {
      const reported = [
        ...(Array.isArray(model?.capabilities) ? model.capabilities : []),
        ...(Array.isArray(model?.supported_parameters)
          ? model.supported_parameters
          : []),
        ...(Array.isArray(model?.supportedParameters)
          ? model.supportedParameters
          : []),
      ].filter(
        (value) =>
          typeof value === "string" &&
          ["tools", "tool_use", "vision", "thinking", "insert"].includes(value),
      );
      if (model?.id && reported.length > 0) {
        this.detectedCapabilities[model.id] = [
          ...new Set(
            reported.map((value: string) =>
              value === "tool_use" ? "tools" : value,
            ),
          ),
        ];
      }
      const value =
        model?.context_length ??
        model?.contextLength ??
        model?.n_ctx ??
        model?.max_model_len;
      if (model?.id && Number.isSafeInteger(value) && value > 0) {
        this.detectedContextLengths[model.id] = value;
      }
    }
    return identities.filter((i) => i.publishable).map((i) => i.upstreamId);
  }

  supportsFim(): boolean {
    return false;
  }
}

export default LlamaRack;
