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
import { assembleChatContext } from "../context/defaultContextPorts";
import { preloadedSkills } from "../modules/context/assembly";
import Ollama from "./llms/Ollama";
import { describeAttachedImages } from "../tools/implementations/readImage";
import {
  autoDelegationIdForCurrentTurn,
  buildAutoDelegationContextMessages,
  buildPlannerPrompt,
  decideAutoDelegationAuthorization,
  deriveActiveToolNames,
  evaluateAutoDelegationGate,
  hasAutoDelegationInCurrentTurn,
  isSynthesisPlanPacket,
  maybeAutoDelegate,
  recordCreatePlanForObjective,
  runAutoDelegationOnce,
  shouldSuppressCreatePlanSalvage,
} from "../subagents/autoDelegation";
import { callTool } from "../tools/callTool";
import {
  bindSessionToolAuthorization,
  getSessionToolAuthorization,
} from "../internal/tools/permissions/permissionModes";
import {
  isToolAvailableInMode,
  type ToolModeAccessOverrides,
} from "../internal/tools/toolSettings";
import type { ContextItem, Tool, ToolCallDelta } from "../internal/index";
import {
  loadToolsTool,
  normalizeLoadToolNames,
} from "../internal/tools/definitions/loadTools";
import { createPlanTool } from "../internal/tools/definitions/createPlan";
import { appendSessionLog } from "../util/sessionLog";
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
  plan: new Set(["create_plan"]),
  chat: new Set([
    "read_file",
    "read_file_range",
    "ls",
    "grep_search",
    "load_tools",
  ]),
  agent: new Set([
    "create_plan",
    "update_plan",
    "delegate_research",
    "delegate_status",
    "read_file",
    "read_file_range",
    "ls",
    "grep_search",
    "create_new_file",
    "edit_existing_file",
    "run_terminal_command",
    "load_tools",
  ]),
};

export function toolsForSmallContext(
  tools: Tool[] | undefined,
  mode: string | undefined,
  effectiveContextLength: number | undefined,
  messages: ChatMessage[],
): Tool[] | undefined {
  if (
    !tools?.length ||
    !effectiveContextLength ||
    effectiveContextLength > 8192
  ) {
    return tools;
  }
  const loaded = new Set<string>();
  for (const message of messages) {
    for (const call of (message as { toolCalls?: ToolCallDelta[] }).toolCalls ??
      []) {
      if (call.function?.name !== "load_tools") continue;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        for (const name of normalizeLoadToolNames(args.names)) loaded.add(name);
      } catch {}
    }
  }
  const essential =
    SMALL_CONTEXT_TOOLS[mode ?? "agent"] ?? SMALL_CONTEXT_TOOLS.agent;
  const kept = tools
    .filter(
      (tool) =>
        essential.has(tool.function.name) || loaded.has(tool.function.name),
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
  if (mode === "plan") return kept;
  const loader =
    kept.find((tool) => tool.function.name === "load_tools") ?? loadToolsTool;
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

export function ensureCreatePlanTool(
  tools: Tool[] | undefined,
  mode: string | undefined,
  effectiveContextLength: number | undefined,
  activeToolNames?: readonly string[],
  configuredTools?: Tool[],
  toolModeAccess?: ToolModeAccessOverrides,
): { tools: Tool[] | undefined; injected: boolean } {
  if (
    mode !== "plan" ||
    (activeToolNames && !activeToolNames.includes("create_plan")) ||
    !isToolAvailableInMode(createPlanTool, mode, toolModeAccess)
  ) {
    return { tools, injected: false };
  }
  if (tools?.some((tool) => tool.function.name === "create_plan")) {
    let seenPlan = false;
    return {
      tools: tools.filter((tool) => {
        if (tool.function.name !== "create_plan") return true;
        if (seenPlan) return false;
        seenPlan = true;
        return true;
      }),
      injected: false,
    };
  }
  const configured =
    configuredTools?.find((tool) => tool.function.name === "create_plan") ??
    createPlanTool;
  const planTool =
    !effectiveContextLength || effectiveContextLength <= 8192
      ? (toolsForSmallContext(
          [configured],
          "plan",
          effectiveContextLength ?? 4096,
          [],
        )?.[0] ?? configured)
      : configured;
  return { tools: [...(tools ?? []), planTool], injected: true };
}

export function toolChoiceForPlanTurn(
  tools: Tool[] | undefined,
  mode: string | undefined,
  messages: ChatMessage[],
  force: boolean,
) {
  if (
    mode !== "plan" ||
    !force ||
    !tools?.some((tool) => tool.function.name === "create_plan") ||
    hasPriorCreatePlan(messages)
  ) {
    return undefined;
  }
  return "required" as const;
}

export function validCreatePlanArgs(raw: string): boolean {
  try {
    const args = JSON.parse(raw) as { tasks?: unknown };
    return (
      Array.isArray(args.tasks) &&
      args.tasks.length > 0 &&
      args.tasks.every(
        (task) =>
          task !== null &&
          typeof task === "object" &&
          typeof (task as { title?: unknown }).title === "string" &&
          (task as { title: string }).title.trim().length > 0 &&
          typeof (task as { description?: unknown }).description === "string" &&
          (task as { description: string }).description.trim().length > 0,
      )
    );
  } catch {
    return false;
  }
}

export function hasPriorCreatePlan(messages: ChatMessage[]): boolean {
  return messages.some((message) => {
    const calls = (message as { toolCalls?: ToolCallDelta[] }).toolCalls ?? [];
    if (
      calls.some(
        (call) =>
          call.function?.name === "create_plan" &&
          validCreatePlanArgs(call.function.arguments ?? ""),
      )
    ) {
      return true;
    }
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n");
    return (
      text.includes("Tool output for create_plan") ||
      (text.includes("plan_id") && text.includes("plan_markdown"))
    );
  });
}

const SMALL_PLAN_SYSTEM =
  "You are in Plan mode on a small-context model. Call create_plan only, with no prose before it. Keep title, objective, and summary short. Include 3 to 6 tasks, each with a short title and description, covering every part of the request, plus short risks and test_strategy. Never send empty tasks. If a previous create_plan call failed, call it again with complete tasks instead of asking for clarification.";

export function compactSmallContextPlanMessages(
  messages: ChatMessage[],
  mode: string | undefined,
  effectiveContextLength: number | undefined,
): ChatMessage[] {
  if (
    mode !== "plan" ||
    !effectiveContextLength ||
    effectiveContextLength > 8192 ||
    hasPriorCreatePlan(messages)
  ) {
    return messages;
  }
  // The full system message carries every tool definition as text and
  // teaches a fence format that competes with the native create_plan
  // call. On a small slot that bloats the prompt and the model writes
  // a prose plan, then an empty tool call. Keep the conversation and
  // request, replace only the system text with the compact contract.
  return [
    { role: "system", content: SMALL_PLAN_SYSTEM },
    ...messages.filter((message) => message.role !== "system"),
  ];
}

function cleanPlanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*]|\d+[.)])\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .trim();
}

