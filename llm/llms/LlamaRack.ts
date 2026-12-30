import { LLMOptions } from "../../index.js";

import OpenAI from "./OpenAI.js";

// LlamaRack serves an OpenAI-compatible /v1 API where the model id is the
// exact Instance slug. Discovery, streaming, cancellation and auth reuse
// the OpenAI provider; no model name is stored before live discovery.
class LlamaRack extends OpenAI {
  static providerName = "llamarack";
  static defaultOptions: Partial<LLMOptions> = {
    apiBase: "http://llamarack:8000/v1/",
  };

  supportsFim(): boolean {
    return false;
  }
}

export default LlamaRack;
