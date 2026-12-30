import { ChatMessage, ContinueConfig, IDE, ILLM, PromptLog } from "..";
import { ConfigHandler } from "../config/ConfigHandler";
import {
  cloudApprovalPrompt,
  reportRoutingSelection,
  routingRequirementsForChat,
  selectRoutedChatConfigWithApproval,
} from "../config/chatModelRouting";
import { ToCoreProtocol } from "../protocol";
import { Message } from "../protocol/messenger";
import {
  assembleChatContext,
  preloadedSkills,
} from "../memory/contextAssembly";
import Ollama from "./llms/Ollama";
import { describeAttachedImages } from "../tools/implementations/readImage";
import {
  buildAutoDelegationContextMessages,
  buildPlannerPrompt,
  decideAutoDelegationAuthorization,
  evaluateAutoDelegationGate,
  maybeAutoDelegate,
} from "../subagents/autoDelegation";
import { callTool } from "../tools/callTool";
import { bindSessionToolAuthorization } from "../internal/tools/permissions/permissionModes";
import type { ContextItem } from "../internal/index";
import { fetchwithRequestOptions } from "./openai-adapters/fetch";

import { TTS } from "../util/tts";

function stableAutoDelegationId(
  sessionId: string,
  requestText: string,
): string {
  let hash = 5381;
  const input = `${sessionId}\n${requestText}`;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return `auto-delegation-${hash.toString(16)}`;
}

const PLANNER_TIMEOUT_MS = 180000;

async function maybeRunAutoDelegation(args: {
  data: ToCoreProtocol["llm/streamChat"][0];
  completionOptions: ToCoreProtocol["llm/streamChat"][0]["completionOptions"];
  routedConfig: ContinueConfig;
  model: ILLM;
  ide: IDE;
  describedMessages: ChatMessage[];
  requestText: string;
  abortController: AbortController;
  onPartialOutput?: (params: {
    toolCallId: string;
    contextItems: ContextItem[];
  }) => void;
}): Promise<ChatMessage[]> {
  const {
    data,
    completionOptions,
    routedConfig,
    model,
    ide,
    describedMessages,
    requestText,
    abortController,
    onPartialOutput,
  } = args;
  let finalMessages = describedMessages;
  const configuredDelegateTool = routedConfig.tools?.find(
    (t) => t.function.name === "delegate_research",
  );
  const gate = evaluateAutoDelegationGate({
    sessionId: data.sessionId,
    mode: data.mode,
    toolAuthorization: data.toolAuthorization,
    effectiveToolNames: (completionOptions.tools ?? []).map(
      (t) => t.function.name,
    ),
    configuredTool: configuredDelegateTool,
  });
  const alreadyDelegated = describedMessages.some((m) =>
    typeof m.content === "string"
      ? m.content.includes("Automatic delegation outcome:")
      : m.content.some(
          (part) =>
            part.type === "text" &&
            part.text.includes("Automatic delegation outcome:"),
        ),
  );
  const toolCallId = stableAutoDelegationId(data.sessionId ?? "", requestText);
  if (
    gate.allowed &&
    configuredDelegateTool &&
    data.toolAuthorization &&
    requestText.trim() &&
    !alreadyDelegated &&
    !abortController.signal.aborted
  ) {
    const toolAuthorization = data.toolAuthorization;
    try {
      const auto = await maybeAutoDelegate({
        flags: routedConfig.experimental ?? {},
        requestText,
        signal: abortController.signal,
        contextTokens: Math.ceil(
          describedMessages.reduce(
            (sum, m) =>
              sum +
              (typeof m.content === "string"
                ? m.content.length
                : JSON.stringify(m.content).length),
            0,
          ) / 4,
        ),
        contextLimit: model.effectiveContextLength ?? model.knownContextLength,
        planner: async (repair) => {
          const plannerController = new AbortController();
          const onParentAbort = () => plannerController.abort();
          abortController.signal.addEventListener("abort", onParentAbort, {
            once: true,
          });
          const timer = setTimeout(
            () => plannerController.abort(),
            PLANNER_TIMEOUT_MS,
          );
          try {
            const reply = await model.chat(
              [
                {
                  role: "user",
                  content: buildPlannerPrompt(requestText, repair),
                },
              ],
              plannerController.signal,
              { maxTokens: 2000 },
            );
            return typeof reply.content === "string"
              ? reply.content
              : reply.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join("");
          } finally {
            clearTimeout(timer);
            abortController.signal.removeEventListener("abort", onParentAbort);
          }
        },
        authorize: (plan) =>
          decideAutoDelegationAuthorization({
            sessionMode: data.mode,
            toolModeAccess: toolAuthorization.toolModeAccess,
            permissionMode: toolAuthorization.permissionMode,
            autonomousOptedIn: toolAuthorization.autonomousOptedIn,
            basePolicy: toolAuthorization.delegateResearchPolicy,
            defaultToolPolicy: configuredDelegateTool.defaultToolPolicy,
            readonly: configuredDelegateTool.readonly,
            rules: toolAuthorization.permissionRules,
            args: { plan: plan as Record<string, unknown> },
          }),
        dispatch: async (plan) => {
          const result = await callTool(
            configuredDelegateTool,
            {
              id: toolCallId,
              type: "function",
              function: {
                name: "delegate_research",
                arguments: JSON.stringify({ plan }),
              },
            },
            {
              config: routedConfig,
              ide,
              llm: model,
              fetch: (url, init) =>
                fetchwithRequestOptions(url, init, routedConfig.requestOptions),
              tool: configuredDelegateTool,
              toolCallId,
              modelKey: data.modelKey,
              abortSignal: abortController.signal,
              sessionId: data.sessionId,
              autonomousOptedIn: toolAuthorization.autonomousOptedIn === true,
              internalOptions: { waitForCompletion: true },
              onPartialOutput,
            },
          );
          if (result.errorMessage) {
            throw new Error(result.errorMessage);
          }
          return result.contextItems.map((item) => ({
            content: item.content,
            modelContent: item.modelContent,
          }));
        },
        onNotice: (notice) => {
          void ide.showToast("info", notice).catch(() => undefined);
        },
      });
      const injected = buildAutoDelegationContextMessages(auto, toolCallId);
      if (injected.length > 0) {
        const insertAt =
          finalMessages.map((m) => m.role).lastIndexOf("user") + 1;
        finalMessages =
          insertAt > 0
            ? [
                ...finalMessages.slice(0, insertAt),
                ...injected,
                ...finalMessages.slice(insertAt),
              ]
            : [...finalMessages, ...injected];
      }
    } catch (error) {
      if (abortController.signal.aborted) throw error;
    }
  }
  return finalMessages;
}

