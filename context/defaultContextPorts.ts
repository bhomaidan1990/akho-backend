import type {
  ChatContextWindow,
  ChatMessage,
  IDE,
  ILLM,
  LLMFullCompletionOptions,
} from "../index.js";
import { assembleChatContextWithPorts } from "../modules/context/assembly";
import { loadMarkdownSkills } from "../config/markdown/loadMarkdownSkills.js";
import { truncateSkillContent } from "../internal/tools/definitions/readSkill";
import { countChatMessageTokens } from "../llm/countTokens.js";
import { TransformersJsEmbeddingsProvider } from "../llm/llms/TransformersJsEmbeddingsProvider.js";
import {
  detectSecret,
  getMemoryStore,
  setMemoryEmbedder,
} from "../memory/memoryStore.js";
import {
  MAX_RESULT_LIMIT,
  normalizeSearchText,
  rankSkills,
} from "../tools/implementations/searchSkills.js";
import type { ContextAssemblyPorts } from "../modules/context/ports";
import { resolveContextWindow } from "../modules/context/window";

const localEmbedder = new TransformersJsEmbeddingsProvider();
setMemoryEmbedder((texts) => localEmbedder.embed(texts));

export function defaultContextPorts(): ContextAssemblyPorts {
  return {
    memory: {
      store: (ide) => getMemoryStore(ide),
      isSecret: (text) => Boolean(detectSecret(text)),
      embed: (texts) => localEmbedder.embed(texts),
    },
    skills: {
      list: async (ide) =>
        (await loadMarkdownSkills(ide, { includeContent: false })).skills,
      load: async (ide, skillName) =>
        (
          await loadMarkdownSkills(ide, { includeContent: { skillName } })
        ).skills.find((candidate) => candidate.name === skillName),
      rankExact: (skills, query) =>
        rankSkills(skills as never, query, MAX_RESULT_LIMIT).flatMap((match) =>
          match.exactNameMatch ? [match.skill.name] : [],
        ),
      normalize: normalizeSearchText,
      truncate: truncateSkillContent,
    },
    tokens: { count: countChatMessageTokens },
    window: { resolve: resolveContextWindow },
  };
}

export async function assembleChatContext(
  original: ChatMessage[],
  ide: IDE,
  model: Pick<ILLM, "compileChatMessages" | "model">,
  options: LLMFullCompletionOptions,
  composerText?: string,
  mode: "compile" | "stream" | "precompiled" = "compile",
  window?: ChatContextWindow,
  recallText?: string,
): Promise<ChatMessage[]> {
  return assembleChatContextWithPorts(
    {
      messages: original,
      ide,
      model,
      options,
      composerText,
      mode,
      window,
      recallText,
    },
    defaultContextPorts(),
  );
}
