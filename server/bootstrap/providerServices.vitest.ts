import { describe, expect, it } from "vitest";

import { sshInferenceProvider, validateSshMachine } from "./providerServices";

describe("SSH inference provider legacy gate", () => {
  it("defaults to LlamaRack and ignores env Ollama unless legacy is explicit", () => {
    expect(sshInferenceProvider(undefined, {})).toBe("llamarack");
    expect(sshInferenceProvider(undefined, { AKHO_SSH_INFERENCE_PROVIDER: "ollama" })).toBe("llamarack");
    expect(sshInferenceProvider(undefined, { AKHO_SSH_INFERENCE_PROVIDER: "ollama", AKHO_LEGACY_OLLAMA: "0" })).toBe("llamarack");
    expect(sshInferenceProvider(undefined, { AKHO_SSH_INFERENCE_PROVIDER: "ollama", AKHO_LEGACY_OLLAMA: "1" })).toBe("ollama");
    expect(validateSshMachine({ host: "gpu-box" }, { AKHO_SSH_INFERENCE_PROVIDER: "ollama" })).toMatchObject({
      provider: "llamarack",
      remotePort: 8888,
    });
  });

  it("explicit per-machine Ollama remains an explicit legacy choice", () => {
    expect(validateSshMachine({ host: "gpu-box", provider: "ollama" }, {})).toMatchObject({
      provider: "ollama",
      remotePort: 11434,
    });
  });
});
