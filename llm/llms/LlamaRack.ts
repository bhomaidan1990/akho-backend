import { LLMOptions } from "../../index.js";

import OpenAI from "./OpenAI.js";

export const LLAMARACK_SECRET_NAME = "LLAMARACK_INFERENCE_API_KEY";
const DEFAULT_LLAMARACK_API_BASE = "http://llamarack:8000/v1/";

export function llamarackApiBaseFromEnv(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = (env.AKHO_LLAMARACK_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return DEFAULT_LLAMARACK_API_BASE;
  const withScheme = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/";
    else if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.toString();
  } catch {
    return DEFAULT_LLAMARACK_API_BASE;
  }
}

function withEnvDefaults(options: LLMOptions): LLMOptions {
  const envBase = llamarackApiBaseFromEnv();
  const apiBase = options.apiBase?.trim() ? options.apiBase : envBase;
  const onEnvEndpoint =
    apiBase.replace(/\/+$/, "") === envBase.replace(/\/+$/, "");
  const envKey = process.env[LLAMARACK_SECRET_NAME]?.trim();
  return {
    ...options,
    apiBase,
    ...(options.apiKey || !onEnvEndpoint || !envKey
      ? {}
      : { apiKey: envKey }),
  };
}

// LlamaRack serves an OpenAI-compatible /v1 API where the model id is the
// exact Instance slug. Discovery, streaming, cancellation and auth reuse
// the OpenAI provider; no model name is stored before live discovery.
// AKHO_LLAMARACK_URL selects the default endpoint; the inference key
// arrives only through the secret environment, never from config text.
class LlamaRack extends OpenAI {
  detectedContextLengths: Record<string, number> = {};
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
    this.detectedContextLengths = {};
    for (const model of models) {
      const value =
        model?.context_length ??
        model?.contextLength ??
        model?.n_ctx ??
        model?.max_model_len;
      if (model?.id && Number.isSafeInteger(value) && value > 0) {
        this.detectedContextLengths[model.id] = value;
      }
    }
    return models.map((model: any) => model.id);
  }

  supportsFim(): boolean {
    return false;
  }
}

export default LlamaRack;