export async function* llmStreamChat(
  configHandler: ConfigHandler,
  abortController: AbortController,
  msg: Message<ToCoreProtocol["llm/streamChat"][0]>,
  ide: IDE,
  onPartialOutput?: (params: {
    toolCallId: string;
    contextItems: ContextItem[];
  }) => void,
): AsyncGenerator<ChatMessage, PromptLog> {
  const { config } = await configHandler.loadConfig();
  if (!config) {
    throw new Error("Config not loaded");
  }

  // Stop TTS on new StreamChat
  if (config.experimental?.readResponseTTS) {
    void TTS.kill();
  }

  const { completionOptions, messageOptions } = msg.data;
  if (msg.data.toolAuthorization) {
    bindSessionToolAuthorization(msg.data.sessionId, {
      sessionMode: msg.data.mode,
      permissionMode: msg.data.toolAuthorization.permissionMode,
      autonomousOptedIn: msg.data.toolAuthorization.autonomousOptedIn,
      toolModeAccess: msg.data.toolAuthorization.toolModeAccess,
      toolPolicies: msg.data.toolAuthorization.toolPolicies,
      delegateResearchPolicy: msg.data.toolAuthorization.delegateResearchPolicy,
      permissionRules: msg.data.toolAuthorization.permissionRules,
      hasPlan: msg.data.toolAuthorization.hasPlan,
      effectiveTools: msg.data.toolAuthorization.effectiveTools,
    });
  }

  const routedSelection = await selectRoutedChatConfigWithApproval(
    config,
    msg.data.modelKey,
    routingRequirementsForChat({
      messages: msg.data.messages,
      tools: completionOptions.tools,
      maxTokens: completionOptions.maxTokens,
    }),
    async (request) =>
      (await ide.showToast(
        "warning",
        cloudApprovalPrompt(request),
        "Allow",
        "Deny",
      )) === "Allow",
  );
  reportRoutingSelection(routedSelection, ide);
  const routedConfig = routedSelection.config;
  const model = routedConfig.selectedModelByRole.chat;

  if (!model) {
    throw new Error("No chat model selected");
  }

  // Log to return in case of error
  const errorPromptLog = {
    modelTitle: model?.title ?? model?.model,
    modelProvider: model?.underlyingProviderName ?? "unknown",
    completion: "",
    prompt: "",
    completionOptions: {
      ...msg.data.completionOptions,
      model: model?.model,
    },
  };

  try {
    const describedMessages = await describeAttachedImages(
      msg.data.messages,
      routedConfig,
      abortController.signal,
    );
    const lastMessage = msg.data.messages[msg.data.messages.length - 1];
    const requestText =
      lastMessage?.role === "user"
        ? typeof lastMessage.content === "string"
          ? lastMessage.content
          : lastMessage.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n")
        : "";
    const finalMessages = await maybeRunAutoDelegation({
      data: msg.data,
      completionOptions,
      routedConfig,
      model,
      ide,
      describedMessages,
      requestText,
      abortController,
      onPartialOutput,
    });
    const window =
      !messageOptions?.contextPlanId && model instanceof Ollama
        ? await model.resolveChatWindow(
            finalMessages,
            completionOptions,
            abortController.signal,
            ide,
          )
        : undefined;
    const messages = await assembleChatContext(
      finalMessages,
      ide,
      model,
      completionOptions,
      msg.data.composerText,
      messageOptions?.precompiled ? "precompiled" : "stream",
      window,
      msg.data.recallText,
    );

    // Same assembly API as llm/compileChat; idempotent, so GUI
    // precompiled messages (already injected) are not injected twice,
    // while direct streamChat callers still get memory.
    const gen = model.streamChat(
      messages,
      abortController.signal,
      completionOptions,
      window && model instanceof Ollama
        ? { precompiled: false, contextPlanId: model.saveChatWindow(window) }
        : messageOptions,
    );
    let next = await gen.next();
    while (!next.done) {
      if (abortController.signal.aborted) {
        next = await gen.return(errorPromptLog);
        break;
      }

      const chunk = next.value;

      yield chunk;
      next = await gen.next();
    }
    if (
      config.experimental?.readResponseTTS &&
      "completion" in next.value &&
      next.value.completion?.trim()
    ) {
      void TTS.read(next.value?.completion);
    }

    if (!next.done) {
      throw new Error("Will never happen");
    }

    const skills = preloadedSkills(messages);
    return skills.length
      ? { ...next.value, preloadedSkills: skills }
      : next.value;
  } catch (error) {
    // Moved error handling that was here to GUI, keeping try/catch for clean diff
    throw error;
  }
}
