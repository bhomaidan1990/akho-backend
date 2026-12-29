import type { Usage } from "../index.js";

export function resolveTokenCounts(
  prompt: string,
  completion: string,
  thinking: string | undefined,
  usage: Usage | undefined,
  countTokens: (text: string) => number,
) {
  const providerPrompt = usage?.promptTokens;
  const providerCompletion = usage?.completionTokens;
  return {
    promptTokens:
      typeof providerPrompt === "number" && Number.isFinite(providerPrompt)
        ? providerPrompt
        : countTokens(prompt),
    generatedTokens:
      typeof providerCompletion === "number" &&
      Number.isFinite(providerCompletion)
        ? providerCompletion
        : countTokens(completion),
    thinkingTokens: thinking ? countTokens(thinking) : 0,
  };
}
