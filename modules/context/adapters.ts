import { loadMarkdownSkills } from "../../config/markdown/loadMarkdownSkills.js";
import { truncateSkillContent } from "../../internal/tools/definitions/readSkill";
import { countChatMessageTokens } from "../../llm/countTokens.js";
import { TransformersJsEmbeddingsProvider } from "../../llm/llms/TransformersJsEmbeddingsProvider.js";
import { detectSecret, getMemoryStore } from "../../memory/memoryStore.js";
import {
  MAX_RESULT_LIMIT,
  normalizeSearchText,
  rankSkills,
} from "../../tools/implementations/searchSkills.js";
import type { ContextAssemblyPorts } from "./ports";
import { resolveContextWindow } from "./window";

const localEmbedder = new TransformersJsEmbeddingsProvider();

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
        rankSkills(skills as never, query, MAX_RESULT_LIMIT).flatMap(
          (match) => (match.exactNameMatch ? [match.skill.name] : []),
        ),
      normalize: normalizeSearchText,
      truncate: truncateSkillContent,
    },
    tokens: { count: countChatMessageTokens },
    window: { resolve: resolveContextWindow },
  };
}
