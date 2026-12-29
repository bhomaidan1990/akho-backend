import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookDescriptor {
  id: string;
  event: string;
  command: string;
  args: string[];
  source: string;
  trusted: boolean;
  valid: boolean;
  error?: string;
}

export interface HookResult {
  id: string;
  event: string;
  ok: boolean;
  skipped?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function hookId(source: string, event: string, command: string, args: string[]) {
  return createHash("sha256")
    .update([source, event, command, ...args].join("\0"))
    .digest("hex")
    .slice(0, 16);
}

export function discoverHooks(
  dirs: { dir: string; source: string }[],
  trustedIds: Set<string>,
): HookDescriptor[] {
  const found: HookDescriptor[] = [];
  for (const { dir, source } of dirs) {
    const file = join(dir, "hooks.json");
    if (!existsSync(file)) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error: any) {
      found.push({
        id: hookId(file, "invalid", "", []),
        event: "invalid",
        command: "",
        args: [],
        source,
        trusted: false,
        valid: false,
        error: `hooks.json in ${source} is not valid JSON: ${error.message}`,
      });
      continue;
    }
    const hooks = parsed?.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      found.push({
        id: hookId(file, "invalid", "", []),
        event: "invalid",
        command: "",
        args: [],
        source,
        trusted: false,
        valid: false,
        error: `hooks.json in ${source} must contain a "hooks" object keyed by event.`,
      });
      continue;
    }
    for (const [event, handlers] of Object.entries<any>(hooks)) {
      if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
        found.push({
          id: hookId(file, event, "", []),
          event,
          command: "",
          args: [],
          source,
          trusted: false,
          valid: false,
          error: `Unknown hook event "${event}". Known events: ${HOOK_EVENTS.join(", ")}.`,
        });
        continue;
      }
      if (!Array.isArray(handlers)) continue;
      for (const handler of handlers) {
        const command = String(handler?.command ?? "");
        const args = Array.isArray(handler?.args)
          ? handler.args.map(String)
          : [];
        const id = hookId(file, event, command, args);
        let error: string | undefined;
        if (!command || /\s/.test(command)) {
          error = "Hook command must be one executable name or a plugin-relative ./path, never a shell string.";
        } else if (command.startsWith("./") || command.startsWith("../")) {
          const target = resolve(dirname(file), command);
          const rel = relative(resolve(dirname(file)), target);
          if (rel.startsWith(".." + sep) || isAbsolute(rel)) {
            error = "Hook command path escapes its hooks directory.";
          }
        } else if (command.includes("/") || command.includes("\\")) {
          error = "Hook command must be a bare executable name or a plugin-relative ./path.";
        }
        found.push({
          id,
          event,
          command,
          args,
          source,
          trusted: trustedIds.has(id),
          valid: !error,
          error,
        });
      }
    }
  }
  return found;
}

export async function fireHooks(
  hooks: HookDescriptor[],
  dirs: { dir: string; source: string }[],
  event: HookEvent,
  payload: unknown,
  cwd: string,
): Promise<HookResult[]> {
  const results: HookResult[] = [];
  for (const hook of hooks.filter((h) => h.event === event)) {
    if (!hook.valid) {
      results.push({
        id: hook.id,
        event,
        ok: false,
        stdout: "",
        stderr: "",
        error: `Hook ${hook.id} (${event}) is invalid: ${hook.error}`,
      });
      continue;
    }
    if (!hook.trusted) {
      results.push({
        id: hook.id,
        event,
        ok: false,
        skipped: "trust required",
        stdout: "",
        stderr: "",
        error: `Hook ${hook.id} (${event}, ${hook.command}) was not run: trust it explicitly first (POST /api/hooks/trust).`,
      });
      continue;
    }
    const dir = dirs.find((d) => d.source === hook.source)?.dir ?? cwd;
    const executable = hook.command.startsWith("./")
      ? resolve(dir, hook.command)
      : hook.command;
    results.push(await runHook(hook, executable, payload, cwd));
  }
  return results;
}

function runHook(
  hook: HookDescriptor,
  executable: string,
  payload: unknown,
  cwd: string,
): Promise<HookResult> {
  return new Promise((resolveResult) => {
    const child = spawn(executable, hook.args, {
      cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.stdout.on("data", (d) => (stdout = (stdout + d).slice(-8192)));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-8192)));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveResult({
        id: hook.id,
        event: hook.event,
        ok: false,
        stdout,
        stderr,
        error: `Hook ${hook.id} (${hook.event}, ${hook.command}) failed to start: ${error.message}`,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const ok = code === 0;
      resolveResult({
        id: hook.id,
        event: hook.event,
        ok,
        exitCode: code,
        stdout,
        stderr,
        error: ok
          ? undefined
          : `Hook ${hook.id} (${hook.event}, ${hook.command}) exited ${code}: ${stderr.trim().split("\n")[0] || stdout.trim().split("\n")[0] || "no output"}`,
      });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(payload ?? {}));
  });
}
