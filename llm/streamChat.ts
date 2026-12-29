import { ChatMessage, IDE, PromptLog } from "..";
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
  buildPlannerPrompt,
  maybeAutoDelegate,
} from "../subagents/autoDelegation";
import { delegateResearchImpl } from "../tools/implementations/delegateResearch";
import { fetchwithRequestOptions } from "./openai-adapters/fetch";

import { TTS } from "../util/tts";

export async function* llmStreamChat(
  configHandler: ConfigHandler,
  abortController: AbortController,
  msg: Message<ToCoreProtocol["llm/streamChat"][0]>,
  ide: IDE,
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
    let finalMessages = describedMessages;
    if (
      requestText.trim() &&
      !requestText.includes("Automatic delegation ran") &&
      completionOptions.tools?.length &&
      !abortController.signal.aborted
    ) {
      try {
        const auto = await maybeAutoDelegate({
          flags: routedConfig.experimental ?? {},
          requestText,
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
          contextLimit: model.contextLength,
          planner: async (repair) => {
            const reply = await model.chat(
              [
                {
                  role: "user",
                  content: buildPlannerPrompt(requestText, repair),
                },
              ],
              abortController.signal,
              { maxTokens: 2000 },
            );
            return typeof reply.content === "string"
              ? reply.content
              : reply.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join("");
          },
          dispatch: (plan) =>
            delegateResearchImpl(
              { plan },
              {
                config: routedConfig,
                ide,
                llm: model,
                fetch: (url, init) =>
                  fetchwithRequestOptions(
                    url,
                    init,
                    routedConfig.requestOptions,
                  ),
                tool:
                  routedConfig.tools?.find(
                    (t) => t.function.name === "delegate_research",
                  ) ?? completionOptions.tools![0],
                toolCallId: `auto-delegation-${Date.now()}`,
                modelKey: msg.data.modelKey,
                abortSignal: abortController.signal,
              },
            ),
          onNotice: (notice) => {
            void ide.showToast("info", notice).catch(() => undefined);
          },
        });
        if (auto.contextText) {
          const insertAt = finalMessages.map((m) => m.role).lastIndexOf("user");
          const injected = {
            role: "system" as const,
            content: auto.contextText,
          };
          finalMessages =
            insertAt >= 0
              ? [
                  ...finalMessages.slice(0, insertAt),
                  injected,
                  ...finalMessages.slice(insertAt),
                ]
              : [...finalMessages, injected];
        }
      } catch (error) {
        if (abortController.signal.aborted) throw error;
        // Auto delegation is best effort, chat continues single-agent.
      }
    }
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