export function salvageCreatePlanArgs(
  text: string,
  requestText: string,
): string | undefined {
  if (text.trim().length < 200) return undefined;
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const numbered: string[] = [];
  const headings: string[] = [];
  const bullets: string[] = [];
  let inSteps = false;
  const stepItems: string[] = [];
  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)/);
    if (heading) {
      inSteps = /implementation|steps|tasks/i.test(heading[1]);
      if (!/overview|conclusion|risk|summary/i.test(heading[1])) {
        headings.push(cleanPlanLine(heading[1]));
      }
      continue;
    }
    if (/^\d+[.)]\s+/.test(line)) {
      numbered.push(cleanPlanLine(line));
      if (inSteps) stepItems.push(cleanPlanLine(line));
    } else if (/^[-*]\s+/.test(line)) {
      bullets.push(cleanPlanLine(line));
    }
  }
  const jsonTasks = [
    ...text.matchAll(
      /"title"\s*:\s*"([^"]{3,80})"\s*,\s*"description"\s*:\s*"([^"]{8,240})"/g,
    ),
  ].map((match) => `${match[1]}: ${match[2]}`);
  const source =
    jsonTasks.length >= 3
      ? jsonTasks
      : stepItems.length >= 3
        ? stepItems
        : numbered.length >= 3
          ? numbered
          : headings.length >= 3
            ? headings
            : bullets;
  const seen = new Set<string>();
  const tasks = source
    .filter(
      (item) =>
        item.length >= 8 &&
        !seen.has(item.toLowerCase()) &&
        seen.add(item.toLowerCase()),
    )
    .slice(0, 8)
    .map((item) => {
      const split = item.match(/^([^:]{3,80}):\s*(.+)$/);
      return {
        title: (split ? split[1] : item).slice(0, 80).trim(),
        description: (split ? split[2] : item).slice(0, 240).trim(),
      };
    })
    .filter((task) => task.title && task.description);
  if (tasks.length === 0) return undefined;
  const jsonField = (name: string) =>
    text.match(new RegExp(`"${name}"\\s*:\\s*"([^"]{3,400})"`))?.[1];
  const titleLine = lines.find((line) => /^#\s+/.test(line));
  const summaryLine = lines.find(
    (line) =>
      !line.startsWith("#") && !/^[-*\d]/.test(line) && line.length >= 40,
  );
  return JSON.stringify({
    title: (
      jsonField("title") ??
      (titleLine
        ? cleanPlanLine(titleLine.replace(/^#\s+/, ""))
        : "Structured Plan")
    ).slice(0, 100),
    objective:
      (jsonField("objective") ?? requestText.trim()).slice(0, 300) ||
      tasks[0].title,
    summary: (
      jsonField("summary") ??
      summaryLine ??
      tasks.map((task) => task.title).join("; ")
    ).slice(0, 400),
    tasks,
    risks: /offline|not run/i.test(text)
      ? ["Offline or unavailable components stay NOT RUN until verified live."]
      : [],
    test_strategy: [
      "Verify each task against its stated outcome before execution.",
    ],
  });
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
}): Promise<{
  messages: ChatMessage[];
  activeToolNames: string[];
  autoDelegated: boolean;
}> {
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
  const advertisedTools = (completionOptions.tools ?? []).map(
    (t) => t.function.name,
  );
  const effectiveTools =
    data.toolAuthorization?.effectiveTools ??
    getSessionToolAuthorization(data.sessionId)?.effectiveTools;
  const activeToolNames = deriveActiveToolNames({
    advertisedToolNames: advertisedTools,
    configuredToolNames: (routedConfig.tools ?? []).map(
      (t) => t.function.name,
    ),
    effectiveToolNames: effectiveTools,
  });
  const gate = evaluateAutoDelegationGate({
    sessionId: data.sessionId,
    mode: data.mode,
    toolAuthorization: data.toolAuthorization
      ? { ...data.toolAuthorization, effectiveTools }
      : undefined,
    effectiveToolNames: activeToolNames,
    configuredTool: configuredDelegateTool,
  });
  appendSessionLog(
    "decomposition.auto.gate",
    {
      allowed: gate.allowed,
      reason: gate.reason,
      mode: data.mode,
      activeTools: activeToolNames,
      advertisedTools,
      contextLimit: model.effectiveContextLength ?? model.knownContextLength,
    },
    data.sessionId,
  );
  const alreadyDelegated = hasAutoDelegationInCurrentTurn(describedMessages);
  let autoDelegated = alreadyDelegated;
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
      const { result: auto, duplicate } = await runAutoDelegationOnce(
        `${data.sessionId}:${toolCallId}`,
        () =>
          maybeAutoDelegate({
        flags: routedConfig.experimental ?? {},
        requestText,
        sessionId: data.sessionId,
        toolCallId,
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
        activeToolNames,
        onLog: (event, detail) =>
          appendSessionLog(event, detail, data.sessionId),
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
                  content: buildPlannerPrompt(
                    requestText,
                    repair,
                    activeToolNames,
                  ),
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
              internalOptions: { waitForCompletion: true, autoFleet: true },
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
          }),
      );
      autoDelegated =
        autoDelegated ||
        auto.mode === "decomposed" ||
        auto.dispatchedPlan !== undefined;
      appendSessionLog(
        "decomposition.auto.outcome",
        {
          mode: auto.mode,
          outcome: auto.outcome,
          workersStarted: auto.workersStarted,
          failures: auto.failures,
          notice: auto.notice,
          duplicate,
        },
        data.sessionId,
      );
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
  return { messages: finalMessages, activeToolNames, autoDelegated };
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
  const completionOptions = {
    ...msg.data.completionOptions,
    affinitySessionId: msg.data.sessionId,
  };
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
    const {
      messages: finalMessages,
      activeToolNames,
      autoDelegated,
    } = await maybeRunAutoDelegation({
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
    const effectiveContextLength =
      model.effectiveContextLength ?? model.knownContextLength;
    const ensuredPlanTool = ensureCreatePlanTool(
      completionOptions.tools,
      msg.data.mode,
      effectiveContextLength,
      activeToolNames,
      routedConfig.tools,
      msg.data.toolAuthorization?.toolModeAccess,
    );
    completionOptions.tools = ensuredPlanTool.tools;
    const planToolAllowed = activeToolNames.includes("create_plan");
    const suppressCreatePlan =
      shouldSuppressCreatePlanSalvage({
        sessionId: msg.data.sessionId,
        requestText,
      }) ||
      (autoDelegated && hasPriorCreatePlan(messages));
    if (suppressCreatePlan) {
      completionOptions.tools = completionOptions.tools?.filter(
        (tool) => tool.function.name !== "create_plan",
      );
      appendSessionLog(
        "decomposition.plan.salvage.suppressed",
        {
          autoDelegated,
          synthesisPacket: isSynthesisPlanPacket(requestText),
          requestChars: requestText.length,
        },
        msg.data.sessionId,
      );
    }
    const forcePlanTool =
      !suppressCreatePlan &&
      (ensuredPlanTool.injected ||
        autoDelegated ||
        (!!effectiveContextLength && effectiveContextLength <= 8192));
    completionOptions.toolChoice =
      toolChoiceForPlanTurn(
        completionOptions.tools,
        msg.data.mode,
        messages,
        forcePlanTool,
      ) ?? completionOptions.toolChoice;
    const sentMessages = suppressCreatePlan
      ? messages
      : compactSmallContextPlanMessages(
          messages,
          msg.data.mode,
          effectiveContextLength,
        );
    const smallPlanRequired =
      !suppressCreatePlan &&
      planToolAllowed &&
      msg.data.mode === "plan" &&
      forcePlanTool &&
      completionOptions.tools?.some(
        (tool) => tool.function.name === "create_plan",
      ) &&
      !hasPriorCreatePlan(messages);
    const gen = model.streamChat(
      sentMessages,
      abortController.signal,
      completionOptions,
      window && model instanceof Ollama
        ? { precompiled: false, contextPlanId: model.saveChatWindow(window) }
        : messageOptions,
    );
    let partialCompletion = "";
    let bufferedPlanCall: { id: string; arguments: string } | undefined;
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
        if (isSynthesisPlanPacket(requestText)) {
          appendSessionLog(
            "decomposition.synthesis.settled",
            {
              status: "blocked",
              reason: "aborted",
              completionChars: partialCompletion.length,
              suppressedCreatePlan: suppressCreatePlan,
            },
            msg.data.sessionId,
          );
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
        if (isSynthesisPlanPacket(requestText)) {
          const blockedDependencyDisclosed =
            /Blocked dependency results/i.test(requestText);
          appendSessionLog(
            "decomposition.synthesis.settled",
            {
              status: !partialCompletion.trim()
                ? "blocked"
                : blockedDependencyDisclosed
                  ? "partial"
                  : "completed",
              synthesisState: {
                status: !partialCompletion.trim()
                  ? "blocked"
                  : blockedDependencyDisclosed
                    ? "partial"
                    : "completed",
                blockedDependencyDisclosed,
                completedDependencyResults: /Dependency results \(reuse/i.test(
                  requestText,
                ),
              },
              completionChars: partialCompletion.length,
              suppressedCreatePlan: suppressCreatePlan,
              bufferedCreatePlan: Boolean(bufferedPlanCall),
            },
            msg.data.sessionId,
          );
        }
        if (smallPlanRequired) {
          const salvaged =
            bufferedPlanCall && !validCreatePlanArgs(bufferedPlanCall.arguments)
              ? salvageCreatePlanArgs(partialCompletion, requestText)
              : !bufferedPlanCall
                ? salvageCreatePlanArgs(partialCompletion, requestText)
                : undefined;
          console.warn(
            `akho small-plan salvage buffered=${!!bufferedPlanCall} salvaged=${!!salvaged} partialChars=${partialCompletion.length} tools=${completionOptions.tools?.length ?? 0}`,
          );
          if (bufferedPlanCall || salvaged) {
            recordCreatePlanForObjective(
              msg.data.sessionId,
              requestText,
            );
            yield {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id:
                    bufferedPlanCall?.id ??
                    `salvaged-create-plan-${msg.data.sessionId ?? "session"}`,
                  type: "function" as const,
                  function: {
                    name: "create_plan",
                    arguments: salvaged ?? bufferedPlanCall!.arguments,
                  },
                },
              ],
            } as ChatMessage;
          }
        }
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
      if (
        (smallPlanRequired || suppressCreatePlan) &&
        next.value.role === "assistant" &&
        next.value.toolCalls?.some(
          (call) => call.function?.name === "create_plan",
        )
      ) {
        for (const call of next.value.toolCalls) {
          if (call.function?.name !== "create_plan") continue;
          bufferedPlanCall = {
            id: call.id ?? bufferedPlanCall?.id ?? "create-plan",
            arguments:
              (bufferedPlanCall?.arguments ?? "") +
              (call.function.arguments ?? ""),
          };
        }
        const rest = next.value.toolCalls.filter(
          (call) => call.function?.name !== "create_plan",
        );
        if (
          (typeof next.value.content === "string" && next.value.content) ||
          rest.length > 0 ||
          next.value.usage ||
          next.value.metrics
        ) {
          yield { ...next.value, toolCalls: rest } as ChatMessage;
        }
      } else {
        if (
          next.value.role === "assistant" &&
          next.value.toolCalls?.some(
            (call) =>
              call.function?.name === "create_plan" &&
              validCreatePlanArgs(call.function.arguments ?? ""),
          )
        ) {
          recordCreatePlanForObjective(msg.data.sessionId, requestText);
        }
        yield next.value;
      }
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
