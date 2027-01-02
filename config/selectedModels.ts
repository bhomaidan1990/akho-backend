import { isPlaceholderModelAlias, modelMatchesSelection, modelSelectionKey } from "../internal/llm/modelSelection";
import {
  isLegacyProvider,
  isPreferredProvider,
  providerPriorityRank,
} from "../internal/llm/modelKind";
import {
  endpointKindRank,
  globalInferenceRegistry,
} from "../internal/subagents/multiMachineInference";
import { ModelRole } from "./yaml-schema";

import { ContinueConfig, ILLM } from "..";
import { LLMConfigurationStatuses } from "../internal/llm/constants";
import {
  GlobalContext,
  GlobalContextModelSelections,
} from "../util/GlobalContext";

function placeholderOrdinalMatch(models: ILLM[], selection: string): ILLM | undefined {
  const alias = selection.replace(/^ssh:[^:]+:/, "").replace(/ \(.+\)$/, "");
  if (!isPlaceholderModelAlias(alias)) return undefined;
  const suffix = alias.split(/[-_ ]/).pop() ?? "";
  const ordinal = /^\d+$/.test(suffix)
    ? Number(suffix)
    : suffix.toLowerCase().charCodeAt(0) - 96;
  if (!(ordinal >= 1)) return undefined;
  const host = selection.startsWith("ssh:") ? selection.split(":")[1] : undefined;
  return models.find((model) => {
    if (host && model.originName !== host) return false;
    const identity = (model as { modelIdentity?: { metadata?: { slot?: string }; displayName?: string } }).modelIdentity;
    const text = [identity?.metadata?.slot, identity?.displayName, model.title, model.model]
      .filter(Boolean)
      .join(" ");
    const replica = /(?:replica\s*|[-_]r)(\d+)\b/i.exec(text);
    return replica ? Number(replica[1]) === ordinal : false;
  });
}

export function rectifySelectedModelsFromGlobalContext(
  continueConfig: ContinueConfig,
  profileId: string,
): ContinueConfig {
  const configCopy = { ...continueConfig };

  const globalContext = new GlobalContext();
  const currentSelectedModels = globalContext.get("selectedModelsByProfileId");
  const currentForProfile: GlobalContextModelSelections =
    currentSelectedModels?.[profileId] ?? {};

  let fellBack = false;
  const selections = { ...currentForProfile };

  // summarize not implemented yet
  const roles: ModelRole[] = [
    "autocomplete",
    "apply",
    "edit",
    "embed",
    "rerank",
    "chat",
  ];

  for (const role of roles) {
    let newModel: ILLM | null = null;
    const currentSelection = currentForProfile[role] ?? null;

    if (currentSelection) {
      // Legacy titles carried "(SSH: host)"; names are clean now.
      const cleanedSelection = currentSelection.replace(/ \(SSH: .+\)$/, "");
      const models = continueConfig.modelsByRole[role];
      const titleMatches = models.filter(
        (m) => m.title === currentSelection || m.title === cleanedSelection,
      );
      const match =
        models.find((m) => modelMatchesSelection(m as never, currentSelection)) ??
        models.find((m) => modelMatchesSelection(m as never, cleanedSelection)) ??
        // Legacy selections stored only a display title. When local
        // and SSH copies share that title, never bind the ambiguous
        // title to an unavailable copy while an available copy exists.
        // Explicit ssh: keys above keep pinned SSH semantics.
        titleMatches.find((m) => !m.unavailable) ??
        titleMatches[0] ??
        placeholderOrdinalMatch(models, currentSelection);
      if (match) {
        newModel = match;
      } else if (
        currentSelection.startsWith("ssh:") ||
        currentSelection.includes(" (SSH: ")
      ) {
        configCopy.selectedModelByRole[role] = null;
        continue;
      }
    }

    if (!newModel && continueConfig.modelsByRole[role].length > 0) {
      const models = continueConfig.modelsByRole[role];
      const available = models
        .filter((m) => !m.unavailable)
        .sort(
          (a, b) =>
            providerPriorityRank(a.providerName, a.apiBase, a.origin, a.originName) -
            providerPriorityRank(b.providerName, b.apiBase, b.origin, b.originName),
        );
      const allowLegacy =
        continueConfig.experimental?.modelRouting
          ?.allowLegacyProviderFallback === true ||
        process.env.AKHO_LEGACY_OLLAMA === "1";
      const preferredPresent =
        models.some((m) => isPreferredProvider(m.providerName)) ||
        (role === "chat" &&
          globalInferenceRegistry
            .snapshot()
            .endpoints.some((e) => endpointKindRank(e.kind) === 0));
      const preferredAvailable = available.some((m) =>
        isPreferredProvider(m.providerName),
      );
      const pool = allowLegacy
        ? available
        : available.filter(
            (m) =>
              !isLegacyProvider(m.providerName) &&
              (!preferredPresent ||
                preferredAvailable ||
                providerPriorityRank(m.providerName, m.apiBase, m.origin, m.originName) < 3),
          );
      newModel =
        pool[0] ??
        models.find((m) => isPreferredProvider(m.providerName)) ??
        (allowLegacy
          ? models[0]
          : models.find((m) => !isLegacyProvider(m.providerName)) ?? null);
    }

    if (
      !(currentSelection === (newModel ? modelSelectionKey(newModel) : null))
    ) {
      fellBack = true;
    }

    // Currently only check for configuration status for apply
    if (
      role === "apply" &&
      newModel?.getConfigurationStatus() !== LLMConfigurationStatuses.VALID
    ) {
      continue;
    }

    configCopy.selectedModelByRole[role] = newModel;
    selections[role] = newModel ? modelSelectionKey(newModel) : null;
  }

  // In the case shared config wasn't respected,
  // Rewrite the shared config
  if (fellBack) {
    globalContext.update("selectedModelsByProfileId", {
      ...currentSelectedModels,
      [profileId]: selections,
    });
  }

  return configCopy;
}

export function withChatModel(
  config: ContinueConfig,
  key: string | undefined,
): ContinueConfig {
  const selected = config.selectedModelByRole.chat;
  if (!key || (selected && modelSelectionKey(selected) === key)) return config;
  const chat = config.modelsByRole.chat.find((model) =>
    modelMatchesSelection(model as never, key),
  );
  if (!chat) {
    throw new Error(`The model "${key}" is no longer configured.`);
  }
  return {
    ...config,
    selectedModelByRole: { ...config.selectedModelByRole, chat },
  };
}
