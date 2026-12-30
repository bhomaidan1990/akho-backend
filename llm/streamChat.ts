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

import { TTS } from "../util/tts";

const ABORT_DRAIN_TIMEOUT_MS = 5000;

export async function drainAbortedStream(
  gen: AsyncGenerator<ChatMessage, PromptLog>,
  pending: Promise<IteratorResult<ChatMessage, PromptLog>>,
  fallback: PromptLog,
  timeoutMs: number = ABORT_DRAIN_TIMEOUT_MS,
): Promise<PromptLog> {
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const withinDeadline = (
    next: Promise<IteratorResult<ChatMessage, PromptLog>>,
  ) => {
    if (Date.now() >= deadline) {
      return Promise.reject(new Error("abort drain timed out"));
    }
    return Promise.race([
      next,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("abort drain timed out")),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]).finally(() => clearTimeout(timer));
  };
  let completion = fallback.completion;
  let usage = fallback.usage;
  let metrics = fallback.metrics;
  let drained = false;
  try {
    let next = await withinDeadline(pending);
    while (!next.done) {
      if (next.value.role === "assistant") {
        if (typeof next.value.content === "string" && next.value.content) {
          completion += next.value.content;
          drained = true;
        }
        if (next.value.usage) {
          usage = next.value.usage;
          drained = true;
        }
        if (next.value.metrics) {
          metrics = next.value.metrics;
          drained = true;
        }
      }
      next = await withinDeadline(gen.next());
    }
    return next.value;
  } catch (error) {
    if (error instanceof Error && error.message === "abort drain timed out") {
      const result = drained
        ? {
            ...fallback,
            completion,
            ...(usage ? { usage } : {}),
            ...(metrics ? { metrics } : {}),
          }
        : fallback;
      void gen.return(result).catch(() => undefined);
      return result;
    }
    throw error;
  }
}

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
    const window =
      !messageOptions?.contextPlanId && model instanceof Ollama
        ? await model.resolveChatWindow(
            msg.data.messages,
            completionOptions,
            abortController.signal,
            ide,
          )
        : undefined;
    const describedMessages = await describeAttachedImages(
      msg.data.messages,
      routedConfig,
      abortController.signal,
    );
    const messages = await assembleChatContext(
      describedMessages,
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
    let partialCompletion = "";
    let partialUsage: PromptLog["usage"];
    let partialMetrics: PromptLog["metrics"];
    let pending = gen.next();
    let promptLog: PromptLog;
    while (true) {
      const aborted = Symbol("aborted");
      let onAbort: (() => void) | undefined;
      const next = abortController.signal.aborted
        ? aborted
        : await Promise.race([
            pending,
            new Promise<typeof aborted>((resolve) => {
              onAbort = () => resolve(aborted);
              abortController.signal.addEventListener("abort", onAbort, {
                once: true,
              });
            }),
          ]).finally(() => {
            if (onAbort) {
              abortController.signal.removeEventListener("abort", onAbort);
            }
          });
      if (next === aborted || (!next.done && abortController.signal.aborted)) {
        if (next !== aborted && !next.done && next.value.role === "assistant") {
          if (typeof next.value.content === "string") {
            partialCompletion += next.value.content;
          }
          if (next.value.usage) {
            partialUsage = next.value.usage;
          }
          if (next.value.metrics) {
            partialMetrics = next.value.metrics;
          }
          pending = gen.next();
        }
        promptLog = await drainAbortedStream(gen, pending, {
          ...errorPromptLog,
          completion: partialCompletion,
          ...(partialUsage ? { usage: partialUsage } : {}),
          ...(partialMetrics ? { metrics: partialMetrics } : {}),
        });
        break;
      }
      if (next.done) {
        promptLog = next.value;
        break;
      }
      if (next.value.role === "assistant") {
        if (typeof next.value.content === "string") {
          partialCompletion += next.value.content;
        }
        if (next.value.usage) {
          partialUsage = next.value.usage;
        }
        if (next.value.metrics) {
          partialMetrics = next.value.metrics;
        }
      }
      yield next.value;
      pending = gen.next();
    }
    if (config.experimental?.readResponseTTS && promptLog.completion?.trim()) {
      void TTS.read(promptLog.completion);
    }

    const skills = preloadedSkills(messages);
    return skills.length
      ? { ...promptLog, preloadedSkills: skills }
      : promptLog;
  } catch (error) {
    // Moved error handling that was here to GUI, keeping try/catch for clean diff
    throw error;
  }
}
