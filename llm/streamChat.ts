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
  autoDelegationIdForCurrentTurn,
  buildAutoDelegationContextMessages,
  buildPlannerPrompt,
  decideAutoDelegationAuthorization,
  evaluateAutoDelegationGate,
  hasAutoDelegationInCurrentTurn,
  maybeAutoDelegate,
} from "../subagents/autoDelegation";
import { callTool } from "../tools/callTool";
import { bindSessionToolAuthorization } from "../internal/tools/permissions/permissionModes";
import type { ContextItem, Tool, ToolCallDelta } from "../internal/index";
import { loadToolsTool, normalizeLoadToolNames } from "../internal/tools/definitions/loadTools";
import { fetchwithRequestOptions } from "./openai-adapters/fetch";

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

const SMALL_CONTEXT_TOOLS: Record<string, ReadonlySet<string>> = {
  plan: new Set(["create_plan", "update_plan", "load_tools"]),
  chat: new Set(["read_file", "read_file_range", "ls", "grep_search", "load_tools"]),
  agent: new Set(["create_plan", "update_plan", "delegate_research", "delegate_status", "read_file", "read_file_range", "ls", "grep_search", "create_new_file", "edit_existing_file", "run_terminal_command", "load_tools"]),
};

export function toolsForSmallContext(
  tools: Tool[] | undefined,
  mode: string | undefined,
  effectiveContextLength: number | undefined,
  messages: ChatMessage[],
): Tool[] | undefined {
  if (!tools?.length || !effectiveContextLength || effectiveContextLength > 8192) {
    return tools;
  }
  const loaded = new Set<string>();
  for (const message of messages) {
    for (const call of (message as { toolCalls?: ToolCallDelta[] }).toolCalls ?? []) {
      if (call.function?.name !== "load_tools") continue;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        for (const name of normalizeLoadToolNames(args.names)) loaded.add(name);
      } catch {}
    }
  }
  const essential = SMALL_CONTEXT_TOOLS[mode ?? "agent"] ?? SMALL_CONTEXT_TOOLS.agent;
  const kept = tools
    .filter(
      (tool) => essential.has(tool.function.name) || loaded.has(tool.function.name),
    )
    .map((tool) =>
      mode === "plan" && tool.function.name === "create_plan"
        ? {
            ...tool,
            function: {
              ...tool.function,
              description:
                "Create the structured plan now. Include title, objective, summary, and 3 to 6 tasks. Every task needs a short title and description. Never send empty tasks.",
              parameters: {
                type: "object",
                required: ["title", "objective", "summary", "tasks"],
                properties: {
                  title: { type: "string" },
                  objective: { type: "string" },
                  summary: { type: "string" },
                  tasks: {
                    type: "array",
                    minItems: 3,
                    maxItems: 6,
                    items: {
                      type: "object",
                      required: ["title", "description"],
                      properties: {
                        title: { type: "string" },
                        description: { type: "string" },
                      },
                    },
                  },
                  risks: { type: "array", items: { type: "string" } },
                  test_strategy: {
                    type: "array",
                    items: { type: "string" },
                  },
                },
              },
            },
          }
        : tool,
    );
  const deferred = tools.filter((tool) => !kept.includes(tool));
  if (!deferred.length) return tools;
  const loader = kept.find((tool) => tool.function.name === "load_tools") ?? loadToolsTool;
  const catalog = deferred.map((tool) => tool.function.name).join(", ");
  return [
    ...kept.filter((tool) => tool.function.name !== "load_tools"),
    {
      ...loader,
      function: {
        ...loader.function,
        description: `${loader.function.description} Deferred for this small-context model, load by exact name when needed: ${catalog}`,
      },
    },
  ];
}

export function toolChoiceForSmallContext(
  tools: Tool[] | undefined,
  mode: string | undefined,
  effectiveContextLength: number | undefined,
  messages: ChatMessage[],
) {
  if (
    mode !== "plan" ||
    !effectiveContextLength ||
    effectiveContextLength > 8192 ||
    !tools?.some((tool) => tool.function.name === "create_plan")
  ) {
    return undefined;
  }
  const alreadyPlanned = messages.some((message) =>
    ((message as { toolCalls?: ToolCallDelta[] }).toolCalls ?? []).some(
      (call) => call.function?.name === "create_plan",
    ),
  );
  return alreadyPlanned
    ? undefined
    : { type: "function" as const, function: { name: "create_plan" } };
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
  const alreadyDelegated = hasAutoDelegationInCurrentTurn(describedMessages);
  const toolCallId = autoDelegationIdForCurrentTurn(
    data.sessionId,
    describedMessages,
  );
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

  const { messageOptions } = msg.data;
  const completionOptions = { ...msg.data.completionOptions, affinitySessionId: msg.data.sessionId };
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
    completionOptions.tools = toolsForSmallContext(
      completionOptions.tools,
      msg.data.mode,
      model.effectiveContextLength ?? model.knownContextLength,
      messages,
    );
    completionOptions.toolChoice ??= toolChoiceForSmallContext(
      completionOptions.tools,
      msg.data.mode,
      model.effectiveContextLength ?? model.knownContextLength,
      messages,
    );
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
