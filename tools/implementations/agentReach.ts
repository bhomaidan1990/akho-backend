import { spawn } from "node:child_process";

import { ToolImpl } from ".";

export const AGENT_REACH_PIN = {
  version: "1.6.3",
  commit: "aa2aaa64a20200087d14527c0c9c08c230847227",
  sha256: "6a6753a511f53756d61d197d93e77b385d49979e9dbca44f2c76257754ccf12f",
} as const;

export const AGENT_REACH_ACTIONS = {
  youtube: ["search", "read", "subtitle", "transcribe"],
  reddit: ["search", "read", "subreddit"],
  bilibili: ["search", "read", "hot", "subtitle"],
} as const;

export type AgentReachChannel = keyof typeof AGENT_REACH_ACTIONS;
export interface AgentReachRequest {
  channel: string;
  action: string;
  queryOrUrl?: string;
  limit?: number;
  backend?: string;
  quotaConsent?: boolean;
  sessionConsent?: boolean;
  profileId?: string;
}
export interface AgentReachItem {
  title?: string; url?: string; author?: string; publishedAt?: string;
  text?: string; snippet?: string; kind?: string;
  [key: string]: unknown;
}
export interface AgentReachResult {
  ok: boolean; schemaVersion?: string; channel: string; action: string;
  backend?: string; items: AgentReachItem[]; warnings: string[];
  error?: { code?: string; hint?: string }; untrusted: true;
}
export type AgentReachRunner = (
  argv: string[],
  opts: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const MAX_LIMIT = 20;
const MAX_TEXT = 12000;
const STOP_CODES = new Set(["PLATFORM_BLOCKED", "RATE_LIMITED", "NEED_LOGIN", "CAPTCHA"]);

export function validateAgentReachRequest(req: AgentReachRequest): Required<Pick<AgentReachRequest, "channel" | "action" | "limit">> & AgentReachRequest {
  const channel = req.channel?.toLowerCase();
  const action = req.action?.toLowerCase();
  if (!(channel in AGENT_REACH_ACTIONS)) throw new Error(`Unsupported Agent-Reach channel: ${req.channel}`);
  const actions = AGENT_REACH_ACTIONS[channel as AgentReachChannel] as readonly string[];
  if (!actions.includes(action)) throw new Error(`Unsupported Agent-Reach action: ${channel} ${req.action}`);
  const limit = req.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be 1..${MAX_LIMIT}`);
  if (action !== "hot" && !req.queryOrUrl?.trim()) throw new Error("queryOrUrl is required for this action");
  if (req.queryOrUrl && req.queryOrUrl.length > 2048) throw new Error("queryOrUrl too long");
  if (req.queryOrUrl?.trim().startsWith("-")) throw new Error("queryOrUrl must not start with a flag");
  if (channel === "youtube" && action === "transcribe" && req.quotaConsent !== true) {
    throw new Error("transcribe requires explicit quotaConsent");
  }
  const backend = req.backend ?? (channel === "reddit" ? "public-web" : undefined);
  if (backend !== undefined && !["public-web", "opencli"].includes(backend)) throw new Error(`Unsupported backend: ${backend}`);
  const needsSession = backend === "opencli" || (channel === "bilibili" && action === "subtitle");
  if (needsSession && req.sessionConsent !== true) throw new Error("This action requires explicit sessionConsent");
  if (needsSession && !req.profileId?.trim()) throw new Error("This action requires an explicitly selected profileId");
  if (req.profileId && !/^[A-Za-z0-9._-]{1,128}$/.test(req.profileId)) throw new Error("Invalid profileId");
  return { ...req, channel, action, limit, backend };
}

export const spawnAgentReach: AgentReachRunner = (argv, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { shell: false, signal: opts.signal });
    let stdout = ""; let stderr = ""; let bytes = 0; let settled = false;
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish(new Error("Agent-Reach timed out")); }, opts.timeoutMs);
    const finish = (err?: Error, value?: { stdout: string; stderr: string; exitCode: number }) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (err) reject(err); else resolve(value!);
    };
    const onData = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > opts.maxOutputBytes) { child.kill("SIGTERM"); finish(new Error("Agent-Reach output limit exceeded")); return; }
      if (target === "stdout") stdout += chunk.toString(); else stderr += chunk.toString();
    };
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    child.on("error", (err: NodeJS.ErrnoException) =>
      finish(err.code === "ENOENT" ? new Error("Agent-Reach CLI not found, install the pinned optional CLI first") : err));
    child.on("close", (code) => finish(undefined, { stdout, stderr, exitCode: code ?? 1 }));
  });

function parseEnvelope(raw: string, channel: string, action: string, limit: number): AgentReachResult {
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Agent-Reach returned malformed JSON"); }
  if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean") {
    throw new Error("Agent-Reach returned an invalid result envelope");
  }
  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items = rawItems.slice(0, limit).map((item: any) => {
    const url = typeof item?.url === "string" ? item.url : typeof item?.sourceUrl === "string" ? item.sourceUrl : undefined;
    if (url && !/^https?:\/\//.test(url)) throw new Error("Agent-Reach returned an invalid source URL");
    const text = typeof item?.text === "string" ? item.text.slice(0, MAX_TEXT) : undefined;
    const snippet = typeof item?.snippet === "string" ? item.snippet.slice(0, MAX_TEXT) : undefined;
    const subtitle = typeof item?.subtitle === "string" ? item.subtitle.slice(0, MAX_TEXT) : undefined;
    return {
      ...item, url, text, snippet, subtitle,
      title: typeof item?.title === "string" ? item.title : undefined,
      author: typeof item?.author === "string" ? item.author : undefined,
      publishedAt: typeof item?.publishedAt === "string" ? item.publishedAt : item?.published_at,
      kind: text ? "full-text" : subtitle ? "subtitle" : snippet ? "snippet" : "metadata",
    } as AgentReachItem;
  });
  if (parsed.channel !== undefined && parsed.channel !== channel) {
    throw new Error(`Agent-Reach envelope channel mismatch: expected ${channel}, got ${parsed.channel}`);
  }
  if (parsed.action !== undefined && parsed.action !== action) {
    throw new Error(`Agent-Reach envelope action mismatch: expected ${action}, got ${parsed.action}`);
  }
  return {
    ok: parsed.ok,
    schemaVersion: parsed.schemaVersion ?? parsed.schema_version,
    channel: parsed.channel ?? channel,
    action: parsed.action ?? action,
    backend: parsed.backend,
    items,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [],
    error: parsed.error ? { code: parsed.error.code, hint: parsed.error.hint } : undefined,
    untrusted: true,
  };
}

export async function runAgentReach(
  req: AgentReachRequest,
  deps: { runner?: AgentReachRunner; binary?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AgentReachResult> {
  const valid = validateAgentReachRequest(req);
  const runner = deps.runner ?? spawnAgentReach;
  const binary = deps.binary ?? process.env.AKHO_AGENT_REACH_BIN ?? "agent-reach";
  const opts = { timeoutMs: deps.timeoutMs ?? 60000, maxOutputBytes: 1024 * 1024, signal: deps.signal };
  const version = await runner([binary, "version"], opts);
  if (version.exitCode !== 0 || !new RegExp(`(^|[^0-9.])${AGENT_REACH_PIN.version.replaceAll(".", "\\.")}([^0-9.]|$)`).test(version.stdout)) {
    throw new Error(`Agent-Reach version drift: expected pinned ${AGENT_REACH_PIN.version}, got ${version.stdout.trim() || version.stderr.trim() || "unknown"}`);
  }
  const caps = await runner([binary, "channels"], opts);
  if (caps.exitCode !== 0) throw new Error("Agent-Reach capability check failed");
  const capText = caps.stdout.toLowerCase();
  if (!capText.includes(valid.channel) || !capText.includes(valid.action)) {
    throw new Error(`Agent-Reach pinned CLI does not advertise ${valid.channel} ${valid.action}`);
  }
  const needsSession = valid.backend === "opencli" || (valid.channel === "bilibili" && valid.action === "subtitle");
  if (needsSession) {
    const selected = await runner([binary, "browser", "use", valid.profileId!], opts);
    if (selected.exitCode !== 0) throw new Error("Agent-Reach profile selection failed");
  }
  const argv = [binary, valid.channel, valid.action];
  if (valid.queryOrUrl) argv.push(valid.queryOrUrl);
  if (valid.backend) {
    if (!capText.includes("backend")) {
      throw new Error(`Agent-Reach pinned CLI does not advertise backend selection, refusing to run ${valid.channel} ${valid.action} without the ${valid.backend} backend gate`);
    }
    argv.push("--backend", valid.backend);
  }
  if (capText.includes("limit")) argv.push("--limit", String(valid.limit));
  const run = await runner(argv, opts);
  const result = parseEnvelope(run.stdout, valid.channel, valid.action, valid.limit);
  if (!result.ok || run.exitCode !== 0) {
    const code = result.error?.code ?? "UPSTREAM_ERROR";
    const stop = STOP_CODES.has(code) ? " Stop, do not retry or switch backend." : "";
    throw new Error(`Agent-Reach ${code}: ${result.error?.hint ?? "request failed"}.${stop}`);
  }
  return result;
}

export const agentReachImpl: ToolImpl = async (args, extras) => {
  const result = await runAgentReach(args as AgentReachRequest, {
    signal: (extras as any).signal,
  });
  return [{
    name: `Agent-Reach ${result.channel} ${result.action} (untrusted)`,
    description: result.items.map((i) => i.url).filter(Boolean).join("\n"),
    content: JSON.stringify(result, null, 2),
  }];
};
