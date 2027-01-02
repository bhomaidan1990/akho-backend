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
  title?: string; url: string; author?: string; publishedAt?: string;
  text?: string; snippet?: string; subtitle?: string; kind?: string;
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
  if (!req || typeof req !== "object" || Array.isArray(req)) throw new Error("Agent-Reach request must be an object");
  const allowed = new Set(["channel", "action", "queryOrUrl", "limit", "backend", "quotaConsent", "sessionConsent", "profileId"]);
  for (const key of Object.keys(req)) {
    if (!allowed.has(key)) throw new Error(`Unknown Agent-Reach argument: ${key}`);
  }
  if (typeof req.channel !== "string" || typeof req.action !== "string") throw new Error("channel and action are required strings");
  const channel = req.channel.toLowerCase();
  const action = req.action.toLowerCase();
  if (!(channel in AGENT_REACH_ACTIONS)) throw new Error(`Unsupported Agent-Reach channel: ${req.channel}`);
  const actions = AGENT_REACH_ACTIONS[channel as AgentReachChannel] as readonly string[];
  if (!actions.includes(action)) throw new Error(`Unsupported Agent-Reach action: ${channel} ${req.action}`);
  const limit = req.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be 1..${MAX_LIMIT}`);
  if (req.queryOrUrl !== undefined && typeof req.queryOrUrl !== "string") throw new Error("queryOrUrl must be a string");
  if (action === "hot" && req.queryOrUrl !== undefined) throw new Error("queryOrUrl is not supported for hot");
  if (action !== "hot" && !req.queryOrUrl?.trim()) throw new Error("queryOrUrl is required for this action");
  if (req.queryOrUrl && req.queryOrUrl.length > 2048) throw new Error("queryOrUrl too long");
  if (req.queryOrUrl?.trim().startsWith("-")) throw new Error("queryOrUrl must not start with a flag");
  if (channel === "youtube" && action === "transcribe") {
    if (req.quotaConsent !== true) throw new Error("transcribe requires explicit quotaConsent");
  } else if (req.quotaConsent !== undefined) {
    throw new Error("quotaConsent is only supported for youtube transcribe");
  }
  if (req.backend !== undefined && typeof req.backend !== "string") throw new Error("backend must be a string");
  const backend = req.backend ?? (channel === "reddit" ? "public-web" : undefined);
  if (backend !== undefined && !["public-web", "opencli"].includes(backend)) throw new Error(`Unsupported backend: ${backend}`);
  const backendSupported =
    channel === "reddit" ||
    (channel === "bilibili" && action === "subtitle" && backend === "opencli");
  if (req.backend !== undefined && !backendSupported) {
    throw new Error(`backend is not supported for ${channel} ${action}`);
  }
  const needsSession = backend === "opencli" || (channel === "bilibili" && action === "subtitle");
  if (!needsSession && (req.sessionConsent !== undefined || req.profileId !== undefined)) {
    throw new Error("sessionConsent and profileId are only supported for session-backed actions");
  }
  if (needsSession && req.sessionConsent !== true) throw new Error("This action requires explicit sessionConsent");
  if (needsSession && !req.profileId?.trim()) throw new Error("This action requires an explicitly selected profileId");
  if (req.profileId && !/^[A-Za-z0-9._-]{1,128}$/.test(req.profileId)) throw new Error("Invalid profileId");
  return { ...req, channel, action, limit, backend };
}

export const spawnAgentReach: AgentReachRunner = (argv, opts) =>
  new Promise((resolve, reject) => {
    if (opts.signal?.aborted) { reject(new Error("Agent-Reach cancelled")); return; }
    const child = spawn(argv[0], argv.slice(1), { shell: false, signal: opts.signal });
    let stdout = ""; let stderr = ""; let bytes = 0; let settled = false;
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error("Agent-Reach timed out")); }, opts.timeoutMs);
    const finish = (err?: Error, value?: { stdout: string; stderr: string; exitCode: number }) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (err) reject(err); else resolve(value!);
    };
    const onData = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > opts.maxOutputBytes) { child.kill("SIGKILL"); finish(new Error("Agent-Reach output limit exceeded")); return; }
      if (target === "stdout") stdout += chunk.toString(); else stderr += chunk.toString();
    };
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    child.on("error", (err: NodeJS.ErrnoException) =>
      finish(
        opts.signal?.aborted || err.name === "AbortError"
          ? new Error("Agent-Reach cancelled")
          : err.code === "ENOENT"
            ? new Error("Agent-Reach CLI not found, install the pinned optional CLI first")
            : err,
      ));
    child.on("close", (code) =>
      opts.signal?.aborted
        ? finish(new Error("Agent-Reach cancelled"))
        : finish(undefined, { stdout, stderr, exitCode: code ?? 1 }));
  });

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function parseEnvelope(raw: string, channel: string, action: string, limit: number, backend?: string): AgentReachResult {
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Agent-Reach returned malformed JSON"); }
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
    typeof parsed.ok !== "boolean" ||
    typeof (parsed.schemaVersion ?? parsed.schema_version) !== "string" ||
    !(parsed.schemaVersion ?? parsed.schema_version) ||
    !Array.isArray(parsed.items) ||
    (parsed.warnings !== undefined && !Array.isArray(parsed.warnings))
  ) {
    throw new Error("Agent-Reach returned an invalid result envelope");
  }
  if (parsed.channel !== channel) {
    throw new Error(`Agent-Reach envelope channel mismatch: expected ${channel}, got ${parsed.channel}`);
  }
  if (parsed.action !== action) {
    throw new Error(`Agent-Reach envelope action mismatch: expected ${action}, got ${parsed.action}`);
  }
  if (backend && parsed.backend !== backend) {
    throw new Error(`Agent-Reach envelope backend mismatch: expected ${backend}, got ${parsed.backend}`);
  }
  let textBudget = MAX_TEXT * 2;
  const takeText = (value: unknown) => {
    const text = boundedText(value, Math.min(MAX_TEXT, Math.max(0, textBudget)));
    if (text) textBudget -= text.length;
    return text;
  };
  const items = parsed.items.slice(0, limit).map((item: any) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Agent-Reach returned an invalid source item");
    }
    const url = typeof item.url === "string" ? item.url : typeof item.sourceUrl === "string" ? item.sourceUrl : undefined;
    let parsedUrl: URL;
    try { parsedUrl = new URL(url ?? ""); } catch { throw new Error("Agent-Reach returned an invalid source URL"); }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error("Agent-Reach returned an invalid source URL");
    const text = takeText(item.text);
    const snippet = takeText(item.snippet);
    const subtitle = takeText(item.subtitle);
    return {
      url: parsedUrl.toString(),
      title: boundedText(item.title, 500),
      author: boundedText(item.author, 500),
      publishedAt: boundedText(item.publishedAt ?? item.published_at, 100),
      text,
      snippet,
      subtitle,
      kind: text ? "full-text" : subtitle ? "subtitle" : snippet ? "snippet" : "metadata",
    } as AgentReachItem;
  });
  return {
    ok: parsed.ok,
    schemaVersion: parsed.schemaVersion ?? parsed.schema_version,
    channel: parsed.channel,
    action: parsed.action,
    backend: boundedText(parsed.backend, 100),
    items,
    warnings: (parsed.warnings ?? []).slice(0, 20).map((warning: unknown) => String(warning).slice(0, 500)),
    error: parsed.error && typeof parsed.error === "object"
      ? { code: boundedText(parsed.error.code, 100), hint: boundedText(parsed.error.hint, 500) }
      : undefined,
    untrusted: true,
  };
}

function capabilitySupport(raw: string, channel: string, action: string) {
  const lines: string[][] = [];
  try {
    const parsed = JSON.parse(raw);
    const channels = parsed?.channels ?? parsed;
    if (Array.isArray(channels)) {
      for (const entry of channels) {
        const name = entry?.channel ?? entry?.name;
        const actions = entry?.actions;
        if (typeof name === "string" && Array.isArray(actions)) {
          lines.push([name.toLowerCase(), ...actions.map((value: unknown) => String(value).toLowerCase()),
            ...(entry.backends ? ["backend"] : []), ...(entry.limit ? ["limit"] : [])]);
        }
      }
    } else if (channels && typeof channels === "object") {
      for (const [name, value] of Object.entries(channels)) {
        const actions = Array.isArray(value) ? value : (value as any)?.actions;
        if (Array.isArray(actions)) {
          lines.push([name.toLowerCase(), ...actions.map((item: unknown) => String(item).toLowerCase()),
            ...((value as any)?.backends ? ["backend"] : []), ...((value as any)?.limit ? ["limit"] : [])]);
        }
      }
    }
  } catch {
    for (const line of raw.toLowerCase().split(/\r?\n/)) {
      lines.push(line.match(/[a-z0-9._-]+/g) ?? []);
    }
  }
  const pair = lines.filter((tokens) => tokens.includes(channel) && tokens.includes(action));
  return {
    advertised: pair.length > 0,
    backend: pair.some((tokens) => tokens.includes("backend")),
    limit: pair.some((tokens) => tokens.includes("limit")),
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
  const versions = version.stdout.match(/\bv?\d+\.\d+\.\d+\b/g) ?? [];
  if (version.exitCode !== 0 || versions.length !== 1 || versions[0].replace(/^v/, "") !== AGENT_REACH_PIN.version) {
    throw new Error(`Agent-Reach version drift: expected pinned ${AGENT_REACH_PIN.version}, got ${version.stdout.trim() || version.stderr.trim() || "unknown"}`);
  }
  const caps = await runner([binary, "channels"], opts);
  if (caps.exitCode !== 0) throw new Error("Agent-Reach capability check failed");
  const capability = capabilitySupport(caps.stdout, valid.channel, valid.action);
  if (!capability.advertised) {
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
    if (!capability.backend) {
      throw new Error(`Agent-Reach pinned CLI does not advertise backend selection, refusing to run ${valid.channel} ${valid.action} without the ${valid.backend} backend gate`);
    }
    argv.push("--backend", valid.backend);
  }
  if (capability.limit) argv.push("--limit", String(valid.limit));
  const run = await runner(argv, opts);
  const result = parseEnvelope(run.stdout, valid.channel, valid.action, valid.limit, valid.backend);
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
