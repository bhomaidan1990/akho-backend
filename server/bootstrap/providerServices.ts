import { validateTailscaleApprovalUrl } from "../../internal/subagents/workerResult";

export type SshInferenceProvider = "llamarack" | "llama.cpp" | "ollama";

export interface SshMachine {
  host: string;
  user?: string;
  sshPort: number;
  remotePort: number;
  provider: SshInferenceProvider;
}

const SSH_PROVIDER_DEFAULT_PORTS: Record<SshInferenceProvider, number> = {
  llamarack: 8888,
  "llama.cpp": 8080,
  ollama: 11434,
};

export function sshInferenceProvider(
  input: unknown,
  env: Record<string, string | undefined> = process.env,
  legacySaved = false,
): SshInferenceProvider {
  const fromEnv = input === undefined || input === null || input === "";
  const raw = String(input ?? env.AKHO_SSH_INFERENCE_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return "llamarack";
  if (fromEnv && raw === "ollama" && env.AKHO_LEGACY_OLLAMA !== "1") {
    return "llamarack";
  }
  if (raw === "openai" || raw === "openai-compatible") return "llamarack";
  if (raw === "llamacpp") return "llama.cpp";
  if (raw === "llamarack" || raw === "llama.cpp" || raw === "ollama") {
    return raw;
  }
  throw new Error(
    "SSH inference provider must be llamarack, llama.cpp, or ollama (legacy explicit only)",
  );
}

export function validateSshMachine(
  input: any,
  env: Record<string, string | undefined> = process.env,
  legacySaved = false,
): SshMachine {
  const host = String(input?.host ?? "").trim();
  const user = String(input?.user ?? "").trim() || undefined;
  const sshPort = Number(input?.sshPort ?? 22);
  const provider = sshInferenceProvider(input?.provider, env, legacySaved);
  const envPort = Number(env.AKHO_SSH_INFERENCE_PORT ?? NaN);
  // A legacy saved entry without a provider carries the old default
  // Ollama port, not an explicit Ollama choice. Migrate it to the
  // generic default provider port; explicit provider or a custom
  // port is preserved exactly.
  const legacyDefaultPort =
    legacySaved &&
    input?.provider === undefined &&
    Number(input?.remotePort) === SSH_PROVIDER_DEFAULT_PORTS.ollama &&
    provider !== "ollama";
  const remotePort = Number(
    legacyDefaultPort
      ? SSH_PROVIDER_DEFAULT_PORTS[provider]
      : (input?.remotePort ??
          (Number.isInteger(envPort) && envPort > 0
            ? envPort
            : SSH_PROVIDER_DEFAULT_PORTS[provider])),
  );
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) {
    throw new Error("SSH host must be a hostname or IP address");
  }
  if (user && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(user)) {
    throw new Error("SSH user is invalid");
  }
  for (const [label, port] of [
    ["SSH port", sshPort],
    ["remote inference port", remotePort],
  ] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label} must be between 1 and 65535`);
    }
  }
  return { host, user, sshPort, remotePort, provider };
}

export function sshMachineKey(machine: SshMachine): string {
  return `${machine.user ?? ""}@${machine.host}:${machine.sshPort}/${machine.provider}:${machine.remotePort}`;
}

export function sshInferenceUrl(
  machine: Pick<SshMachine, "provider">,
  localPort: number,
): string {
  return machine.provider === "ollama"
    ? `http://127.0.0.1:${localPort}`
    : `http://127.0.0.1:${localPort}/v1/`;
}

export function sshInferenceSecretName(
  machine: Pick<SshMachine, "host" | "provider">,
): string | undefined {
  if (machine.provider === "ollama") return undefined;
  const provider = machine.provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const host = machine.host
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return host ? `${provider}_INFERENCE_API_KEY_${host}` : undefined;
}

export function extractTailscaleApprovalUrl(text: string): string | undefined {
  for (const candidate of text.match(/https:\/\/[^\s"'<>]+/g) ?? []) {
    const validated = validateTailscaleApprovalUrl(
      candidate.replace(/[).,;]+$/, ""),
    );
    if (validated) return validated;
  }
  return undefined;
}

export function parseSshHosts(configText: string): string[] {
  const hosts: string[] = [];
  for (const line of configText.split(/\r?\n/)) {
    const match = line.trim().match(/^Host\s+(.+)$/i);
    if (!match) continue;
    for (const host of match[1].trim().split(/\s+/)) {
      if (
        host &&
        !host.includes("*") &&
        !host.includes("?") &&
        !hosts.includes(host)
      ) {
        hosts.push(host);
      }
    }
  }
  return hosts;
}
